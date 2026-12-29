import { z } from 'zod'
import { cancelRunInTx } from '../automation/queue.js'
import { activeRun, scheduleRun, type MaintenanceInput } from '../automation/schedule.js'
import { snapshot } from '../config.js'
import { wakeExecutor } from '../daemon.js'
import { transaction, type DB } from '../db.js'
import { loadMachine } from '../machine.js'
import type { AdvisoryManager } from './advisory/manager.js'
import { ignoreAll, proposals, resolve, reviewCounts } from './review.js'

const base = '/api/maintenance'
function runs(db: DB, id?: string) {
  const machine = loadMachine().machine_id
  const rows = db.prepare(`SELECT id,trigger,status,provider,model,created_at,started_at,finished_at,version,
    cancel_requested,error_code,error_message,progress_json,coverage_json,input_json
    FROM automation_runs
    WHERE machine_id=? AND kind='maintenance' AND (? IS NULL OR id=?)
      AND (status='awaiting_review' OR id IN (
        SELECT id FROM automation_runs WHERE machine_id=? AND kind='maintenance' ORDER BY created_at DESC,id DESC LIMIT 100))
    ORDER BY created_at DESC,id DESC`)
    .all(machine, id ?? null, id ?? null, machine)
  const counts = reviewCounts(db, rows.map(row => String(row.id)))
  return rows.map(({ progress_json, coverage_json, input_json, ...row }) => {
    const input: MaintenanceInput = JSON.parse(String(input_json))
    const lookup = input.repoLookup
    const inspectRepository = row.trigger === 'manual' && lookup?.enabled === true && !!lookup.allowRoots?.length &&
      input.scopes.some(scope => scope.scope_type === 'project' && !!lookup.fingerprints?.[scope.scope_id])
    return { ...row, status: String(row.status), ...counts(String(row.id)), scopes: input.scopes, inspectRepository,
      progress: JSON.parse(String(progress_json)), coverage: JSON.parse(String(coverage_json)) }
  })
}

function detail(db: DB, id: string) {
  const run = runs(db, id)[0]
  if (!run) throw Object.assign(Error('Maintenance run not found'), { code: 'NOT_FOUND' })
  return run
}

export function maintenanceApi(db: DB, path: string, method: string, body: unknown, params: URLSearchParams, advisory?: AdvisoryManager, roots: string[] = []) {
  if (method === 'GET') {
    if (path === base + '/status') {
      const snap = snapshot()
      const schedule = db.prepare('SELECT next_due_at,last_run_id FROM automation_schedule WHERE id=1 AND config_hash=?').get(snap.hash)
      const active = activeRun(db)
      return { configHash: snap.hash, maintenance: snap.config.maintenance, next_due_at: schedule?.next_due_at ?? null,
        last_run_id: schedule?.last_run_id ?? null, active: active ? detail(db, active.id) : null, latest: runs(db)[0] ?? null }
    }
    if (path === base + '/runs') return { runs: runs(db) }
    const match = /^\/api\/maintenance\/runs\/([^/]+)$/.exec(path)
    if (match) return detail(db, match[1])
    if (path === base + '/proposals') {
      const kind = z.enum(['duplicate','taxonomy','conflict','stale']).optional().parse(params.get('kind') || undefined)
      const runId = z.uuidv7().optional().parse(params.get('runId') ?? undefined)
      return { proposals: proposals(db, kind, runId) }
    }
  }
  if (method === 'POST') {
    if (path === base + '/run') {
      const { expectedConfigHash, projectId, inspectRepository } = z.strictObject({
        inspectRepository: z.boolean().default(true),
        expectedConfigHash: z.string().optional(),
        projectId: z.string().min(1).max(128).optional(),
      }).parse(body)
      let scopeOverride: [{ scope_type: 'project'; scope_id: string }] | undefined
      if (projectId !== undefined) {
        const exists = snapshot().config.projects.some(project => project.id === projectId)
        if (!exists) throw Object.assign(Error('Unknown project'), { code: 'BAD_REQUEST' })
        scopeOverride = [{ scope_type: 'project', scope_id: projectId }]
      }
      const { id, reused } = scheduleRun(db, true, expectedConfigHash, Date.now(), scopeOverride, inspectRepository ? roots : undefined)!
      wakeExecutor()
      return { ...detail(db, id), reused }
    }
    const ignore = /^\/api\/maintenance\/runs\/([^/]+)\/ignore-all$/.exec(path)
    if (ignore) return ignoreAll(db, ignore[1], body)
    const cancel = /^\/api\/maintenance\/runs\/([^/]+)\/cancel$/.exec(path)
    if (cancel) {
      z.strictObject({}).parse(body)
      return transaction(db, () => {
        detail(db, cancel[1])
        cancelRunInTx(db, cancel[1])
        return detail(db, cancel[1])
      })
    }
    if (path === base + '/proposals/batch-safe') return resolve(db, body)
    const match = /^\/api\/maintenance\/proposals\/([^/]+)\/resolve$/.exec(path)
    if (match) {
      if (body && typeof body === 'object' && 'advisoryRef' in body) {
        const { advisoryRef, ...decision } = body
        if (!advisory) throw Object.assign(Error('Advisory source unavailable'), { code: 'CONFLICT' })
        return advisory.confirm(match[1], advisoryRef, decision, () => resolve(db, decision, match[1]))
      }
      return resolve(db, body, match[1])
    }
  }
  throw Object.assign(Error('Maintenance endpoint not found'), { code: 'NOT_FOUND' })
}
