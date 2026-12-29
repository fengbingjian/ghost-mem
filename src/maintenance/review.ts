import { z } from 'zod'
import { mergeFieldsSchema, metadataFieldsSchema, revisionFieldsSchema } from '../agent/index.js'
import { conflict } from '../automation/queue.js'
import type { MaintenanceInput } from '../automation/schedule.js'
import { snapshot, type Config } from '../config.js'
import { identities, transaction, type DB } from '../db.js'
import { visibleMemory } from '../locality.js'
import { loadMachine } from '../machine.js'
import { archiveMemoryInTx, updateMemoryInTx, type MemoryRow } from '../memory.js'
import { syncAfterReview } from '../projects.js'
import { hash, now } from '../util.js'
import { finishReview, type ProposalPayload } from './scan.js'
import { groupKey } from './snapshot.js'

const version = z.int().positive()
const target = z.uuidv7()
const edit = { expectedVersion: version }
const content = mergeFieldsSchema.shape.content
const decision = z.discriminatedUnion('action', [
  z.strictObject({ ...edit, action: z.literal('ignore') }),
  z.strictObject({ ...edit, action: z.literal('keep'), keep_id: target }),
  z.strictObject({ ...edit, action: z.literal('merge'), keep_id: target, content: content.optional(), fields: revisionFieldsSchema.optional() }),
  z.strictObject({ ...edit, action: z.literal('archive') }),
  z.strictObject({ ...edit, action: z.literal('revise'), content: content.optional(), fields: revisionFieldsSchema.optional() }),
  z.strictObject({ ...edit, action: z.literal('apply'), fields: metadataFieldsSchema.optional() }),
])
type Decision = z.infer<typeof decision>
const batch = z.strictObject({ proposals: z.array(z.strictObject({ id: target, ...edit })).min(1).max(100) })
const ignoreRequest = z.strictObject({
  expectedRunVersion: version, expectedPendingCount: z.int().nonnegative(),
  expectedPendingDigest: z.string().max(128),
})

function pendingSet(db: DB, runId: string) {
  const rows = db.prepare("SELECT id,version FROM maintenance_proposals WHERE run_id=? AND status='pending' ORDER BY id,version").all(runId)
  return { pendingCount: rows.length, pendingDigest: hash(JSON.stringify(rows.map(row => [row.id, row.version]))) }
}

export function reviewCounts(db: DB, runIds: string[]) {
  const visible = new Map<string, number>()
  const ids = new Set(runIds)
  for (const item of pending(db, snapshot().config, true)) {
    if (ids.has(item.run_id) && item.valid) visible.set(item.run_id, (visible.get(item.run_id) ?? 0) + 1)
  }
  return (id: string) => {
    const set = pendingSet(db, id)
    return { ...set, stalePendingCount: Math.max(0, set.pendingCount - (visible.get(id) ?? 0)) }
  }
}

export function ignoreAll(db: DB, runId: string, body: unknown) {
  const request = ignoreRequest.parse(body)
  return transaction(db, () => {
    const run = db.prepare(`SELECT version FROM automation_runs WHERE id=? AND machine_id=? AND kind='maintenance'
      AND status='awaiting_review'`).get(runId, loadMachine().machine_id)
    if (run?.version !== request.expectedRunVersion) conflict('Maintenance run or pending proposals changed')
    const pending = pendingSet(db, runId)
    if (pending.pendingCount !== request.expectedPendingCount ||
      pending.pendingDigest !== request.expectedPendingDigest) conflict('Maintenance run or pending proposals changed')
    const time = now()
    db.prepare(`UPDATE maintenance_proposals SET status='ignored',resolved_payload_json=?,applied_memory_ids_json='[]',
      updated_at=?,resolved_at=?,version=version+1 WHERE run_id=? AND status='pending'`)
      .run(JSON.stringify({ action: 'ignore', source: 'ignore-all' }), time, time, runId)
    finishReview(db, runId)
    return { committed: true, ignoredCount: pending.pendingCount }
  })
}

function scopeExists(config: Config, row: MemoryRow) {
  switch (row.scope_type) {
    case 'global': return row.scope_id === 'global'
    case 'project': return config.projects.some(project => project.id === row.scope_id)
    case 'group': return config.groups.some(group => group.id === row.scope_id)
    case 'template': return config.templates.some(template => template.id === row.scope_id)
  }
}

function pending(db: DB, config: Config, metadataOnly = false, proposalId?: string) {
  const machine = loadMachine().machine_id
  const visible = visibleMemory(machine)
  const fields = metadataOnly ? 'id,scope_type,scope_id,tier,locality,version,status'
    : 'id,scope_type,scope_id,tier,category,topic,title,summary,content,tags,locality,version,status,created_at,updated_at,source'
  const read = db.prepare('SELECT ' + fields + ' FROM memories m WHERE id=? AND ' + visible.sql)
  const columns = metadataOnly ? 'p.id,p.run_id,p.version,p.target_ids_json,p.expected_versions_json,p.payload_json'
    : "p.*,r.coverage_json->>'summary' AS runSummary"
  const rows = db.prepare(`SELECT ${columns},r.input_json FROM maintenance_proposals p
    JOIN automation_runs r ON r.id=p.run_id WHERE r.machine_id=? AND r.kind='maintenance'
    AND r.status='awaiting_review' AND p.status='pending' AND (? IS NULL OR p.id=?) ORDER BY r.created_at DESC,r.id DESC,p.payload_json->>'$._meta.order'`).all(machine, proposalId ?? null, proposalId ?? null)
  return rows.map(row => {
    const ids: string[] = JSON.parse(String(row.target_ids_json))
    const versions: number[] = JSON.parse(String(row.expected_versions_json))
    const targets = ids.map(id => read.get(id, ...visible.params) as MemoryRow)
    const { _meta, ...payload }: Partial<ProposalPayload> = JSON.parse(String(row.payload_json))
    const input: MaintenanceInput = JSON.parse(String(row.input_json))
    const valid = Boolean(_meta?.groupKey) && targets.every((target, index) => target && target.status === 'active' && target.version === versions[index]
      && !(target.tier === 'episodic' && payload.fields?.topic)
      && groupKey(target) === _meta!.groupKey && scopeExists(config, target)
      && input.scopes.some(scope => target.scope_type === scope.scope_type && target.scope_id === scope.scope_id))
    const displayAction = row.kind === 'conflict' ? 'conflict' : row.action === 'merge' || row.action === 'archive' ? row.action : 'update'
    return { id: String(row.id), version: Number(row.version), run_id: String(row.run_id), created_at: row.created_at, kind: row.kind,
      action: row.action, displayAction, rationale: row.rationale, payload, target_ids: ids, runSummary: row.runSummary,
      expected_versions: versions, targets, ...(_meta ?? { refs: [], source: 'agent' as const, groupKey: '', order: 0, truncated: false, redacted: false }), valid }
  })
}

export type Proposal = ReturnType<typeof pending>[number]
export function loadValidProposal(db: DB, proposalId: string, config = snapshot().config) {
  const item = pending(db, config, false, proposalId)[0]
  return item?.valid ? item : undefined
}
function competingTargets(items: Proposal[]) {
  const counts = new Map<string, number>()
  for (const item of items) {
    if (!item.valid) continue
    for (const id of item.target_ids) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return (item: Proposal) => item.target_ids.some(id => (counts.get(id) ?? 0) > 1)
}

function hasRedaction(fields: unknown) {
  return JSON.stringify(fields ?? {}).includes('[REDACTED]')
}

function safeBatchEligible(item: Proposal, competing: boolean) {
  return item.valid && item.kind === 'taxonomy' && !competing && !item.truncated && !item.redacted && !hasRedaction(item.payload.fields) &&
    !(item.targets[0].tier === 'episodic' && item.payload.fields?.topic)
}

export function proposals(db: DB, kind?: string, runId?: string) {
  const all = pending(db, snapshot().config)
  const competes = competingTargets(all)
  return all.filter(item => item.valid && (!kind || item.kind === kind) && (!runId || item.run_id === runId)).map(item => {
    const competing = competes(item)
    const safe = safeBatchEligible(item, competing)
    return { ...item, evidence: item.payload.evidence, competing, safe, safeBatchEligible: safe,
      targets: item.targets.map(row => ({ ...row, tags: JSON.parse(row.tags) })) }
  })
}

function validate(item: Proposal, choice: Decision) {
  if (choice.action === 'ignore') return
  if (item.targets[0]?.tier === 'episodic' && (item.payload.fields?.topic || ('fields' in choice && choice.fields?.topic)))
    conflict('Episodic memories cannot have a topic')
  if (item.truncated && (choice.action === 'merge' || choice.action === 'keep' || choice.action === 'archive' ||
    (choice.action === 'revise' && (choice.content !== undefined || choice.fields?.content !== undefined))))
    throw Error('Truncated memory requires a non-destructive decision')
  if (item.kind === 'taxonomy' && choice.action === 'apply') return
  if (item.kind === 'taxonomy' && choice.action === 'revise' && choice.fields && !choice.content) {
    metadataFieldsSchema.parse(choice.fields)
    return
  }
  if (item.action === 'archive' && choice.action === 'archive') return
  if (item.action === 'revise' && choice.action === 'revise') return
  if ((item.kind === 'duplicate' || item.kind === 'conflict') &&
    (choice.action === 'merge' || (item.kind === 'conflict' && choice.action === 'keep')) &&
    item.target_ids.includes(choice.keep_id)) return
  throw Error('Explicit human decision required for this proposal')
}

export function validateDraft(item: Proposal, draft: unknown) {
  const choice = decision.parse(draft)
  validate(item, choice)
  const fields = reviewedFields(item, choice)
  if (item.targets[0].tier === 'episodic' && fields?.topic) conflict('Episodic memories cannot have a topic')
  return { ...choice, fields }
}

function reviewedFields(item: Proposal, choice: Decision) {
  if (choice.action === 'apply') {
    const fields = metadataFieldsSchema.parse(choice.fields ?? item.payload.fields)
    if (hasRedaction(fields)) throw Error('Redacted fields require a complete human edit')
    return fields
  }
  if (choice.action !== 'merge' && choice.action !== 'revise') return undefined
  if (choice.content !== undefined && choice.fields?.content !== undefined) throw Error('Ambiguous content')
  const edited = choice.content ?? choice.fields?.content
  if (choice.action === 'merge' && choice.keep_id !== item.payload.keep_id && !edited)
    throw Error('Changing the keeper requires explicit content')
  const fields = { ...item.payload.fields, ...choice.fields, ...(edited !== undefined && { content: edited }) }
  if (hasRedaction(fields) || (fields.content !== undefined && item.redacted && !edited))
    throw Error('Redacted fields require a complete human edit')
  return choice.action === 'merge' ? mergeFieldsSchema.parse(fields) : revisionFieldsSchema.parse(fields)
}

export function resolve(db: DB, body: unknown, id?: string) {
  const requests: { id: string; choice: Decision }[] = id ? [{ id, choice: decision.parse(body) }] : batch.parse(body).proposals.map(entry => ({
    id: entry.id, choice: { action: 'apply' as const, expectedVersion: entry.expectedVersion },
  }))
  const result = transaction(db, () => {
    const snap = snapshot()
    const all = pending(db, snap.config)
    const competes = competingTargets(all)
    const used = new Set<string>()
    const items = requests.map(({ id: proposalId, choice }) => {
      const item = all.find(item => item.id === proposalId)
      if (!item || item.version !== choice.expectedVersion) conflict('Maintenance proposal changed')
      if (!id && item.kind !== 'taxonomy') conflict('Only taxonomy proposals qualify for batch approval')
      if (item.target_ids.some(target => used.has(target))) conflict('Overlapping proposal targets')
      item.target_ids.forEach(target => used.add(target))
      validate(item, choice)
      return { item, choice }
    })
    if (!id && new Set(items.map(({ item }) => item.run_id)).size !== 1) conflict('Batch approval requires a single run')
    const stale = items.filter(({ item }) => !item.valid)
    if (stale.length) {
      for (const { item } of stale) {
        db.prepare("UPDATE maintenance_proposals SET status='stale',version=version+1,updated_at=? WHERE id=?").run(now(), item.id)
        finishReview(db, item.run_id)
      }
      return null
    }
    if (!id && items.some(({ item }) => !safeBatchEligible(item, competes(item)))) conflict('Proposal is not eligible for batch approval')
    if (items.some(({ choice }) => choice.action !== 'ignore')) identities(db, snap)
    let changedCore = false
    const ids: string[] = []
    for (const { item, choice } of items) {
      const applied: string[] = []
      const resolved: Record<string, unknown> = { action: choice.action }
      if (choice.action !== 'ignore') {
        const keep = 'keep_id' in choice ? choice.keep_id : item.target_ids[0]
        const row = item.targets.find(target => target.id === keep)!
        const fields = reviewedFields(item, choice)
        if (fields) {
          if (row.tier === 'episodic' && fields.topic) conflict('Episodic memories cannot have a topic')
          const revision = updateMemoryInTx(db, { snap }, { ...fields, id: keep, expectedVersion: row.version })
          if (revision.id !== row.id || row.tier === 'episodic') applied.push(revision.id)
          resolved.fields = fields
        }
        if ('keep_id' in choice) resolved.keep_id = keep
        for (const target of item.targets) {
          if (target.id === keep && choice.action !== 'archive') continue
          archiveMemoryInTx(db, { snap }, target.id, target.version)
          applied.push(target.id)
        }
      }
      const time = now()
      db.prepare(`UPDATE maintenance_proposals SET status=?,resolved_payload_json=?,applied_memory_ids_json=?,
        updated_at=?,resolved_at=?,version=version+1 WHERE id=?`).run(choice.action === 'ignore' ? 'ignored' : 'applied',
        JSON.stringify(resolved), JSON.stringify(applied), time, time, item.id)
      if (applied.length && item.targets[0].tier === 'core') changedCore = true
      ids.push(...applied)
      finishReview(db, item.run_id)
    }
    if (ids.length) {
      const stale = db.prepare(`UPDATE maintenance_proposals SET status='stale',version=version+1,updated_at=?
        WHERE status='pending' AND id=? RETURNING run_id`)
      for (const item of all) {
        if (item.valid && item.target_ids.some(target => used.has(target)) && stale.get(now(), item.id))
          finishReview(db, item.run_id)
      }
    }
    if (snapshot().hash !== snap.hash) conflict('Maintenance configuration changed')
    return { memoryIds: ids, changedCore }
  })
  if (!result) conflict('Maintenance target was changed or is unavailable')
  return { committed: true, memoryIds: result.memoryIds, ...(result.changedCore ? syncAfterReview(db) : {}) }
}
