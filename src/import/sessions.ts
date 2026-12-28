import { z } from 'zod'
import { agentTargetSchema, type AgentTarget } from '../agent/index.js'
import { cancelRunInTx, conflict, detectAgents, enqueueInTx } from '../automation/queue.js'
import { assertImportReady } from '../bundle/recovery.js'
import { id, snapshot, type ConfigSnapshot } from '../config.js'
import { transaction, type DB } from '../db.js'
import { loadMachine } from '../machine.js'
import { now, uuid } from '../util.js'
import { directory } from './paths.js'
import { stagingRoot, checkInventory } from './staging.js'

export type Session = {
  id: string; machine_id: string; run_id: string; status: string; version: number
  target_scope_type: AgentTarget['scope_type']; target_scope_id: string; target_locality: AgentTarget['locality']
  source_root: string; source_kind: 'directory' | 'staging'; staging_id: string | null
  budget_json: string; scan_manifest_json: string; expires_at: string | null; cleaned_at: string | null
}

export function session(db: DB, sessionId: string) {
  assertImportReady(db)
  const row = db.prepare('SELECT * FROM import_sessions WHERE id=? AND machine_id=?').get(id.parse(sessionId), loadMachine().machine_id) as Session | undefined
  if (!row) throw Object.assign(Error('Import session not found'), { code: 'NOT_FOUND' })
  return row
}

export function targetOf(row: Session): AgentTarget {
  return { scope_type: row.target_scope_type, scope_id: row.target_scope_id, locality: row.target_locality }
}

function validateTarget(snap: ConfigSnapshot, target: AgentTarget) {
  const { projects, groups, templates } = snap.config
  const owners = { project: projects, group: groups, template: templates, global: [{ id: 'global' }] }
  if (!owners[target.scope_type].some(item => item.id === target.scope_id)) throw Error('Target scope is unavailable')
}

export function listSessions(db: DB) {
  return db.prepare(`SELECT id,source_kind,source_root,status,version,created_at,cleaned_at,target_scope_type,target_scope_id,target_locality
    FROM import_sessions WHERE machine_id=? ORDER BY created_at DESC,id DESC`).all(loadMachine().machine_id)
}

export function detail(db: DB, sessionId: string) {
  const row = session(db, sessionId)
  const run = db.prepare(`SELECT provider,model,timeout_seconds,status,cancel_requested,progress_json,coverage_json,error_code,error_message
    FROM automation_runs WHERE id=? AND machine_id=?`).get(row.run_id, row.machine_id)!
  const proposals = db.prepare(`SELECT * FROM import_proposals WHERE session_id=? AND run_id=? ORDER BY batch_key,ordinal`)
    .all(row.id, row.run_id).map(({ tags_json, similarity_json, ...proposal }) => ({ ...proposal,
      id: String(proposal.id), version: Number(proposal.version), memory_id: proposal.memory_id as string | null,
      tags: JSON.parse(String(tags_json)), similarity: JSON.parse(String(similarity_json)) }))
  const { budget_json, scan_manifest_json, ...fields } = row
  const { progress_json, coverage_json, ...state } = run
  return { ...fields, files: JSON.parse(budget_json).files, manifest: JSON.parse(scan_manifest_json), run: state, progress: JSON.parse(String(progress_json)),
    coverage: JSON.parse(String(coverage_json)), proposals }
}

const createRequest = z.strictObject({ target: agentTargetSchema, sourceKind: z.enum(['directory', 'staging']),
  directory: z.string().optional(), expectedConfigHash: z.string().optional() })

export function createSession(db: DB, body: unknown, allowRoots: string[]) {
  const request = createRequest.parse(body)
  const snap = snapshot()
  if (request.expectedConfigHash && request.expectedConfigHash !== snap.hash) conflict()
  const { target, sourceKind } = request
  validateTarget(snap, target)
  const staging = sourceKind === 'staging'
  if (staging && request.directory !== undefined) throw Error('Staging directory is managed by GhostMem')
  const sessionId = uuid()
  const roots = [...allowRoots, snap.config.imports.default_directory]
  const source = staging ? undefined : directory(request.directory ?? snap.config.imports.default_directory, roots)
  const expires = staging ? new Date(Date.now() + 7 * 86400000).toISOString() : null
  transaction(db, () => {
    assertImportReady(db)
    const selection = snap.config.background_agent.provider
    // A draft reserves the required run foreign key. Only scan makes the run eligible for claim.
    const run = enqueueInTx(db, snap, 'import', { sessionId }, selection === 'auto' ? 'pi' : selection)
    db.prepare(`INSERT INTO import_sessions (id,run_id,machine_id,target_scope_type,target_scope_id,target_locality,
      source_kind,source_root,staging_id,status,budget_json,created_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?,'draft',?,?,?)`)
      .run(sessionId, run, loadMachine().machine_id, target.scope_type, target.scope_id, target.locality,
        sourceKind, source ?? stagingRoot(sessionId, true), staging ? sessionId : null, JSON.stringify({ files: [], pastes: 0 }), now(), expires)
  })
  return detail(db, sessionId)
}

export async function queueScan(db: DB, sessionId: string, body: unknown, allowRoots: string[]) {
  const { expectedVersion } = z.strictObject({ expectedVersion: z.int().positive() }).parse(body)
  const snap = snapshot()
  const before = session(db, sessionId)
  if (before.version !== expectedVersion || ['queued','scanning','expired','applying'].includes(before.status)) conflict()
  const { current } = await detectAgents(snap)
  if (!current) throw Error('No usable background agent. Check system settings.')
  transaction(db, () => {
    const row = session(db, sessionId)
    if (row.version !== expectedVersion || snapshot().hash !== snap.hash || row.cleaned_at || (row.expires_at && row.expires_at <= now())) conflict()
    validateTarget(snap, targetOf(row))
    const roots = [...allowRoots, snap.config.imports.default_directory].filter(Boolean)
    if (row.source_kind === 'staging') checkInventory(row)
    else directory(row.source_root, roots)
    const input = JSON.stringify({ sessionId, roots })
    let runId = row.run_id
    if (row.status === 'draft') {
      const { model, timeout_seconds } = snap.config.background_agent
      db.prepare('UPDATE automation_runs SET input_json=?,provider=?,model=?,timeout_seconds=?,config_hash=?,version=version+1 WHERE id=?')
        .run(input, current, model, timeout_seconds, snap.hash, runId)
    } else {
      db.prepare("UPDATE import_proposals SET status='superseded',version=version+1,updated_at=? WHERE session_id=? AND status='pending'").run(now(), row.id)
      db.prepare("UPDATE automation_runs SET status='expired',version=version+1 WHERE id=? AND status='awaiting_review'").run(runId)
      runId = enqueueInTx(db, snap, 'import', { sessionId, roots }, current)
    }
    db.prepare("UPDATE import_sessions SET run_id=?,status='queued',version=version+1,scan_manifest_json='{}' WHERE id=?").run(runId, row.id)
  })
  return detail(db, sessionId)
}

export function cancel(db: DB, sessionId: string) {
  transaction(db, () => {
    const row = session(db, sessionId)
    if (!['queued','scanning'].includes(row.status)) conflict()
    cancelRunInTx(db, row.run_id)
    if (row.status === 'queued') db.prepare("UPDATE import_sessions SET status='canceled',version=version+1 WHERE id=?").run(row.id)
  })
  return detail(db, sessionId)
}
