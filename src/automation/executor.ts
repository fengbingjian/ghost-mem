import { setTimeout as delay } from 'node:timers/promises'
import { AgentError } from '../agent/index.js'
import { assertImportReady } from '../bundle/recovery.js'
import { openDB, transaction, type DB } from '../db.js'
import { loadMachine } from '../machine.js'
import { redact } from '../security/redact.js'
import { now, uuid } from '../util.js'
import { scheduleTick } from './schedule.js'
import { saveCursors, scanMaintenance, supersedePrevious } from '../maintenance/scan.js'
import { scanImport } from '../import/scan.js'
import { expireStaging } from '../import/staging.js'
import type { Run } from './queue.js'

const key = 'automation-executor'
const leaseUntil = () => new Date(Date.now() + 20000).toISOString()
const heartbeatMs = 5000

// Both fences live in memory.db so a takeover and a late batch cannot commit together.
function acquire(db: DB, owner: string) {
  return db.prepare(`INSERT INTO meta(key,value) VALUES (?,json_object('owner',?,'until',?))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE json_extract(value,'$.until')<=?`)
    .run(key, owner, leaseUntil(), now()).changes === 1
}

function renew(db: DB, owner: string) {
  return db.prepare(`UPDATE meta SET value=json_set(value,'$.until',?) WHERE key=?
    AND json_extract(value,'$.owner')=? AND json_extract(value,'$.until')>?`)
    .run(leaseUntil(), key, owner, now()).changes === 1
}

function claim(db: DB, owner: string) {
  const time = now()
  const run = db.prepare(`UPDATE automation_runs SET status='running', lease_owner=?, lease_generation=lease_generation+1,
    lease_until=?, heartbeat_at=?, started_at=coalesce(started_at,?),version=version+1 WHERE id=(
      SELECT id FROM automation_runs WHERE machine_id=? AND
      (status='queued' OR (status='running' AND lease_until<=?)) AND (kind='maintenance' OR EXISTS
      (SELECT 1 FROM import_sessions WHERE run_id=automation_runs.id AND status IN ('queued','scanning')))
      ORDER BY created_at,id LIMIT 1) RETURNING *`)
    .get(owner, leaseUntil(), time, time, loadMachine().machine_id, time) as Run | undefined
  if (run) db.prepare("UPDATE import_sessions SET status='scanning',version=version+1 WHERE run_id=? AND status='queued'").run(run.id)
  return run
}

export type Execution = {
  run: Run
  signal: AbortSignal
  commit: <T>(write: () => T) => T
}

async function execute(db: DB, run: Run, stop: AbortSignal) {
  const controller = new AbortController()
  const signal = AbortSignal.any([stop, controller.signal])
  const fence = db.prepare(`SELECT cancel_requested FROM automation_runs WHERE id=? AND machine_id=? AND status='running'
    AND lease_owner=? AND lease_generation=? AND lease_until>? AND EXISTS (SELECT 1 FROM meta WHERE key=?
      AND json_extract(value,'$.owner')=? AND json_extract(value,'$.until')>?)`)
  function check() {
    assertImportReady(db)
    const time = now()
    const row = fence.get(run.id, loadMachine().machine_id, run.lease_owner, run.lease_generation, time, key, run.lease_owner, time)
    if (!row || row.cancel_requested) controller.abort()
    return row
  }
  function commit<T>(write: () => T) {
    return transaction(db, () => {
      check()
      signal.throwIfAborted()
      const result = write()
      check()
      signal.throwIfAborted()
      return result
    })
  }
  const heartbeat = setInterval(() => {
    try {
      transaction(db, () => {
        if (!check() || signal.aborted || !renew(db, run.lease_owner)) return controller.abort()
        db.prepare('UPDATE automation_runs SET heartbeat_at=?,lease_until=? WHERE id=?').run(now(), leaseUntil(), run.id)
      })
    } catch { controller.abort() }
  }, heartbeatMs)
  let failure: Error | undefined
  try {
    commit(() => undefined)
    if (JSON.parse(run.checkpoint_json).batch?.status === 'dispatched')
      throw Error('Interrupted model call. Start a new scan to retry explicitly.')
    const scan = run.kind === 'maintenance' ? scanMaintenance : scanImport
    await scan(db, { run, signal, commit })
  } catch (error) {
    failure = error instanceof Error ? error : Error('Automation failed')
  } finally { clearInterval(heartbeat) }
  return transaction(db, () => {
    const row = check()
    if (!row) return false
    if (row.cancel_requested) {
      db.prepare("UPDATE automation_runs SET status='canceled',finished_at=?,lease_owner=NULL,lease_until=NULL,version=version+1 WHERE id=?").run(now(), run.id)
      db.prepare("UPDATE import_sessions SET status='canceled',version=version+1 WHERE run_id=?").run(run.id)
      return true
    }
    if (signal.aborted) {
      db.prepare('UPDATE automation_runs SET lease_until=? WHERE id=?').run(now(), run.id)
      return false
    }
    const empty = run.kind === 'maintenance' && !db.prepare("SELECT 1 FROM maintenance_proposals WHERE run_id=? AND status='pending'").get(run.id)
    const status = failure ? 'failed' : empty ? 'succeeded' : 'awaiting_review'
    if (failure) {
      db.prepare(`UPDATE automation_runs SET
        coverage_json=json_set(coverage_json,'$.interrupted',json_extract(checkpoint_json,'$.batch.number')),
        checkpoint_json=json_set(checkpoint_json,'$.batch.status','interrupted'),
        progress_json=json_set(progress_json,'$.batch.status','interrupted')
        WHERE id=? AND json_extract(checkpoint_json,'$.batch.status')='dispatched'`).run(run.id)
    }
    db.prepare(`UPDATE automation_runs SET status=?,finished_at=?,lease_owner=NULL,lease_until=NULL,version=version+1,
      error_code=?,error_message=? WHERE id=?`).run(status, now(), failure instanceof AgentError ? failure.code : failure ? 'scan_failed' : null,
      failure ? redact(failure.message).slice(0, 1000) : null, run.id)
    if (!failure && run.kind === 'maintenance') {
      saveCursors(db, run)
      if (status === 'awaiting_review') supersedePrevious(db, run)
    }
    db.prepare('UPDATE import_sessions SET status=?,version=version+1 WHERE run_id=?').run(failure ? 'failed' : 'review', run.id)
    return true
  })
}

export async function work(once: boolean, signal: AbortSignal, scheduled = false) {
  const db = openDB()
  const owner = uuid()
  const release = () => db.prepare("DELETE FROM meta WHERE key=? AND json_extract(value,'$.owner')=?").run(key, owner)
  let sweep = 0
  // The daemon's automation worker owns scheduling, even while a model is running.
  const tick = () => {
    try { scheduleTick(db) } catch (error) { console.error(String(error)) }
  }
  const timer = scheduled ? setInterval(tick, 1000) : undefined
  try {
    if (scheduled) tick()
    while (!signal.aborted) {
      const acquired = transaction(db, () => acquire(db, owner))
      if (acquired) {
        try {
          if (Date.now() >= sweep) {
            expireStaging(db)
            sweep = Date.now() + 3600000
          }
          while (!signal.aborted) {
            const run = transaction(db, () => {
              assertImportReady(db)
              const next = renew(db, owner) ? claim(db, owner) : undefined
              if (!next) release()
              return next
            })
            if (!run) break
            if (!await execute(db, run, signal)) break
          }
        } finally {
          release()
        }
      }
      if (once) return
      await delay(1000, undefined, { signal }).catch(() => undefined)
    }
  } finally {
    clearInterval(timer)
    db.close()
  }
}
