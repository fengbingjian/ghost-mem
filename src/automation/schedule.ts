import { snapshot, type Config } from '../config.js'
import { transaction, type DB } from '../db.js'
import { projectRepository, repositoryFingerprint } from '../maintenance/repository.js'
import { loadMachine } from '../machine.js'
import { conflict, enqueueInTx } from './queue.js'

export type Scope = { scope_type: 'project' | 'group' | 'global' | 'template'; scope_id: string }
export type MaintenanceInput = {
  scopes: Scope[]
  auto: boolean
  repoLookup?: { enabled: boolean; allowRoots: string[]; fingerprints: Record<string, string> }
}

export function expandScopes(config: Config): Scope[] {
  const { scope_mode, project_ids, group_ids } = config.maintenance
  const all = scope_mode === 'all'
  const scopes: Scope[] = []
  if (all) scopes.push({ scope_type: 'global', scope_id: 'global' })
  for (const { id } of config.projects)
    if (all || project_ids.includes(id)) scopes.push({ scope_type: 'project', scope_id: id })
  for (const { id } of config.groups)
    if (all || group_ids.includes(id)) scopes.push({ scope_type: 'group', scope_id: id })
  if (all) for (const { id } of config.templates) scopes.push({ scope_type: 'template', scope_id: id })
  return scopes
}

export function activeRun(db: DB) {
  return db.prepare("SELECT id FROM automation_runs WHERE kind='maintenance' AND machine_id=? AND status IN ('queued','running')")
    .get(loadMachine().machine_id) as { id: string } | undefined
}

export function scheduleTick(db: DB, manual = false, expectedConfigHash?: string, clock = Date.now(), scopeOverride?: Scope[], allowRoots?: string[]) {
  return scheduleRun(db, manual, expectedConfigHash, clock, scopeOverride, allowRoots)?.id
}

export function scheduleRun(db: DB, manual: boolean, expectedConfigHash?: string, clock = Date.now(), scopeOverride?: Scope[], allowRoots?: string[]) {
  if (!manual) {
    const snap = snapshot()
    const current = db.prepare('SELECT config_hash,next_due_at FROM automation_schedule WHERE id=1').get()
    if (current?.config_hash === snap.hash && (!snap.config.maintenance.enabled || Date.parse(String(current.next_due_at)) > clock)) return
  }
  return transaction(db, () => {
    const snap = snapshot()
    const { maintenance, background_agent } = snap.config
    const next = () => maintenance.enabled ? new Date(clock + maintenance.interval_hours * 3600000).toISOString() : null
    db.prepare(`INSERT INTO automation_schedule(id,config_hash,next_due_at) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET config_hash=excluded.config_hash,next_due_at=excluded.next_due_at
      WHERE automation_schedule.config_hash<>excluded.config_hash`).run(snap.hash, next())
    const schedule = db.prepare('SELECT * FROM automation_schedule WHERE id=1').get()!
    const due = maintenance.enabled && Date.parse(String(schedule.next_due_at)) <= clock
    if (!manual && !due) return
    const existing = activeRun(db)
    if (existing) return { id: existing.id, reused: true }
    if (expectedConfigHash !== undefined && expectedConfigHash !== snap.hash) conflict('Maintenance configuration changed')
    const provider = background_agent.provider
    const input: MaintenanceInput = { scopes: scopeOverride ?? expandScopes(snap.config), auto: provider === 'auto' }
    if (manual && allowRoots) {
      const fingerprints: Record<string, string> = {}
      for (const scope of input.scopes) {
        if (scope.scope_type !== 'project') continue
        const repo = projectRepository(snap, scope.scope_id, allowRoots)
        const fingerprint = repo && repositoryFingerprint(repo)
        if (fingerprint) fingerprints[scope.scope_id] = fingerprint
      }
      input.repoLookup = { enabled: true, allowRoots, fingerprints }
    }
    const id = enqueueInTx(db, snap, 'maintenance', input, provider === 'auto' ? 'pi' : provider, manual ? 'manual' : 'scheduled')
    db.prepare('UPDATE automation_schedule SET last_run_id=?,next_due_at=? WHERE id=1').run(id, due ? next() : schedule.next_due_at)
    return { id, reused: false }
  })
}
