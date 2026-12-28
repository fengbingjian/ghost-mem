import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, existsSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { stringify } from 'yaml'
import { home, now } from './util.js'
import { configPath, defaultConfig, snapshot, type ConfigSnapshot } from './config.js'
import { schema, schemaVersion, rendererVersion } from './schema.js'
import { coordinated, transaction, type DB } from './lock.js'
import { ensureMachine, registerMachine } from './machine.js'
import { pendingImport, recoverPendingImport } from './bundle/recovery.js'
export const dbPath = join(home, 'memory.db')
export { coordinated, transaction, type DB }

export function recoverWorkspaceIfNeeded() {
  if (hasPendingImport()) openDB().close()
}

export function bootstrap() {
  if (existsSync(configPath)) recoverWorkspaceIfNeeded()
  if (!existsSync(configPath))
    coordinated(() => {
      if (existsSync(configPath)) return
      if (hasPendingImport()) throw Error('Workspace import recovery blocked: config.yaml is missing.')
      writeFileSync(configPath, stringify(defaultConfig()), { mode: 0o600, flag: 'wx' })
    })
  return snapshot()
}
function triggers(table: string, fields: string[]) {
  const fts = table + '_fts', columns = fields.join(','),
    values = (side: string) => fields.map((f) => side + '.' + f).join(',')
  const remove = `INSERT INTO ${fts}(${fts},rowid,${columns}) VALUES('delete',old.rowid_id,${values('old')});`
  const add = `INSERT INTO ${fts}(rowid,${columns}) VALUES(new.rowid_id,${values('new')});`
  return `CREATE TRIGGER ${table}_ai AFTER INSERT ON ${table} BEGIN ${add} END;
 CREATE TRIGGER ${table}_ad AFTER DELETE ON ${table} BEGIN ${remove} END;
 CREATE TRIGGER ${table}_au AFTER UPDATE ON ${table} BEGIN ${remove} ${add} END;`
}
const memoryFtsTriggers = triggers('memories', ['title', 'summary', 'search_text', 'tags'])
function version(db: DB) { return Number(db.prepare('PRAGMA user_version').get()!.user_version) }
function hasPendingImport(): boolean {
  if (!existsSync(dbPath)) return false
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=2000;')
    if (version(db) === 0 && emptyDatabase(db)) return false
    checkVersions(db)
    return pendingImport(db) !== undefined
  } finally { db.close() }
}
const requiredTables = ['automation_runs', 'import_sessions', 'import_proposals', 'maintenance_proposals', 'automation_schedule', 'maintenance_cursors']
function emptyDatabase(db: DB) {
  return !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' LIMIT 1").get()
}

export function checkVersions(db: DB) {
  if (version(db) !== schemaVersion || requiredTables.some((table) => !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table))) throw Error('unsupported memory schema')
  const value = db.prepare("SELECT value FROM meta WHERE key='renderer_version'").get()?.value
  if (value !== String(rendererVersion)) throw Error('Unsupported renderer version')
}

export function openDB(mode?: 'cli' | 'mcp'): DB
export function openDB(mode: 'inject'): DB | undefined
export function openDB(mode: 'cli' | 'inject' | 'mcp' = 'cli'): DB | undefined {
  const path = dbPath
  if (mode === 'inject') {
    if (!existsSync(path)) return undefined
    let db: DB | undefined
    try {
      db = new DatabaseSync(path, { readOnly: true })
      db.exec('PRAGMA busy_timeout=150; PRAGMA query_only=ON;')
      checkVersions(db)
      if (pendingImport(db) !== undefined) { db.close(); return undefined }
      return db
    } catch { try { db?.close() } catch { /* ignore */ }; return undefined }
  }
  mkdirSync(home, { recursive: true, mode: 0o700 })
  // Lock order: coordination.db and machine identity BEFORE any memory.db write transaction.
  const machine = ensureMachine()
  const db = new DatabaseSync(path)
  try {
    const timeout = { cli: 2000, mcp: 1000 }[mode]
    db.exec(`PRAGMA busy_timeout=${timeout}; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;`)
    const initial = version(db)
    if (!initial) {
      chmodSync(path, 0o600)
      for (;;) try { db.exec('PRAGMA journal_mode=WAL'); break } catch (e) {
        if (!/locked|busy/i.test(String(e))) throw e
      }
      transaction(db, () => {
        if (version(db)) return
        if (!emptyDatabase(db)) throw Error('unsupported memory schema')
        db.exec(schema + memoryFtsTriggers + triggers('session_turns', ['content','tool_summary','search_text']))
        registerMachine(db, machine)
      }, 'EXCLUSIVE')
    }
    checkVersions(db)
    if (pendingImport(db) !== undefined) coordinated(() => recoverPendingImport(db))
    db.exec('PRAGMA synchronous=NORMAL;')
    return db
  } catch (e) { db.close(); throw e }
}
export function identities(db: DB, { config }: ConfigSnapshot) {
  for (const [table, items] of [
    ['project_identities', config.projects],
    ['group_identities', config.groups],
    ['template_identities', config.templates],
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
