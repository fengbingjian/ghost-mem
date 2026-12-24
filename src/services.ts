import { version } from './version.js'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { snapshot, type ConfigSnapshot } from './config.js'
import { type DB } from './db.js'
import { configPath } from './config.js'
import { loadMachine, machinePath, machineSnapshot } from './machine.js'
import { atomic, home, now, uuid } from './util.js'
import { daemonStatusReadOnly } from './daemon.js'

export function doctor(db: DB, rebuild = false) {
  for (const table of ['memories_fts', 'session_turns_fts']) {
    if (rebuild) db.exec(`INSERT INTO ${table}(${table}) VALUES('rebuild')`)
    db.exec(`INSERT INTO ${table}(${table},rank) VALUES('integrity-check',1)`)
  }
  const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
  if (integrity !== 'ok') throw Error('SQLite integrity-check failed')
  const foreign = db.prepare('PRAGMA foreign_key_check').all()
  if (foreign.length) throw Error('SQLite foreign_key_check failed')
  return { node: process.version, sqlite: db.prepare('SELECT sqlite_version() AS v').get()?.v, fts5: 'ok', integrity, config: configPath, workspace: snapshot().config.workspace }
}

export function backupFull(db: DB, directory = join(home, 'backups', 'backup-' + uuid())) {
  const snap = snapshot(), machine = loadMachine()
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const dbFile = join(directory, 'memory.db')
  if (existsSync(dbFile)) throw Error('backup directory already contains memory.db')
  db.prepare('VACUUM INTO ?').run(dbFile)
  atomic(join(directory, 'config.yaml'), readFileSync(configPath, 'utf8'))
  atomic(join(directory, 'machine.json'), existsSync(machinePath) ? readFileSync(machinePath, 'utf8') : JSON.stringify(machine, null, 2) + '\n')
  if (snapshot().hash !== snap.hash || loadMachine().machine_id !== machine.machine_id) throw Error('configuration changed during backup, retry')
  atomic(join(directory, 'manifest.json'), JSON.stringify({ version: 1, backup_kind: 'full', machine_id: machine.machine_id, machine_label: machine.label, created_at: now() }, null, 2) + '\n')
  return { dir: directory, manifest: join(directory, 'manifest.json') }
}

export function overview(db: DB) {
  const snap = snapshot(), machine = machineSnapshot(loadMachine())
  const counts = (sql: string, ...params: any[]) => Number((db.prepare(sql).get(...params) as { n: number }).n)
  const inboxCount = (() => { try { return readdirSync(join(home,'inbox')).filter((name) => /^[0-9a-f-]{36}\.json$/i.test(name)).length } catch { return 0 } })()
  return {
    daemon: daemonStatusReadOnly(), inbox: inboxCount, workspace: snap.config.workspace,
    projects: snap.config.projects.length, groups: snap.config.groups.length,
    candidates: counts("SELECT count(*) n FROM memories m WHERE m.status='candidate' AND m.scope_type<>'template' AND (m.locality='portable' OR (m.locality='machine' AND m.machine_id=?))", machine.machine_id),
    memories: counts("SELECT count(*) n FROM memories m WHERE m.status='active' AND m.scope_type<>'template' AND (m.locality='portable' OR (m.locality='machine' AND m.machine_id=?))", machine.machine_id),
    jobs: db.prepare('SELECT status,count(*) count FROM jobs WHERE machine_id=? GROUP BY status').all(machine.machine_id),
    projections: db.prepare('SELECT binding_id,project_id,status,last_error,updated_at FROM projection_state').all(),
    configHash: snap.hash, machineHash: machine.hash, machine: { machine_id: machine.machine_id, label: machine.label }, version,
  }
}

export function listAllCandidates(db: DB, snap: ConfigSnapshot, machineId: string) {
  const projects = new Map(snap.config.projects.map((project) => [project.id, project]))
  const groups = new Map(snap.config.groups.map((group) => [group.id, group]))
  const rows = db.prepare(`SELECT * FROM memories m WHERE m.status='candidate' AND (m.locality='portable' OR (m.locality='machine' AND m.machine_id=?)) ORDER BY m.created_at DESC,m.id DESC`).all(machineId) as Record<string, any>[]
  return rows.filter((row) => row.scope_type === 'project' ? projects.has(row.scope_id) : row.scope_type === 'group' ? groups.has(row.scope_id) : row.scope_id === 'global').map((row) => {
    const evidence = JSON.parse(row.evidence_json || '[]') as { turn_id: string; turn_index?: number }[]
    const turns = evidence.flatMap((item) => {
      const turn = db.prepare(`SELECT t.id,t.turn_index,t.role,t.provenance,t.content,t.tool_summary,t.ts FROM session_turns t JOIN sessions s ON s.id=t.session_id WHERE t.id=? AND s.machine_id=?`).get(item.turn_id, machineId)
      return turn ? [turn] : []
    })
    const target = row.supersedes_id ? db.prepare(`SELECT * FROM memories WHERE id=? AND (locality='portable' OR (locality='machine' AND machine_id=?))`).get(row.supersedes_id, machineId) : undefined
    return { ...row, tags: JSON.parse(row.tags), evidence: turns, target: target ? { ...(target as object), tags: JSON.parse(String((target as any).tags)) } : null }
  })
}
