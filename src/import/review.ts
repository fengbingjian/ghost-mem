import { z } from 'zod'
import { agentFieldsSchema, agentTargetSchema, type AgentFields } from '../agent/index.js'
import { conflict } from '../automation/queue.js'
import { id, snapshot } from '../config.js'
import { identities, transaction, type DB } from '../db.js'
import { visibleMemory } from '../locality.js'
import { fingerprint, saveCoreInTx } from '../memory.js'
import { syncAfterReview } from '../projects.js'
import { titleTokens } from '../search-text.js'
import { redact } from '../security/redact.js'
import { now } from '../util.js'
import { detail, session, targetOf, type Session } from './sessions.js'

export function similarity(db: DB, row: Session, item: Pick<AgentFields, 'title' | 'content'>) {
  const visible = visibleMemory(row.machine_id)
  const candidates = db.prepare(`SELECT id,title,content,fingerprint FROM memories m WHERE status='active' AND tier='core'
    AND scope_type=? AND scope_id=? AND ${visible.sql}`).all(row.target_scope_type, row.target_scope_id, ...visible.params)
  const tokens = new Set(titleTokens(item.title + ' ' + item.content))
  const print = fingerprint(item.content)
  return candidates.map(candidate => {
    const other = titleTokens(candidate.title + ' ' + candidate.content)
    const shared = other.filter(token => tokens.has(token)).length
    const score = candidate.fingerprint === print ? 1 : 2 * shared / Math.max(1, tokens.size + other.length)
    return { id: candidate.id, title: candidate.title, score: Math.round(score * 100) / 100 }
  }).filter(item => item.score >= 0.3).sort((a, b) => b.score - a.score).slice(0, 3)
}

const version = z.int().positive()
const expected = z.strictObject({ expectedSessionVersion: version, expectedVersion: version })
const editRequest = expected.extend({
  ...agentFieldsSchema.omit({ confidence: true }).partial().shape,
  locality: agentTargetSchema.shape.locality.optional(),
  status: z.literal('ignored').optional(),
})

function reviewSession(db: DB, sessionId: string, expectedVersion: number) {
  const row = session(db, sessionId)
  if (row.status !== 'review' || row.version !== expectedVersion) conflict()
  return row
}

function pending(db: DB, row: Session, proposalId: string, version: number) {
  const item = db.prepare(`SELECT * FROM import_proposals WHERE id=? AND session_id=? AND run_id=? AND version=? AND status='pending'`)
    .get(id.parse(proposalId), row.id, row.run_id, version) as (AgentFields & { locality: string; tags_json: string }) | undefined
  if (!item) conflict()
  return item
}

export function editProposal(db: DB, sessionId: string, proposalId: string, body: unknown) {
  const { expectedSessionVersion, expectedVersion, locality, status, ...patch } = editRequest.parse(body)
  transaction(db, () => {
    const row = reviewSession(db, sessionId, expectedSessionVersion)
    const item = pending(db, row, proposalId, expectedVersion)
    const target = agentTargetSchema.parse({ ...targetOf(row), locality: locality ?? item.locality })
    const fields = agentFieldsSchema.parse({ title: item.title, summary: item.summary, content: item.content, category: item.category,
      topic: item.topic, tags: JSON.parse(item.tags_json), confidence: item.confidence, ...patch })
    const clean = agentFieldsSchema.parse({ ...fields, title: redact(fields.title), content: redact(fields.content),
      summary: redact(fields.summary), topic: fields.topic && redact(fields.topic), tags: fields.tags.map(redact) })
    db.prepare(`UPDATE import_proposals SET title=?,summary=?,content=?,category=?,topic=?,tags_json=?,locality=?,
      similarity_json=?,status=?,version=version+1,updated_at=? WHERE id=?`).run(clean.title, clean.summary, clean.content,
      clean.category, clean.topic, JSON.stringify(clean.tags), target.locality, JSON.stringify(similarity(db, row, clean)),
      status ?? 'pending', now(), proposalId)
    db.prepare('UPDATE import_sessions SET version=version+1 WHERE id=?').run(row.id)
  })
  return detail(db, sessionId)
}

const applyRequest = z.strictObject({ expectedSessionVersion: version,
  proposals: z.array(z.strictObject({ id, expectedVersion: version })).min(1).max(120) })

export function apply(db: DB, sessionId: string, body: unknown) {
  const request = applyRequest.parse(body)
  const snap = snapshot()
  const memoryIds = transaction(db, () => {
    const row = reviewSession(db, sessionId, request.expectedSessionVersion)
    identities(db, snap)
    const ids = request.proposals.map(({ id, expectedVersion }) => {
      const item = pending(db, row, id, expectedVersion)
      const duplicate = db.prepare(`SELECT 1 FROM memories WHERE scope_type=? AND scope_id=? AND tier='core' AND status='active'
        AND fingerprint=? AND locality=? AND machine_id IS ?`).get(row.target_scope_type, row.target_scope_id,
        fingerprint(item.content), item.locality, item.locality === 'machine' ? row.machine_id : null)
      if (duplicate) conflict('An active memory already exists for this content')
      const memory = saveCoreInTx(db, { snap }, { ...targetOf(row), tier: 'core', locality: item.locality,
        category: item.category, topic: item.topic, title: item.title, summary: item.summary, content: item.content,
        tags: JSON.parse(item.tags_json), confidence: item.confidence })
      db.prepare("UPDATE import_proposals SET status='applied',memory_id=?,version=version+1,updated_at=? WHERE id=?").run(memory.id, now(), id)
      return memory.id
    })
    if (snapshot().hash !== snap.hash) conflict('Configuration changed')
    const remaining = db.prepare("SELECT 1 FROM import_proposals WHERE run_id=? AND status='pending'").get(row.run_id)
    db.prepare('UPDATE import_sessions SET status=?,version=version+1 WHERE id=?').run(remaining ? 'review' : 'done', row.id)
    if (!remaining) db.prepare("UPDATE automation_runs SET status='succeeded',version=version+1 WHERE id=?").run(row.run_id)
    return ids
  })
  return { committed: true, memoryIds, ...syncAfterReview(db), session: detail(db, sessionId) }
}
