import { allowed, linkedCore, linkedCoreRow, type ScopeContext } from './access.js'
import { directLinkedProjects, effectiveTemplateIds, groupMembers, snapshot, type Project } from './config.js'
import { identities, transaction, type DB } from './db.js'
import { loadMachine } from './machine.js'
import { detectMachineLocal, visibleMemory, visibleMemoryRow, visibleSessionRow } from './locality.js'
import { redact } from './security/redact.js'
import { hash, now, uuid, fault } from './util.js'
import { categoryIds, coreCategory, normalizeTopic, diagnoseTopic, type Category } from './taxonomy.js'
import { projectedMemoryPaths } from './projection/render.js'
import { buildFtsQuery, buildBroadenedFtsQuery, buildTaskQueries, coreCategorySearchText, titleTokens, tokenizeForFtsIndex } from './search-text.js'
import { assertImportReady } from './bundle/recovery.js'
export { buildFtsQuery, tokenizeForFtsIndex } from './search-text.js'

type Scope = 'project' | 'group' | 'global' | 'template'
type SearchScope = Scope | 'linked'
type Tier = 'core' | 'episodic'
type Args = Record<string, any>

type MemoryFields = {
  title: string
  content: string
  summary: string
  category: string
  topic: string | null
  tags: string
}
export type MemoryRow = MemoryFields & {
  id: string
  scope_type: Scope
  scope_id: string
  tier: Tier
  memory_kind: string
  source: string
  source_session_id: string | null
  extractor_version: string | null
  evidence_json: string
  confidence: number
  status: 'active' | 'candidate' | 'archived' | 'superseded' | 'rejected'
  supersedes_id: string | null
  superseded_by: string | null
  approved_by: string | null
  approved_at: string | null
  fingerprint: string
  created_at: string
  updated_at: string
  locality: 'portable' | 'machine'
  machine_id: string | null
  version: number
}

type NewMemory = MemoryFields & {
  scope_type: Scope
  scope_id: string
  tier: Tier
  status: 'active' | 'candidate'
  source: 'manual' | 'mcp' | 'heuristic'
  memory_kind?: string
  source_session_id?: string
  extractor_version?: string
  evidence_json?: string
  supersedes_id?: string
  approved_by?: 'human' | 'user_explicit' | 'agent_auto'
  confidence?: number
  locality?: 'portable' | 'machine'
  machine_id?: string | null
  version?: number
}

function denied(): never {
  throw new Error('denied: object or scope is unavailable in this context')
}

function scopeWritable(ctx: ScopeContext, type: Scope, id: string): boolean {
  return type === 'global' ? id === 'global' : allowed(ctx, type, id)
}

function humanScopeWritable(ctx: ScopeContext, type: Scope, id: string): boolean {
  if (type === 'global') return id === 'global'
  if (type === 'group') return ctx.snap.config.groups.some((group) => group.id === id)
  if (type === 'project') return ctx.snap.config.projects.some((project) => project.id === id)
  if (type === 'template') return ctx.snap.config.templates.some((template) => template.id === id)
  return false
}

function scopeAccessible(ctx: ScopeContext, type: Scope, id: string, human: boolean): boolean {
  return human ? humanScopeWritable(ctx, type, id) : allowed(ctx, type, id)
}

function selectWriteScope(ctx: ScopeContext, type: Scope, given: string | undefined, human: boolean): string {
  if (type !== 'global' && type !== 'group' && type !== 'project' && type !== 'template') denied()
  if (!human) {
    if (!ctx.project || type === 'template') denied()
    const defaults = {
      project: ctx.project.id,
      group: ctx.project.groups.length === 1 ? ctx.project.groups[0] : undefined,
      global: 'global',
    }
    const id = given ?? defaults[type]
    if (!id || !scopeWritable(ctx, type, id)) denied()
    return id
  }
  const defaultId = type === 'project'
    ? ctx.project?.id
    : type === 'group'
      ? (ctx.project && ctx.project.groups.length === 1 ? ctx.project.groups[0] : undefined)
      : type === 'global' ? 'global' : undefined
  const id = given ?? defaultId
  if (!id || !humanScopeWritable(ctx, type, id))
    throw new Error('Target scope is unavailable')
  return id
}

function resolveTargetScope(ctx: ScopeContext, old: MemoryRow, args: Args): { scopeType: Scope; scopeId: string } {
  if (args.scope_type === undefined && args.scope_id === undefined)
    return { scopeType: old.scope_type, scopeId: old.scope_id }
  const scopeType = args.scope_type ?? old.scope_type
  let scopeId = args.scope_id
  if (scopeId === undefined) {
    if (scopeType === 'global') scopeId = 'global'
    else if (scopeType === old.scope_type) scopeId = old.scope_id
    else if (scopeType === 'project') scopeId = ctx.project?.id
  }
  if (typeof scopeId !== 'string' || !humanScopeWritable(ctx, scopeType, scopeId))
    throw new Error('Target scope is unavailable')
  return { scopeType, scopeId }
}

function writeTopic(raw: unknown): string | null {
  const topic = normalizeTopic(raw)
  return topic ? normalizeTopic(redact(topic)) : null
}

function memoryFields(args: Args, tier: Tier, previous?: MemoryFields): MemoryFields {
  const title = args.title === undefined ? previous?.title : redact(args.title)
  const content =
    args.content === undefined ? previous?.content : redact(args.content)
  const category = tier === 'core'
    ? coreCategory(args.category === undefined ? previous?.category ?? 'conventions' : args.category)
    : args.category === undefined ? (previous?.category ?? 'general') : redact(args.category)
  const topic = args.topic === undefined ? (previous?.topic ?? null) : writeTopic(args.topic)
  if (!title?.trim() || !content?.trim() || !category?.trim()) {
    throw new Error('Memory title, content and category are required')
  }
  if (tier === 'episodic' && topic) throw Error('Topics apply to core memories')
  return {
    title,
    content,
    category,
    topic,
    summary:
      args.summary === undefined
        ? (previous?.summary ?? '')
        : redact(args.summary),
    tags:
      args.tags === undefined
        ? (previous?.tags ?? '[]')
        : JSON.stringify(args.tags.map(redact)),
  }
}

export function fingerprint(content: string): string {
  return hash(
    content.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase(),
  )
}

export function searchText(fields: MemoryFields, tier: Tier): string {
  const terms = tokenizeForFtsIndex([
    fields.title, fields.summary, fields.content, fields.category, fields.topic, fields.tags,
  ].join('\n'))
  return tier === 'core' ? `${terms} ${coreCategorySearchText(fields.category)}` : terms
}

const memoryColumns = `id, scope_type, scope_id, tier, category, topic, memory_kind, title, summary, content, tags,
  source, source_session_id, extractor_version, evidence_json, confidence, status, superseded_by, supersedes_id,
  approved_by, approved_at, fingerprint, created_at, updated_at, locality, machine_id, version`
const qualifiedMemoryColumns = memoryColumns.replace(/\w+/g, 'm.$&')

function machineId(): string { return loadMachine().machine_id }
function getMemory(db: DB, id: string): MemoryRow | undefined {
  return db
    .prepare(`SELECT ${memoryColumns} FROM memories WHERE id = ?`)
    .get(id) as MemoryRow | undefined
}

function visibleGet(db: DB, id: string, machine = machineId()): MemoryRow | undefined {
  const row = getMemory(db, id)
  return row && visibleMemoryRow(row, machine) ? row : undefined
}

function findSimilarMemories(db: DB, row: MemoryRow) {
  const queryTerms = titleTokens(row.title)
  if (!queryTerms.length) return []
  const match = queryTerms.slice(0, 12).map((token) => `"${token}"`).join(' OR ')
  const visible = visibleMemory(machineId())
  try {
    const candidates = db.prepare(`SELECT m.id, m.title, m.tier, m.category, m.topic FROM memories m
      JOIN memories_fts ON memories_fts.rowid = m.rowid_id
      WHERE m.status = 'active' AND m.scope_type = ? AND m.scope_id = ? AND m.tier = ? AND m.id <> ?
        AND ${visible.sql} AND memories_fts MATCH ?
      ORDER BY bm25(memories_fts), m.updated_at DESC, m.id DESC LIMIT 10`)
      .all(row.scope_type, row.scope_id, row.tier, row.id, ...visible.params, match) as {
        id: string; title: string; tier: 'core' | 'episodic'; category: string; topic: string | null
      }[]
    const querySet = new Set(queryTerms)
    return candidates.filter((candidate) => {
      const other = titleTokens(candidate.title)
      if (!other.length) return false
      const shared = other.filter((t) => querySet.has(t)).length
      const minLen = Math.min(querySet.size, other.length)
      return shared >= 2 || (minLen <= 2 && shared >= 1 && shared / minLen >= 0.5)
    }).slice(0, 3)
  } catch {
    return []
  }
}

function writeResult(db: DB, ctx: ScopeContext, row: MemoryRow, checkSimilar = false) {
  const result = memoryResult(db, ctx, row)
  const warning = row.tier === 'core' ? diagnoseTopic(row.topic) : null
  const similar = checkSimilar ? findSimilarMemories(db, row) : []
  return {
    ...result,
    ...(warning ? { topic_warning: warning } : {}),
    ...(similar.length ? { similar_memories: similar } : {}),
  }
}

function memoryResult(
  db: DB, ctx: ScopeContext,
  {
    content,
    fingerprint: _fingerprint,
    tags,
    evidence_json,
    ...fields
  }: MemoryRow,
  compact = false,
) {
  const machine = machineId()
  const sourceVisible = !fields.source_session_id || Boolean(db.prepare('SELECT machine_id FROM sessions WHERE id=?').get(fields.source_session_id) && (db.prepare('SELECT machine_id FROM sessions WHERE id=?').get(fields.source_session_id) as {machine_id:string}).machine_id === machine)
  const safeEvidence = sourceVisible && visibleMemoryRow(fields, machine) ? evidence_json : '[]'
  const visibleSupersedes = fields.supersedes_id ? visibleGet(db, fields.supersedes_id, machine)?.id ?? null : null
  const visibleSupersededBy = fields.superseded_by ? visibleGet(db, fields.superseded_by, machine)?.id ?? null : null
  const result = {
    ...fields,
    supersedes_id: visibleSupersedes, superseded_by: visibleSupersededBy,
  }
  return compact
    ? {
        ...result,
        summary: (fields.summary || content).slice(0, 240),
        tags: JSON.parse(tags),
      }
    : {
        ...result,
        content,
        tags: JSON.parse(tags),
        evidence: JSON.parse(safeEvidence),
      }
}

function linkedMemoryResult(row: MemoryRow, source: Project, compact: boolean) {
  const category = coreCategory(row.category)
  return {
    id: row.id, scope_type: 'project' as const, scope_id: row.scope_id,
    tier: 'core' as const, status: 'active' as const, memory_kind: row.memory_kind,
    title: row.title, category, topic: row.topic, tags: JSON.parse(row.tags),
    summary: compact ? (row.summary || row.content).slice(0, 240) : row.summary,
    ...(compact ? {} : { content: row.content }),
    locality: row.locality, created_at: row.created_at, updated_at: row.updated_at,
    access_via: 'linked' as const, linked_from_project_id: source.id,
    linked_from_project_name: source.name, read_only: true as const,
  }
}

export function projectCoreStats(db: DB | undefined, projectIds: string[], machine: string) {
  const stats = new Map(projectIds.map((id) => [id, { core_count: 0, portable_count: 0, machine_count: 0, topic_count: 0 }]))
  if (!db || !projectIds.length) return stats
  const visible = visibleMemory(machine)
  const rows = db.prepare(`SELECT m.scope_id, count(*) AS core_count,
      count(*) FILTER (WHERE m.locality='portable') AS portable_count,
      count(*) FILTER (WHERE m.locality='machine') AS machine_count, count(DISTINCT m.topic) AS topic_count
    FROM memories m WHERE ${linkedCore} AND ${visible.sql}
      AND m.scope_id IN (SELECT value FROM json_each(?)) GROUP BY m.scope_id`)
    .all(...visible.params, JSON.stringify(projectIds)) as { scope_id: string; core_count: number; portable_count: number; machine_count: number; topic_count: number }[]
  for (const { scope_id, ...counts } of rows) stats.set(scope_id, counts)
  return stats
}

function writeWithConfig<T>(db: DB, ctx: ScopeContext, write: () => T): T {
  fault('memory-before-write')
  return transaction(db, () => {
    assertImportReady(db)
    if (snapshot().hash !== ctx.snap.hash)
      throw new Error(
        'config conflict while waiting for the memory write. Retry the request.',
      )
    identities(db, ctx.snap)
    const result = write()
    if (snapshot().hash !== ctx.snap.hash)
      throw new Error('config conflict during write')
    return result
  })
}

export function changedCore(db: DB): void {
  db.exec(
    "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'memory_revision'",
  )
}

function parseConfidence(raw: unknown): number | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1)
    throw new Error('Confidence must be a number between 0 and 1')
  return raw
}

function overwriteFields(db: DB, id: string, fields: MemoryFields, confidence?: number): MemoryRow {
  db.prepare(
    `UPDATE memories SET title = ?, summary = ?, content = ?, category = ?, topic = ?, tags = ?, confidence = COALESCE(?, confidence), content_hash = ?,
    fingerprint = ?, search_text = ?, updated_at = ?, version = version + 1 WHERE id = ?`,
  ).run(
    fields.title,
    fields.summary,
    fields.content,
    fields.category,
    fields.topic,
    fields.tags,
    confidence ?? null,
    hash(fields.content),
    fingerprint(fields.content),
    searchText(fields, 'episodic'),
    now(), id,
  )
  return getMemory(db, id)!
}

function rejected(
  db: DB,
  scope: Scope,
  scopeId: string,
  print: string,
  locality: 'portable'|'machine',
): boolean {
  const machine = locality === 'machine' ? machineId() : ''
  return db.prepare('SELECT 1 FROM rejected_fingerprints WHERE scope_type=? AND scope_id=? AND locality=? AND machine_key=? AND fingerprint=?').get(scope, scopeId, locality, machine, print) !== undefined
}

function insertMemory(db: DB, row: NewMemory): MemoryRow {
  const id = uuid()
  const ts = now()
  const print = fingerprint(row.content)
  const rowLocality = row.locality ?? 'portable'
  if (row.status === 'candidate') {
    if (rejected(db, row.scope_type, row.scope_id, print, rowLocality))
      throw new Error('Memory proposal has already been rejected')
    const pending = db
      .prepare(
        `SELECT ${memoryColumns} FROM memories
      WHERE scope_type = ? AND scope_id = ? AND locality = ? AND COALESCE(machine_id,'') = ? AND fingerprint = ? AND status = 'candidate'`,
      )
      .get(row.scope_type, row.scope_id, rowLocality, rowLocality === 'machine' ? machineId() : '', print) as MemoryRow | undefined
    if (pending) {
      if (
        pending.supersedes_id === (row.supersedes_id ?? null) &&
        pending.title === row.title &&
        pending.content === row.content &&
        pending.summary === row.summary &&
        pending.category === row.category &&
        pending.topic === row.topic &&
        pending.tags === row.tags
      )
        return pending
      throw new Error(
        'A candidate for this content already exists in the scope',
      )
    }
  }
  db.prepare(
    `INSERT INTO memories
    (id, scope_type, scope_id, tier, category, topic, memory_kind, title, summary, content, tags, source, source_session_id,
      extractor_version, evidence_json, confidence, status, supersedes_id, approved_by, approved_at, content_hash, fingerprint,
      search_text, created_at, updated_at, locality, machine_id, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    row.scope_type,
    row.scope_id,
    row.tier,
    row.category,
    row.topic,
    row.memory_kind ?? 'note',
    row.title,
    row.summary,
    row.content,
    row.tags,
    row.source,
    row.source_session_id ?? null,
    row.extractor_version ?? null,
    row.evidence_json ?? '[]',
    row.confidence ?? 1.0,
    row.status,
    row.supersedes_id ?? null,
    row.approved_by ?? null,
    row.approved_by ? ts : null,
    hash(row.content),
    print,
    searchText(row, row.tier),
    ts,
    ts,
    rowLocality,
    rowLocality === 'machine' ? machineId() : null,
    row.version ?? 1,
  )
  if (row.tier === 'core' && row.status === 'active') changedCore(db)
  return getMemory(db, id)!
}

export function seedTemplateMemories(db: DB, seeds: { id: string; category: Category; memories: readonly { title: string; content: string }[] }[]) {
  if (!seeds.length) return
  transaction(db, () => {
    assertImportReady(db)
    for (const { id, category, memories } of seeds) {
      for (const memory of memories) {
        insertMemory(db, {
          ...memoryFields({ ...memory, category }, 'core'),
          scope_type: 'template', scope_id: id, tier: 'core', status: 'active',
          source: 'manual', memory_kind: 'rule', approved_by: 'human',
        })
      }
    }
  })
}

function topicIsNew(db: DB, scopeType: Scope, scopeId: string, topic: string | null): boolean {
  if (!topic) return false
  return !db.prepare(`SELECT 1 FROM memories
    WHERE scope_type=? AND scope_id=? AND tier='core' AND status='active' AND topic=?
      AND (locality='portable' OR (locality='machine' AND machine_id=?)) LIMIT 1`)
    .get(scopeType, scopeId, topic, machineId())
}

function coreApproval(db: DB, ctx: ScopeContext, args: Args, human: boolean, fields: MemoryFields,
  scopeType: Scope, scopeId: string, previous?: MemoryRow) {
  if (human) return { status: 'active', approved_by: 'human' } as const
  const policy = ctx.snap.config.scopes.core_approval
  const confidence = args.confidence
  const review = args.needs_review === true || args.user_confirmed === false || (confidence !== undefined && confidence < 0.7)
  if (review || policy === 'none') return { status: 'candidate' } as const
  if (policy !== 'agent') {
    const preference = fields.category === 'preferences' && (!previous || previous.category === 'preferences')
    if (args.user_confirmed !== true || (policy === 'preferences' && !preference) ||
        topicIsNew(db, scopeType, scopeId, fields.topic)) return { status: 'candidate' } as const
  }
  return { status: 'active', approved_by: args.user_confirmed === true ? 'user_explicit' : 'agent_auto' } as const
}

export function saveCoreInTx(db: DB, ctx: ScopeContext, args: Args, human = true) {
  if (args.tier !== 'core' || args.status !== undefined) denied()
  assertImportReady(db)
  return saveInTx(db, ctx, args, human)
}
export function updateMemoryInTx(db: DB, ctx: ScopeContext, args: Args, human = true) {
  assertImportReady(db)
  return updateInTx(db, ctx, args, human)
}
export function archiveMemoryInTx(db: DB, ctx: ScopeContext, id: string, expectedVersion?: number) {
  return updateMemoryInTx(db, ctx, { id, status: 'archived', expectedVersion }, true)
}
function saveInTx(db: DB, ctx: ScopeContext, args: Args, human: boolean) {
  if (!db.isTransaction) throw new Error('Memory writes must run inside a transaction')
  const scopeId = selectWriteScope(ctx, args.scope_type, args.scope_id, human)
  const tier = args.tier ?? (args.scope_type === 'template' ? 'core' : undefined)
  if (tier !== 'core' && tier !== 'episodic')
    throw new Error('Invalid memory tier')
  if (args.status !== undefined) denied()
  const locality = args.locality ?? 'portable'
  if (locality !== 'portable' && locality !== 'machine') throw Error('Invalid memory locality')
  if (args.machine_id !== undefined) denied()
  if (tier === 'episodic' && args.scope_type !== 'project') denied()
  const confidence = parseConfidence(args.confidence)
  const fields = memoryFields(args, tier)
  const approval = tier === 'core'
      ? coreApproval(db, ctx, args, human, fields, args.scope_type, scopeId)
      : { status: 'active' as const }
    return writeResult(db, ctx,
      insertMemory(db, {
        ...fields,
        scope_type: args.scope_type,
        scope_id: scopeId,
        tier,
        confidence,
        ...approval,
        source: human ? 'manual' : 'mcp',
        locality,
      }),
      true,
    )
}
function save(db: DB, ctx: ScopeContext, args: Args, human: boolean) {
  return writeWithConfig(db, ctx, () => saveInTx(db, ctx, args, human))
}

function replaceCore(db: DB, old: MemoryRow, nextId: string, ts: string): void {
  const result = db
    .prepare(
      "UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ?, version = version + 1 WHERE id = ? AND status = 'active'",
    )
    .run(nextId, ts, old.id)
  if (!result.changes) throw new Error('The core memory has already changed')
}

function update(db: DB, ctx: ScopeContext, args: Args, human: boolean) {
  return writeWithConfig(db, ctx, () => updateInTx(db, ctx, args, human))
}
function updateInTx(db: DB, ctx: ScopeContext, args: Args, human: boolean) {
  if (!db.isTransaction) throw new Error('Memory writes must run inside a transaction')
  if (args.status !== undefined && (!human || args.status !== 'archived')) denied()
  if (args.machine_id !== undefined) denied()
  if (!human && (args.scope_type !== undefined || args.scope_id !== undefined)) denied()
  const old = visibleGet(db, args.id)
    if (!old || (!human && old.scope_type === 'template') || !scopeAccessible(ctx, old.scope_type, old.scope_id, human)) denied()
    if (old.status !== 'active') throw new Error('Only active memories can be updated')
    if (args.expectedVersion !== undefined && old.version !== args.expectedVersion) throw Object.assign(Error('memory conflict: version changed'), { code: 'CONFLICT' })
    if (old.tier === 'episodic' && old.scope_type !== 'project') denied()
    const targetScope = human
      ? resolveTargetScope(ctx, old, args)
      : { scopeType: old.scope_type, scopeId: old.scope_id }
    const movingScope = targetScope.scopeType !== old.scope_type || targetScope.scopeId !== old.scope_id
    const targetLocality = args.locality ?? old.locality
    if (targetLocality !== 'portable' && targetLocality !== 'machine') throw Error('Invalid memory locality')
    if (targetLocality !== old.locality && !human) denied()
    if (old.memory_kind === 'session_summary' && targetLocality !== old.locality)
      throw Error('Cannot change the locality of a session summary')
    const ts = now()
    if (movingScope) {
      if (args.status === 'archived') throw new Error('Archive and scope moves must be made separately')
      const tier: Tier = targetScope.scopeType === 'project' ? old.tier : 'core'
      if (old.tier === 'episodic' && tier === 'core') {
        if (old.memory_kind === 'session_summary') throw Error('Cannot promote a session summary to core')
        coreCategory(args.category)
      }
      const fields = memoryFields(args, tier, old)
      const leavingProject = old.scope_type === 'project' && (targetScope.scopeType !== 'project' || targetScope.scopeId !== old.scope_id)
      const stripEvidence = targetLocality === 'portable' || leavingProject
      const moved = insertMemory(db, {
        ...fields,
        scope_type: targetScope.scopeType,
        scope_id: targetScope.scopeId,
        tier,
        memory_kind: old.memory_kind,
        source: 'manual',
        status: 'active',
        locality: targetLocality,
        machine_id: targetLocality === 'machine' ? machineId() : null,
        approved_by: 'human',
        supersedes_id: undefined,
        source_session_id: stripEvidence ? undefined : old.source_session_id ?? undefined,
        evidence_json: stripEvidence ? '[]' : old.evidence_json,
      })
      const archived = db.prepare("UPDATE memories SET status='archived',updated_at=?,version=version+1 WHERE id=? AND status='active'").run(ts, old.id)
      if (!archived.changes) throw new Error('Memory changed during move')
      if (old.tier === 'core') changedCore(db)
      return writeResult(db, ctx, moved)
    }
    if (targetLocality !== old.locality) {
      const fields = memoryFields(args, old.tier, old)
      const copy = insertMemory(db, {
        ...fields, scope_type: old.scope_type, scope_id: old.scope_id, tier: old.tier,
        memory_kind: old.memory_kind, source: 'manual', status: 'active',
        locality: targetLocality, machine_id: targetLocality === 'machine' ? machineId() : null,
        approved_by: 'human', supersedes_id: undefined,
        source_session_id: targetLocality === 'machine' ? old.source_session_id ?? undefined : undefined,
        evidence_json: targetLocality === 'machine' ? old.evidence_json : '[]',
      })
      if (args.archiveOriginal) {
        db.prepare("UPDATE memories SET status='archived',updated_at=?,version=version+1 WHERE id=?").run(ts, old.id)
        if (old.tier === 'core') changedCore(db)
      }
      return writeResult(db, ctx, copy)
    }
    if (args.status === 'archived') {
      if (['title','summary','content','category','topic','tags'].some((key) => args[key] !== undefined)) throw new Error('Archive and content edits must be made separately')
      db.prepare("UPDATE memories SET status='archived',updated_at=?,version=version+1 WHERE id=?").run(now(), old.id)
      if (old.tier === 'core') changedCore(db)
      return memoryResult(db, ctx, getMemory(db, old.id)!)
    }
    const confidence = parseConfidence(args.confidence)
    const fields = memoryFields(args, old.tier, old)
    const confidenceChanged = confidence !== undefined && confidence !== old.confidence
    if (!confidenceChanged && Object.entries(fields).every(([key, value]) => old[key as keyof MemoryFields] === value))
      return writeResult(db, ctx, old)
    if (old.tier === 'episodic') return memoryResult(db, ctx, overwriteFields(db, old.id, fields, confidence))
    const approval = coreApproval(db, ctx, args, human, fields, old.scope_type, old.scope_id, old)
    const revision = insertMemory(db, {
      ...fields, scope_type: old.scope_type, scope_id: old.scope_id, tier: 'core',
      memory_kind: old.memory_kind, source: human ? 'manual' : 'mcp', ...approval,
      confidence: confidence ?? old.confidence,
      locality: old.locality, machine_id: old.machine_id, version: old.version + 1, supersedes_id: old.id,
    })
    if (approval.status === 'active') replaceCore(db, old, revision.id, revision.updated_at)
    return writeResult(db, ctx, revision)
}

function readScope(ctx: ScopeContext, scopes?: SearchScope[], human = false, linkedIds: string[] = []) {
  const conditions: string[] = []
  const params: string[] = []
  if (!scopes || scopes.includes('project')) {
    if (ctx.project) {
      conditions.push("(m.scope_type = 'project' AND m.scope_id = ?)")
      params.push(ctx.project.id)
    } else if (human && ctx.snap.config.projects.length) {
      conditions.push("(m.scope_type = 'project' AND m.scope_id IN (SELECT value FROM json_each(?)))")
      params.push(JSON.stringify(ctx.snap.config.projects.map((project) => project.id)))
    }
  }
  if (!scopes || scopes.includes('group')) {
    const groups = ctx.project
      ? ctx.project.groups.filter((id) => allowed(ctx, 'group', id))
      : human
        ? ctx.snap.config.groups.map((group) => group.id)
        : []
    if (groups.length) {
      conditions.push(
        "(m.scope_type = 'group' AND m.scope_id IN (SELECT value FROM json_each(?)))",
      )
      params.push(JSON.stringify(groups))
    }
  }
  if (
    (!scopes || scopes.includes('global')) &&
    (human || allowed(ctx, 'global', 'global'))
  ) {
    conditions.push("(m.scope_type = 'global' AND m.scope_id = 'global')")
  }
  if (!scopes || scopes.includes('template')) {
    const templates = ctx.project
      ? [...effectiveTemplateIds(ctx.snap, ctx.project)]
      : human ? ctx.snap.config.templates.map((template) => template.id) : []
    if (templates.length) {
      conditions.push("(m.scope_type = 'template' AND m.scope_id IN (SELECT value FROM json_each(?)))")
      params.push(JSON.stringify(templates))
    }
  }
  if (linkedIds.length && (!scopes || scopes.includes('linked'))) {
    conditions.push(`(${linkedCore} AND m.scope_id IN (SELECT value FROM json_each(?)))`)
    params.push(JSON.stringify(linkedIds))
  }
  const visible = visibleMemory(machineId())
  return {
    sql: `(${visible.sql}) AND (${conditions.length ? conditions.join(' OR ') : '0'})`,
    params: [...visible.params, ...params],
  }
}

function review(db: DB, ctx: ScopeContext, args: Args, human: boolean) {
  const action = args.action ?? 'list'
  const group = action === 'list' && human && args.scope_type === 'group'
    ? ctx.snap.config.groups.find((group) => group.id === args.scope_id)
    : undefined
  if (action === 'list') {
    const visible = visibleMemory(machineId())
    const scope = group ? { sql: `m.scope_type='group' AND m.scope_id=? AND ${visible.sql}`, params: [group.id, ...visible.params] } : readScope(ctx, undefined, human)
    const rows = db.prepare(`SELECT ${qualifiedMemoryColumns} FROM memories m WHERE m.status='candidate' AND ${scope.sql} ORDER BY m.created_at DESC,m.id DESC LIMIT ?`).all(...scope.params, args.limit ?? 10) as MemoryRow[]
    return rows.map((row) => memoryResult(db, ctx, row))
  }
  if (!human || (action !== 'approve' && action !== 'reject')) denied()
  return writeWithConfig(db, ctx, () => {
    const row = visibleGet(db, args.id)
    if (!row || !humanScopeWritable(ctx, row.scope_type, row.scope_id)) denied()
    if (row.status !== 'candidate' || row.tier !== 'core') throw Object.assign(Error('Only pending core candidates can be reviewed'), { code: 'CONFLICT' })
    if (args.expectedVersion !== undefined && row.version !== args.expectedVersion) throw Object.assign(Error('candidate conflict: version changed'), { code: 'CONFLICT' })
    const ts = now()
    if (action === 'reject') {
      if ((args.scope_type !== undefined || args.scope_id !== undefined) &&
          (args.scope_type !== row.scope_type || args.scope_id !== row.scope_id)) denied()
      const locality = row.locality
      const machineKey = locality === 'machine' ? row.machine_id ?? '' : ''
      db.prepare(`INSERT INTO rejected_fingerprints (scope_type,scope_id,locality,machine_key,fingerprint,rejected_at) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(row.scope_type,row.scope_id,locality,machineKey,row.fingerprint,ts)
      db.prepare("UPDATE memories SET status='rejected',updated_at=?,version=version+1 WHERE id=?").run(ts,row.id)
    } else {
      const isNew = !row.supersedes_id
      let targetType = row.scope_type
      let targetId = row.scope_id
      if (args.scope_type !== undefined || args.scope_id !== undefined) {
        const resolved = resolveTargetScope(ctx, row, args)
        if (!isNew && (resolved.scopeType !== row.scope_type || resolved.scopeId !== row.scope_id))
          throw Error('Cannot change scope for a revision proposal')
        if (isNew) { targetType = resolved.scopeType; targetId = resolved.scopeId }
      }
      let locality = row.locality
      if (args.locality !== undefined) {
        if (row.supersedes_id) throw Error('Cannot override locality for a revision proposal')
        if (args.locality !== 'portable' && args.locality !== 'machine') throw Error('Invalid memory locality')
        locality = args.locality
      }
      const category = args.category === undefined ? row.category : coreCategory(args.category)
      const topic = args.topic === undefined ? row.topic : writeTopic(args.topic)
      const newMachine = locality === 'machine' ? machineId() : null
      const old = row.supersedes_id ? visibleGet(db, row.supersedes_id) : undefined
      if (!isNew && (!old || old.status !== 'active' || old.scope_type !== targetType || old.scope_id !== targetId || old.tier !== 'core' || old.locality !== locality))
        throw Object.assign(Error('The core memory has already changed'), { code: 'CONFLICT' })
      const duplicate = db.prepare(`SELECT id FROM memories WHERE scope_type=? AND scope_id=? AND locality=? AND COALESCE(machine_id,'')=? AND fingerprint=? AND status IN ('active','candidate') AND id<>? AND id IS NOT ?`)
        .get(targetType,targetId,locality,newMachine ?? '',row.fingerprint,row.id,old?.id ?? null)
      if (duplicate) throw Object.assign(Error('An active or pending memory already exists for this locality'), { code: 'CONFLICT' })
      if (old) replaceCore(db,old,row.id,ts)
      const leavingProject = row.scope_type === 'project' && (targetType !== 'project' || targetId !== row.scope_id)
      const stripEvidence = locality === 'portable' || leavingProject
      const nextSession = stripEvidence ? null : row.source_session_id
      const nextEvidence = stripEvidence ? '[]' : row.evidence_json
      db.prepare(`UPDATE memories SET status='active',scope_type=?,scope_id=?,locality=?,machine_id=?,category=?,topic=?,search_text=?,source_session_id=?,evidence_json=?,approved_by='human',approved_at=?,updated_at=?,version=version+1 WHERE id=?`)
        .run(targetType,targetId,locality,newMachine,category,topic,searchText({ ...row, category, topic }, 'core'),nextSession,nextEvidence,ts,ts,row.id)
      changedCore(db)
    }
    return writeResult(db, ctx, getMemory(db,row.id)!)
  })
}

const taskCategories = [
  ['preferences', 'conventions', 'contracts'],
  ['operations', 'pitfalls'],
  ['overview', 'architecture'],
]

function searchTask(db: DB, ctx: ScopeContext, args: Args, human: boolean, query: ReturnType<typeof buildTaskQueries>, categories?: string[], portableOnly = false) {
  const limit = args.limit ?? 10
  const window = query.phrases ? Math.min(100, Math.max(20, limit * 3)) : limit
  const lookup = (match: string) => search(db, ctx, { ...args, limit: window }, human, match, categories, portableOnly)
  const keywords = lookup(query.keywords)
  if (!query.phrases || !keywords.length) return keywords

  // Rank within the same authorized layer. A phrase can promote a keyword hit but cannot add a new source.
  const phraseRanks = new Map(lookup(query.phrases).map((row, index) => [row.id, index + 1]))
  return keywords.map((row, index) => {
    const phraseRank = phraseRanks.get(row.id)
    const score = 1 / (11 + index) + (phraseRank ? 0.3 / (10 + phraseRank) : 0)
    return { row, score }
  }).sort((a, b) => b.score - a.score).slice(0, limit).map(({ row }) => row)
}

export function recallProjectTask(db: DB, ctx: ScopeContext, prompt: string) {
  const match = buildTaskQueries(redact(prompt))
  if (!match.keywords || !ctx.project) return []
  const args = { layers: ['core'], scopes: ['project'], limit: 2, compact: false }
  const groups = taskCategories.slice(0, 2).map((categories) =>
    searchTask(db, ctx, args, false, match, categories, true))
  const entries: Pick<MemoryRow, 'category' | 'title' | 'content'>[] = []
  for (const group of groups) {
    for (const row of group) {
      if ('tier' in row && 'content' in row && typeof row.content === 'string') {
        entries.push({ category: row.category, title: row.title, content: row.content })
      }
    }
  }
  return entries
}

function searchWithDetails(db: DB, ctx: ScopeContext, args: Args, human: boolean) {
  const query = (args.query ?? '').trim()
  if (args.match === 'task') {
    const task = buildTaskQueries(redact(query))
    const ftsQuery = [task.keywords, task.phrases].filter(Boolean).join(' OR ')
    if (!task.keywords) return { results: [], ftsQuery }
    const layers = args.layers ?? ['core', 'episodic']
    const limit = args.limit ?? 10
    const groups = args.category !== undefined ? [undefined] : taskCategories
    const queues = layers.includes('core') ? groups.map((categories) =>
      searchTask(db, ctx, { ...args, layers: ['core'] }, human, task, categories)) : []
    for (const layer of ['episodic', 'transcript']) {
      if (layers.includes(layer)) queues.push(searchTask(db, ctx, { ...args, layers: [layer] }, human, task))
    }
    const results = []
    for (let i = 0; i < limit && results.length < limit; i++) {
      for (const queue of queues) {
        if (queue[i]) results.push(queue[i])
        if (results.length === limit) break
      }
    }
    return { results: withDocumentPaths(db, ctx, human, results), ftsQuery }
  }
  let ftsQuery = buildFtsQuery(query)
  let results = search(db, ctx, args, human, ftsQuery)
  if (!results.length && args.match !== 'strict' && ftsQuery.includes(' AND ')) {
    const broader = buildBroadenedFtsQuery(query)
    if (broader) {
      ftsQuery = broader
      results = search(db, ctx, args, human, ftsQuery)
    }
  }
  return { results: withDocumentPaths(db, ctx, human, results), ftsQuery }
}

function search(db: DB, ctx: ScopeContext, args: Args, human: boolean, match: string, categories?: string[], portableOnly = false) {
  const category = args.category === undefined ? undefined : coreCategory(args.category)
  const topic = args.topic === undefined ? undefined : normalizeTopic(args.topic)
  const hasTaxonomyFilter = category !== undefined || topic !== undefined
  if (args.query?.trim() && !match) return []
  const layers = args.layers ?? ['core', 'episodic']
  const limit = args.limit ?? 10
  const compact = args.compact ?? true
  const scopes: SearchScope[] | undefined = args.scopes
  const linked = new Map((ctx.project ? directLinkedProjects(ctx.snap, ctx.project) : [])
    .filter(({ id }) => !args.linked_from_project_id || id === args.linked_from_project_id)
    .map((project) => [project.id, project]))
  const scope = readScope(ctx, scopes, human, [...linked.keys()])
  const tiers = layers.filter(
    (layer: string) => layer === 'core' || layer === 'episodic',
  )
  const matches = []
  if (tiers.length) {
    const params: (string | null)[] = [...scope.params, JSON.stringify(tiers)]
    if (category) params.push(category)
    if (categories) params.push(JSON.stringify(categories))
    if (topic !== undefined) params.push(topic)
    if (match) params.push(match)
    const rows = db
      .prepare(
        `SELECT ${qualifiedMemoryColumns}, ${match ? 'bm25(memories_fts)' : '0'} AS rank FROM memories m
      ${match ? 'JOIN memories_fts ON memories_fts.rowid = m.rowid_id' : ''}
      WHERE m.status = 'active' AND ${scope.sql} AND m.tier IN (SELECT value FROM json_each(?))
      ${portableOnly ? "AND m.locality = 'portable'" : ''}
      ${hasTaxonomyFilter ? "AND m.tier='core'" : ''}
      ${category ? `AND m.category = ?` : ''}
      ${categories ? 'AND m.category IN (SELECT value FROM json_each(?))' : ''}
      ${topic !== undefined ? 'AND m.topic IS ?' : ''}
      ${match ? 'AND memories_fts MATCH ?' : ''} ORDER BY rank, m.updated_at DESC, m.id DESC LIMIT ?`,
      )
      .all(...params, limit) as (MemoryRow & { rank: number })[]
    matches.push(
      ...rows.map(({ rank, ...row }) => {
        const source = row.scope_type === 'project' ? linked.get(row.scope_id) : undefined
        return { rank, time: row.updated_at,
          result: source ? linkedMemoryResult(row, source, compact) : memoryResult(db, ctx, row, compact) }
      }),
    )
  }
  if (
    !hasTaxonomyFilter && layers.includes('transcript') &&
    ctx.project &&
    (!scopes || scopes.includes('project'))
  ) {
    const params = [ctx.project.id, machineId()]
    if (match) params.push(match)
    const rows = db
      .prepare(
        `SELECT t.id, t.session_id, t.turn_index, t.role, t.provenance, t.content, t.tool_summary, t.ts,
      ${match ? 'bm25(session_turns_fts)' : '0'} AS rank, s.title FROM session_turns t
      JOIN sessions s ON s.id = t.session_id ${match ? 'JOIN session_turns_fts ON session_turns_fts.rowid = t.rowid_id' : ''}
      WHERE s.project_id = ? AND s.machine_id = ? ${match ? 'AND session_turns_fts MATCH ?' : ''} ORDER BY rank, t.ts DESC, t.id DESC LIMIT ?`,
      )
      .all(...params, limit) as (Record<string, string | number> & {
      rank: number
      content: string
      ts: string
      id: string
    })[]
    matches.push(
      ...rows.map(({ rank, content, ...row }) => ({
        rank,
        time: row.ts,
        result: {
          ...row,
          layer: 'transcript',
          ...(compact ? { summary: content.slice(0, 240) } : { content }),
        },
      })),
    )
  }
  const results = matches
    .sort((a, b) => a.rank - b.rank || b.time.localeCompare(a.time))
    .slice(0, limit)
    .map((match) => match.result)
  return results
}

function withDocumentPaths(db: DB, ctx: ScopeContext, human: boolean, results: ReturnType<typeof search>) {
  const coreResults = results.filter((row): row is ReturnType<typeof memoryResult> | ReturnType<typeof linkedMemoryResult> => 'tier' in row && row.tier === 'core')
  const machine = machineId()
  const paths = ctx.project && coreResults.length
    ? projectedMemoryPaths(db, { snap: ctx.snap, project: ctx.project, mcpOnly: ctx.mcpOnly }, machine)
    : new Map<string, string>()
  if (!ctx.project && human && coreResults.length) {
    const wanted = new Set(coreResults.map((row) => `${row.scope_type}/${row.scope_id}`))
    for (const type of ['project', 'group'] as const) {
      const owners = type === 'project' ? ctx.snap.config.projects : ctx.snap.config.groups
      for (const owner of owners) {
        if (!wanted.has(`${type}/${owner.id}`)) continue
        const context = 'bindings' in owner ? { snap: ctx.snap, project: owner } : { snap: ctx.snap, group: owner }
        for (const [id, path] of projectedMemoryPaths(db, context, machine)) paths.set(id, path)
      }
    }
  }
  return results.map((row) => 'tier' in row ? { ...row, document_path: paths.get(row.id) ?? null } : row)
}

function read(db: DB, ctx: ScopeContext, args: Args, human: boolean) {
  if (args.session_id !== undefined) {
    if (args.ids !== undefined)
      throw new Error('Specify memory IDs or a session ID')
    const session = db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(args.session_id)
    if (!session || !ctx.project || !allowed(ctx, 'project', String(session.project_id)) || !visibleSessionRow(session as {machine_id:string}, machineId())) denied()
    const start = args.turn_start ?? 0
    const end = args.turn_end ?? Number.MAX_SAFE_INTEGER
    if (start > end) throw new Error('turn_start must be at or before turn_end')
    const turns = db
      .prepare(
        `SELECT id, generation, turn_index, external_event_id, role, provenance, content, tool_summary, ts
      FROM session_turns WHERE session_id = ? AND turn_index BETWEEN ? AND ? ORDER BY turn_index, generation`,
      )
      .all(args.session_id, start, end)
    return { session, turns }
  }
  if (!args.ids?.length) throw new Error('Provide memory IDs or a session ID')
  const machine = machineId()
  const project = ctx.project
  const linked = new Map((project ? directLinkedProjects(ctx.snap, project) : []).map((source) => [source.id, source]))
  let paths: Map<string, string> | undefined
  return args.ids.map((id: string) => {
    const row = visibleGet(db, id, machine)
    if (!row) denied()
    if (scopeAccessible(ctx, row.scope_type, row.scope_id, human)) return memoryResult(db, ctx, row, args.compact ?? false)
    const source = linked.get(row.scope_id)
    if (!project || !source || !linkedCoreRow(row)) denied()
    paths ??= projectedMemoryPaths(db, { ...ctx, project }, machine)
    return { ...linkedMemoryResult(row, source, args.compact ?? false), document_path: paths.get(row.id) ?? null }
  })
}

export function memoryPolicies(snap: ScopeContext['snap']) {
  const { allow_global_read, core_approval } = snap.config.scopes
  return { allow_global_read, core_approval }
}

export function call(
  db: DB,
  ctx: ScopeContext,
  name: string,
  args: Args,
  human = false,
): any {
  assertImportReady(db)
  const result = dispatch(db, ctx, name, args, human)
  if (
    name !== 'memory_update' &&
    name !== 'memory_save' &&
    (name !== 'memory_review' || (args.action ?? 'list') === 'list')
  ) {
    fault('memory-before-return')
    assertImportReady(db)
    if (snapshot().hash !== ctx.snap.hash)
      throw new Error('config conflict during read')
  }
  return result
}

function contextTaxonomy(db: DB, ctx: ScopeContext, human: boolean, linked: Project[]) {
  const sources = new Map(linked.map((project) => [project.id, project]))
  const scope = readScope(ctx, undefined, human, [...sources.keys()])
  const rows = db.prepare(`SELECT scope_type,scope_id,category,topic,count(*) AS count FROM memories m
    WHERE m.status='active' AND m.tier='core' AND ${scope.sql}
    GROUP BY scope_type,scope_id,category,topic ORDER BY scope_type,scope_id`).all(...scope.params) as {
      scope_type: Scope; scope_id: string; category: string; topic: string | null; count: number
    }[]
  const empty = () => ({ categories: Object.fromEntries(categoryIds.map((id) => [id, 0])) as Record<Category, number>, topics: new Set<string>() })
  const totals = empty()
  const scopes = new Map<string, ReturnType<typeof empty> & { scope_type: Scope; scope_id: string }>()
  for (const row of rows) {
    const key = `${row.scope_type}/${row.scope_id}`
    let stats = scopes.get(key)
    if (!stats) {
      stats = { ...empty(), scope_type: row.scope_type, scope_id: row.scope_id }
      scopes.set(key, stats)
    }
    const category = coreCategory(row.category)
    for (const item of row.scope_type === 'project' && sources.has(row.scope_id) ? [stats] : [totals, stats]) {
      item.categories[category] += row.count
      if (row.topic) item.topics.add(row.topic)
    }
  }
  const format = <T extends ReturnType<typeof empty>>(stats: T) => ({ ...stats, topics: [...stats.topics].sort() })
  const counts = projectCoreStats(db, [...sources.keys()], machineId())
  return {
    ...format(totals),
    scope_taxonomy: [...scopes.values()].map((stats) => {
      const source = stats.scope_type === 'project' ? sources.get(stats.scope_id) : undefined
      return { ...format(stats), ...(source ? { access_via: 'linked', linked_from_project_id: source.id, linked_from_project_name: source.name, read_only: true } : {}) }
    }),
    linked_projects: linked.map(({ id, name, description }) => {
      const { core_count, portable_count, machine_count } = counts.get(id)!
      return { id, name, description, core_count, portable_count, machine_count, read_only: true }
    }),
  }
}

function dispatch(
  db: DB,
  ctx: ScopeContext,
  name: string,
  args: Args,
  human: boolean,
) {
  switch (name) {
    case 'memory_context': {
      const { project, snap } = ctx
      const policies = memoryPolicies(snap)
      if (!project)
        return {
          status: 'unlinked',
          workspace: snap.config.workspace,
          project: null,
          ...contextTaxonomy(db, ctx, human, []),
          groups: [],
          policies,
        }
      return {
        status: 'linked',
        workspace: snap.config.workspace,
        project: {
          id: project.id, name: project.name, description: project.description,
          repo_identity: project.repo_identity, auto_registered: project.auto_registered,
        },
        ...contextTaxonomy(db, ctx, human, directLinkedProjects(snap, project)),
        groups: snap.config.groups.filter(({ id }) => allowed(ctx, 'group', id))
          .map(({ id, name, slug, description }) => ({
            id, name, slug, description,
            members: groupMembers(snap.config, id, project.id).map((member) => ({
              id: member.id, name: member.name, current: member.id === project.id,
              description: member.description,
              ...(member.repo_identity ? { repo_identity: member.repo_identity } : {}),
              paths: member.bindings.map(({ path }) => path),
            })),
          })),
        templates: ctx.snap.config.templates.filter((template) => allowed(ctx, 'template', template.id)),
        policies,
      }
    }
    case 'memory_search_details':
      return searchWithDetails(db, ctx, args, human)
    case 'memory_search':
      return searchWithDetails(db, ctx, args, human).results
    case 'memory_read':
      return read(db, ctx, args, human)
    case 'memory_save':
      return save(db, ctx, args, human)
    case 'memory_update':
      return update(db, ctx, args, human)
    case 'memory_review':
      return review(db, ctx, args, human)
    default:
      throw new Error('Unknown memory operation')
  }
}

export function propose(
  db: DB, projectId: string, sessionId: string, content: string, evidence: unknown,
): void {
  assertImportReady(db)
  const clean = redact(content).trim()
  if (!clean) return
  const session = db.prepare('SELECT machine_id FROM sessions WHERE id=?').get(sessionId) as { machine_id: string } | undefined
  if (session && session.machine_id !== machineId()) return
  const locality = detectMachineLocal(clean) ? 'machine' : 'portable'
  const print = fingerprint(clean)
  if (rejected(db,'project',projectId,print,locality) || db.prepare(`SELECT 1 FROM memories WHERE scope_type='project' AND scope_id=? AND locality=? AND COALESCE(machine_id,'')=? AND fingerprint=? AND status IN ('active','candidate')`).get(projectId,locality,locality==='machine'?machineId():'',print)) return
  const evidenceJson = JSON.stringify(evidence, (_key,value: unknown) => typeof value === 'string' ? redact(value) : value) ?? '[]'
  insertMemory(db, { scope_type:'project',scope_id:projectId,tier:'core',status:'candidate',source:'heuristic',memory_kind:'rule',category:'conventions',topic:null,title:clean.split('\n',1)[0].slice(0,120),content:clean,summary:'',tags:'[]',source_session_id:sessionId,extractor_version:'heuristic-v1',evidence_json:evidenceJson,locality })
}
export function summary(
  db: DB, projectId: string, sessionId: string, title: string, content: string,
): void {
  assertImportReady(db)
  const session = db.prepare('SELECT machine_id FROM sessions WHERE id=?').get(sessionId) as { machine_id: string } | undefined
  if (!session || session.machine_id !== machineId()) return
  const clean = redact(content)
  const fields = { title:redact(title),content:clean,summary:clean.slice(0,240),category:'session_summary',topic:null,tags:'[]' }
  const existing = db.prepare(`SELECT id FROM memories WHERE scope_type='project' AND scope_id=? AND source_session_id=? AND memory_kind='session_summary' AND locality='machine' AND machine_id=? AND status='active'`).get(projectId,sessionId,machineId())
  if (existing) overwriteFields(db,String(existing.id),fields)
  else insertMemory(db,{...fields,scope_type:'project',scope_id:projectId,tier:'episodic',status:'active',source:'heuristic',memory_kind:'session_summary',source_session_id:sessionId,extractor_version:'heuristic-v1',locality:'machine',machine_id:machineId()})
}
