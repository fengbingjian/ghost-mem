import { transaction, type DB } from '../db.js'
import { hash, now, uuid } from '../util.js'

export interface IngestRequest {
  machineId: string
  projectId: string
  cwd: string
  source: string
  externalSessionId: string
  path: string
  ts: string
  manual: boolean
}

export interface DelayedIngest {
  request: IngestRequest
  trigger: string
  round: number
}

type JobType = 'ingest_transcript' | 'extract_session'
export interface Job {
  id: string
  type: JobType
  machine_id: string
  payload: string
  lease_owner: string
  generation: number
  claimed_revision: number
  desired_revision: number
  attempts: number
  max_attempts: number
}

const leaseMatch = `id = ? AND status = 'running' AND lease_owner = ? AND generation = ? AND machine_id = ?`
const leaseKey = (job: Job) =>
  [job.id, job.lease_owner, job.generation, job.machine_id] as const

export function enqueueExtraction(
  db: DB,
  sessionId: string,
  revision: number,
): void {
  const ts = now()
  const machine = (db.prepare('SELECT machine_id FROM sessions WHERE id=?').get(sessionId) as {machine_id:string}|undefined)?.machine_id
  if (!machine) return
  db.prepare(
    `INSERT INTO jobs (id, type, machine_id, dedupe_key, payload, desired_revision, run_after, created_at, updated_at)
    VALUES (?, 'extract_session', ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (dedupe_key) WHERE status IN ('pending', 'running') DO UPDATE SET
      desired_revision = MAX(jobs.desired_revision, excluded.desired_revision),
      run_after = CASE WHEN jobs.status = 'pending' THEN MIN(jobs.run_after, excluded.run_after) ELSE jobs.run_after END,
      attempts = CASE WHEN jobs.status = 'pending' AND jobs.desired_revision < excluded.desired_revision THEN 0 ELSE jobs.attempts END,
      updated_at = excluded.updated_at`,
  ).run(
    uuid(),
    machine,
    `${machine}:extract:${sessionId}`,
    JSON.stringify({ sessionId }),
    revision,
    ts,
    ts,
    ts,
  )
}

export function enqueueDelayed(db: DB, payload: DelayedIngest): void {
  const ts = now()
  const runAfter = new Date(Date.parse(ts) + 3000).toISOString()
  const key = hash(JSON.stringify([payload.trigger, payload.round]))
  const machine = payload.request.machineId
  db.prepare(
    `INSERT INTO jobs (id, type, machine_id, dedupe_key, payload, run_after, created_at, updated_at)
    VALUES (?, 'ingest_transcript', ?, ?, ?, ?, ?, ?)
    ON CONFLICT (dedupe_key) WHERE status IN ('pending', 'running') DO NOTHING`,
  ).run(uuid(), machine, `${machine}:ingest:${key}`, JSON.stringify(payload), runAfter, ts, ts)
}

export function claim(db: DB, owner: string, machineId: string): Job | undefined {
  return transaction(db, () => {
    const ts = now()
    db.prepare(
      `UPDATE jobs SET status = 'dead', lease_owner = NULL, lease_until = NULL,
      last_error = 'job lease expired at retry limit', completed_at = ?, updated_at = ?
      WHERE machine_id = ? AND type IN ('ingest_transcript', 'extract_session') AND status = 'running'
        AND lease_until <= ? AND desired_revision <= claimed_revision AND attempts >= max_attempts`,
    ).run(ts, ts, ts, machineId)
    const until = new Date(Date.parse(ts) + 60_000).toISOString()
    return db
      .prepare(
        `UPDATE jobs SET status = 'running', lease_owner = ?, lease_until = ?, generation = generation + 1,
      attempts = CASE WHEN desired_revision > claimed_revision THEN 1 ELSE attempts + 1 END,
      claimed_revision = desired_revision, updated_at = ?
      WHERE id = (
        SELECT id FROM jobs WHERE machine_id = ? AND type IN ('ingest_transcript', 'extract_session')
          AND ((status = 'pending' AND run_after <= ?) OR (status = 'running' AND lease_until <= ?))
        ORDER BY run_after, created_at, id LIMIT 1
      ) RETURNING *`,
      )
      .get(owner, until, ts, machineId, ts, ts) as unknown as Job | undefined
  })
}

export function currentJob(db: DB, job: Job): Job | undefined {
  return db
    .prepare(`SELECT * FROM jobs WHERE ${leaseMatch} AND lease_until > ?`)
    .get(...leaseKey(job), now()) as unknown as Job | undefined
}

// Call only after checking currentJob in the same transaction as the job's outputs.
export function complete(db: DB, job: Job): void {
  const ts = now()
  const more = job.desired_revision > job.claimed_revision
  db.prepare(
    `UPDATE jobs SET status = ?, processed_revision = claimed_revision,
    lease_owner = NULL, lease_until = NULL, run_after = ?, updated_at = ?, completed_at = ?,
    attempts = CASE WHEN ? THEN 0 ELSE attempts END, last_error = NULL WHERE ${leaseMatch}`,
  ).run(
    more ? 'pending' : 'done',
    ts,
    ts,
    more ? null : ts,
    Number(more),
    ...leaseKey(job),
  )
}

export function retry(db: DB, job: Job, message: string): void {
  transaction(db, () => {
    const active = currentJob(db, job)
    if (!active) return
    const ts = now()
    const more = active.desired_revision > active.claimed_revision
    const exhausted = !more && active.attempts >= active.max_attempts
    const delay = more ? 0 : 1000 * 2 ** (active.attempts - 1)
    db.prepare(
      `UPDATE jobs SET status = ?, lease_owner = NULL, lease_until = NULL,
      attempts = ?, run_after = ?, updated_at = ?, completed_at = ?, last_error = ? WHERE ${leaseMatch}`,
    ).run(
      exhausted ? 'dead' : 'pending',
      more ? 0 : active.attempts,
      new Date(Date.parse(ts) + delay).toISOString(),
      ts,
      exhausted ? ts : null,
      message,
      ...leaseKey(active),
    )
  })
}
