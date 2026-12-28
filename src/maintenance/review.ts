import { z } from 'zod'
import { metadataFieldsSchema, type MaintenanceProposal } from '../agent/index.js'
import { conflict } from '../automation/queue.js'
import { expandScopes, type Scope } from '../automation/schedule.js'
import { snapshot } from '../config.js'
import { identities, transaction, type DB } from '../db.js'
import { visibleMemory } from '../locality.js'
import { loadMachine } from '../machine.js'
import { archiveMemoryInTx, updateMemoryInTx, type MemoryRow } from '../memory.js'
import { syncAfterReview } from '../projects.js'
import { redact } from '../security/redact.js'
import { now } from '../util.js'
import { finishReview, type LocalDuplicate } from './scan.js'

const version = z.int().positive()
const content = z.string().refine(value => value.trim().length > 0)
const target = z.uuidv7()
const edit = { expectedVersion: version }
const decision = z.discriminatedUnion('action', [
  z.strictObject({ ...edit, action: z.literal('ignore') }),
  z.strictObject({ ...edit, action: z.literal('keep'), keep_id: target }),
  z.strictObject({ ...edit, action: z.literal('merge'), keep_id: target, content }),
  z.strictObject({ ...edit, action: z.literal('archive') }),
  z.strictObject({ ...edit, action: z.literal('revise'), content }),
  z.strictObject({ ...edit, action: z.literal('apply'), fields: metadataFieldsSchema.optional() }),
])
type Decision = z.infer<typeof decision>
const batch = z.strictObject({ proposals: z.array(z.strictObject({ id: target, ...edit })).min(1).max(100) })
type Proposal = (MaintenanceProposal | LocalDuplicate) & { id: string; version: number; run_id: string; created_at: string; targets: MemoryRow[] }

function pending(db: DB, machine: string, id?: string) {
  const visible = visibleMemory(machine)
  const read = db.prepare(`SELECT id,scope_type,scope_id,tier,category,topic,title,summary,content,tags,locality,version,
    status,created_at,updated_at,source FROM memories m WHERE id=? AND ` + visible.sql)
  const rows = db.prepare(`SELECT p.* FROM maintenance_proposals p JOIN automation_runs r ON r.id=p.run_id
    WHERE r.machine_id=? AND r.kind='maintenance' AND r.status='awaiting_review' AND p.status='pending'
    AND (? IS NULL OR p.id=?) ORDER BY p.created_at DESC,p.id`).all(machine, id ?? null, id ?? null)
  return rows.map(row => {
    const ids: string[] = JSON.parse(String(row.target_ids_json))
    const targets = ids.map(id => read.get(id, ...visible.params) as MemoryRow | undefined)
    return { id: row.id, version: row.version, run_id: row.run_id, created_at: row.created_at, kind: row.kind,
      action: row.action, rationale: row.rationale, payload: JSON.parse(String(row.payload_json)), target_ids: ids,
      expected_versions: JSON.parse(String(row.expected_versions_json)), targets } as Proposal
  })
}

function matches(item: Proposal, scopes: Scope[]) {
  return item.targets.every((row, index) => row && row.status === 'active' && row.version === item.expected_versions[index]
    && scopes.some(scope => row.scope_type === scope.scope_type && row.scope_id === scope.scope_id)
    && row.scope_type === item.targets[0].scope_type && row.scope_id === item.targets[0].scope_id
    && row.locality === item.targets[0].locality && row.tier === item.targets[0].tier)
}

function safeBatchEligible(items: Proposal[]) {
  const counts = new Map<string, number>()
  for (const item of items) {
    for (const target of item.target_ids) counts.set(target, (counts.get(target) ?? 0) + 1)
  }
  return (item: Proposal) => item.kind === 'taxonomy' && item.target_ids.every(target => counts.get(target) === 1)
}

export function proposals(db: DB, kind?: string) {
  const scopes = expandScopes(snapshot().config)
  const all = pending(db, loadMachine().machine_id)
  const eligible = safeBatchEligible(all)
  const items = all.filter(item => matches(item, scopes))
  return items.filter(item => !kind || item.kind === kind).map(item => {
    const evidence = item.kind === 'conflict' ? item.payload.evidence?.map(entry => ({ ...entry,
      matched: item.targets.find(row => row.id === entry.id)!.content.includes(entry.quote) })) : undefined
    const safe = eligible(item)
    return { ...item, evidence, safe, safeBatchEligible: safe,
      targets: item.targets.map(row => ({ ...row, tags: JSON.parse(row.tags) })) }
  })
}

function validate(item: Proposal, choice: Decision) {
  if (choice.action === 'ignore') return
  if (item.kind === 'taxonomy' && choice.action === 'apply') return
  if (item.kind === 'stale' && ['archive','revise'].includes(choice.action)) return
  if ((item.kind === 'duplicate' || item.kind === 'conflict') &&
    (choice.action === 'merge' || (item.kind === 'conflict' && choice.action === 'keep')) &&
    item.target_ids.includes(choice.keep_id)) return
  throw Error('Explicit human decision required for this proposal')
}

export function resolve(db: DB, body: unknown, id?: string) {
  const requests: { id: string; choice: Decision }[] = id ? [{ id, choice: decision.parse(body) }] : batch.parse(body).proposals.map(entry => ({
    id: entry.id, choice: { action: 'apply' as const, expectedVersion: entry.expectedVersion },
  }))
  const memoryIds = transaction(db, () => {
    const snap = snapshot()
    const scopes = expandScopes(snap.config)
    const machine = loadMachine().machine_id
    const all = pending(db, machine, id)
    const eligible = safeBatchEligible(all)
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
    const stale = items.filter(({ item }) => !matches(item, scopes))
    if (stale.length) {
      for (const { item } of stale) {
        db.prepare("UPDATE maintenance_proposals SET status='stale',version=version+1,updated_at=? WHERE id=?").run(now(), item.id)
        finishReview(db, item.run_id)
      }
      return null
    }
    if (!id && items.some(({ item }) => !eligible(item))) conflict('A target has competing pending proposals')
    identities(db, snap)
    const ids: string[] = []
    for (const { item, choice } of items) {
      const applied: string[] = []
      const resolved: Record<string, unknown> = { action: choice.action }
      if (choice.action !== 'ignore') {
        const keep = 'keep_id' in choice ? choice.keep_id : item.target_ids[0]
        const row = item.targets.find(target => target.id === keep)!
        const fields = choice.action === 'apply' ? metadataFieldsSchema.parse(choice.fields ?? item.payload)
          : 'content' in choice ? { content: redact(choice.content) } : undefined
        if (fields) {
          const revision = updateMemoryInTx(db, { snap }, { ...fields, id: keep, expectedVersion: row.version })
          applied.push(revision.id)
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
      ids.push(...applied)
      finishReview(db, item.run_id)
    }
    if (snapshot().hash !== snap.hash) conflict('Maintenance configuration changed')
    return ids
  })
  if (!memoryIds) conflict('Maintenance target was changed or is unavailable')
  return { committed: true, memoryIds, ...syncAfterReview(db) }
}
