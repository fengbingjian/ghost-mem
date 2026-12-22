import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, existsSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { home, now } from './util.js'
import {
  configPath,
  defaultConfig,
  snapshot,
  type ConfigSnapshot,
} from './config.js'
import { migration } from './schema.js'
export type DB = DatabaseSync
const budgets = new WeakMap<DB, number>()
function begin(db: DB, kind = 'IMMEDIATE') {
  const budget = budgets.get(db) ?? 6000,
    until = Date.now() + budget
  for (;;) {
    try {
      db.exec('BEGIN ' + kind)
      return
    } catch (e) {
      if (!/busy|locked/i.test(String(e)) || Date.now() >= until) throw e
    }
  }
}
export function transaction<T>(db: DB, fn: () => T, kind = 'IMMEDIATE'): T {
  begin(db, kind)
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    db.exec('ROLLBACK')
    throw e
  }
}
export function coordinated<T>(fn: (lock: DB) => T): T {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'coordination.db'),
    lock = new DatabaseSync(path)
  try {
    chmodSync(path, 0o600)
    lock.exec('PRAGMA busy_timeout=3000; PRAGMA journal_mode=DELETE;')
    return transaction(lock, () => {
      lock.exec(
        'CREATE TABLE IF NOT EXISTS daemon_leases (id INTEGER PRIMARY KEY, owner TEXT, lease_until INTEGER, stop INTEGER DEFAULT 0)',
      )
      return fn(lock)
    })
  } finally {
    lock.close()
  }
}
export function bootstrap() {
  if (!existsSync(configPath))
    coordinated(() => {
      if (!existsSync(configPath))
        writeFileSync(configPath, stringify(defaultConfig()), {
          mode: 0o600,
          flag: 'wx',
        })
    })
  return snapshot()
}
function triggers(table: string, fields: string[]) {
  const fts = table + '_fts',
    columns = fields.join(','),
    values = (side: string) => fields.map((f) => side + '.' + f).join(',')
  const remove = `INSERT INTO ${fts}(${fts},rowid,${columns}) VALUES('delete',old.rowid_id,${values('old')});`
  const add = `INSERT INTO ${fts}(rowid,${columns}) VALUES(new.rowid_id,${values('new')});`
  return `CREATE TRIGGER ${table}_ai AFTER INSERT ON ${table} BEGIN ${add} END;
 CREATE TRIGGER ${table}_ad AFTER DELETE ON ${table} BEGIN ${remove} END;
 CREATE TRIGGER ${table}_au AFTER UPDATE ON ${table} BEGIN ${remove} ${add} END;`
}
export function openDB(mode: 'cli' | 'inject' | 'mcp' = 'cli') {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'memory.db'),
    db = new DatabaseSync(path, { readOnly: mode === 'inject' })
  const timeout = { cli: 2000, inject: 150, mcp: 1000 }[mode]
  budgets.set(db, timeout * (mode === 'inject' ? 2 : 3))
  try {
    db.exec(
      `PRAGMA busy_timeout=${timeout}; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;`,
    )
    const version = () =>
      Number(db.prepare('PRAGMA user_version').get()!.user_version)
    if (!version() && mode !== 'inject') {
      chmodSync(path, 0o600)
      const until = Date.now() + timeout * 3
      for (;;) {
        try {
          db.exec('PRAGMA journal_mode=WAL')
          break
        } catch (e) {
          if (Date.now() >= until || !/locked|busy/i.test(String(e))) throw e
        }
      }
      transaction(
        db,
        () => {
          if (!version())
            db.exec(
              migration +
                triggers('memories', [
                  'title',
                  'summary',
                  'search_text',
                  'tags',
                ]) +
                triggers('session_turns', [
                  'content',
                  'tool_summary',
                  'search_text',
                ]),
            )
        },
        'EXCLUSIVE',
      )
    }
    if (version() !== 1) throw Error('unsupported memory schema')
    db.exec('PRAGMA synchronous=NORMAL;')
    return db
  } catch (e) {
    db.close()
    throw e
  }
}
export function identities(db: DB, { config }: ConfigSnapshot) {
  for (const [table, items] of [
    ['project_identities', config.projects],
    ['group_identities', config.groups],
  ] as const) {
    const insert = db.prepare(
      `INSERT INTO ${table}(id,name,created_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,archived_at=NULL WHERE name<>excluded.name OR archived_at IS NOT NULL`,
    )
    for (const item of items) insert.run(item.id, item.name, now())
    db.prepare(
      `UPDATE ${table} SET archived_at=? WHERE archived_at IS NULL AND id NOT IN (SELECT value FROM json_each(?))`,
    ).run(now(), JSON.stringify(items.map((i) => i.id)))
  }
}
