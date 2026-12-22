import { allowed, type Context } from './access.js'
import { snapshot } from './config.js'
import { identities, transaction, type DB } from './db.js'
import { redact } from './security/redact.js'
import { hash, now, uuid, fault } from './util.js'

type Scope = 'project' | 'group' | 'global'
type Tier = 'core' | 'episodic'
type Args = Record<string, any>

type MemoryFields = {
  title: string
  content: string
  summary: string
  category: string
  tags: string
}
type MemoryRow = MemoryFields & {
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
  approved_by?: 'human'
}

const cjkRun =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}ー]+)/u
const words = /[\p{L}\p{M}\p{N}]+/gu

function tokens(text: string, indexing: boolean): string[] {
  const output: string[] = []
  for (const word of text.normalize('NFC').match(words) ?? []) {
    for (const [position, part] of word.split(cjkRun).entries()) {
      if (!part) continue
      if (position % 2 === 0) {
        output.push(part)
        continue
      }
      const chars = [...part]
      if (chars.length === 1) output.push(chars[0])
      else {
        for (let i = 1; i < chars.length; i++)
          output.push(chars[i - 1] + chars[i])
        if (indexing) for (const char of chars) output.push(char)
      }
    }
  }
  return output
}

export function tokenizeForFtsIndex(text: string): string {
  return tokens(text, true).join(' ')
}

function buildFtsQuery(query: string): string {
  const unique = new Set(tokens(query, false))
  if (unique.size > 128)
    throw new Error('Search query exceeds 128 distinct terms')
  return [...unique].map((token) => `"${token}"`).join(' AND ')
}

function denied(): never {
  throw new Error('denied: object or scope is unavailable in this context')
}

function scopeWritable(ctx: Context, type: Scope, id: string): boolean {
  return type === 'global' ? id === 'global' : allowed(ctx, type, id)
}

function selectWriteScope(ctx: Context, type: Scope, given?: string): string {
  if (type !== 'global' && type !== 'group' && type !== 'project') denied()
  const defaults = {
    project: ctx.project.id,
    group: ctx.project.groups.length === 1 ? ctx.project.groups[0] : undefined,
    global: 'global',
  }
  const id = given ?? defaults[type]
  if (!id || !scopeWritable(ctx, type, id)) denied()
  return id
}

function memoryFields(args: Args, previous?: MemoryFields): MemoryFields {
  const title = args.title === undefined ? previous?.title : redact(args.title)
  const content =
    args.content === undefined ? previous?.content : redact(args.content)
  const category =
    args.category === undefined ? previous?.category : redact(args.category)
  if (!title?.trim() || !content?.trim() || !category?.trim()) {
    throw new Error('Memory title, content and category are required')
  }
  return {
    title,
    content,
    category,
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

function fingerprint(content: string): string {
  return hash(
    content.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase(),
  )
}

function searchText(fields: MemoryFields): string {
  return tokenizeForFtsIndex(
    [
      fields.title,
      fields.summary,
      fields.content,
      fields.category,
      fields.tags,
    ].join('\n'),
  )
}

const memoryColumns = `id, scope_type, scope_id, tier, category, memory_kind, title, summary, content, tags,
  source, source_session_id, extractor_version, evidence_json, confidence, status, superseded_by, supersedes_id,
  approved_by, approved_at, fingerprint, created_at, updated_at`
const qualifiedMemoryColumns = memoryColumns.replace(/\w+/g, 'm.$&')

function getMemory(db: DB, id: string): MemoryRow | undefined {
  return db
    .prepare(`SELECT ${memoryColumns} FROM memories WHERE id = ?`)
    .get(id) as MemoryRow | undefined
}

function memoryResult(
  {
    content,
    fingerprint: _fingerprint,
    tags,
    evidence_json,
    ...fields
  }: MemoryRow,
  compact = false,
) {
  return compact
    ? {
        ...fields,
        summary: (fields.summary || content).slice(0, 240),
        tags: JSON.parse(tags),
      }
    : {
        ...fields,
        content,
        tags: JSON.parse(tags),
        evidence: JSON.parse(evidence_json),
      }
}

function writeWithConfig<T>(db: DB, ctx: Context, write: () => T): T {
  fault('memory-before-write')
  return transaction(db, () => {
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

function changedCore(db: DB): void {
  db.exec(
    "UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'memory_revision'",
  )
}

function overwriteFields(db: DB, id: string, fields: MemoryFields): MemoryRow {
  db.prepare(
    `UPDATE memories SET title = ?, summary = ?, content = ?, category = ?, tags = ?, content_hash = ?,
    fingerprint = ?, search_text = ?, updated_at = ? WHERE id = ?`,
  ).run(
    fields.title,
    fields.summary,
    fields.content,
    fields.category,
    fields.tags,
    hash(fields.content),
    fingerprint(fields.content),
    searchText(fields),
    now(),
    id,
  )
  return getMemory(db, id)!
}

function rejected(
  db: DB,
  scope: Scope,
  scopeId: string,
  print: string,
): boolean {
  return (
    db
      .prepare(
        'SELECT 1 FROM rejected_fingerprints WHERE scope_type = ? AND scope_id = ? AND fingerprint = ?',
      )
      .get(scope, scopeId, print) !== undefined
  )
}

function insertMemory(db: DB, row: NewMemory): MemoryRow {
  const id = uuid()
  const ts = now()
  const print = fingerprint(row.content)
  if (row.status === 'candidate') {
    if (rejected(db, row.scope_type, row.scope_id, print))
      throw new Error('Memory proposal has already been rejected')
    const pending = db
      .prepare(
        `SELECT ${memoryColumns} FROM memories
      WHERE scope_type = ? AND scope_id = ? AND fingerprint = ? AND status = 'candidate'`,
      )
      .get(row.scope_type, row.scope_id, print) as MemoryRow | undefined
    if (pending) {
      if (
        pending.supersedes_id === (row.supersedes_id ?? null) &&
        pending.title === row.title &&
        pending.content === row.content &&
        pending.summary === row.summary &&
        pending.category === row.category &&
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
    (id, scope_type, scope_id, tier, category, memory_kind, title, summary, content, tags, source, source_session_id,
      extractor_version, evidence_json, status, supersedes_id, approved_by, approved_at, content_hash, fingerprint,
      search_text, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    row.scope_type,
    row.scope_id,
    row.tier,
    row.category,
    row.memory_kind ?? 'note',
    row.title,
    row.summary,
    row.content,
    row.tags,
    row.source,
    row.source_session_id ?? null,
    row.extractor_version ?? null,
    row.evidence_json ?? '[]',
    row.status,
    row.supersedes_id ?? null,
    row.approved_by ?? null,
    row.approved_by ? ts : null,
    hash(row.content),
    print,
    searchText(row),
    ts,
    ts,
  )
  if (row.tier === 'core' && row.status === 'active') changedCore(db)
  return getMemory(db, id)!
}

function save(db: DB, ctx: Context, args: Args, human: boolean) {
  if (args.tier !== 'core' && args.tier !== 'episodic')
    throw new Error('Invalid memory tier')
  if (args.status !== undefined) denied()
  const scopeId = selectWriteScope(ctx, args.scope_type, args.scope_id)
  if (args.tier === 'episodic' && args.scope_type !== 'project') denied()
  const active =
    human ||
    args.tier === 'episodic' ||
    (args.scope_type === 'project' &&
      ctx.snap.config.scopes.allow_mcp_direct_project_core)
  return writeWithConfig(db, ctx, () =>
    memoryResult(
      insertMemory(db, {
        ...memoryFields(args),
        scope_type: args.scope_type,
        scope_id: scopeId,
        tier: args.tier,
        status: active ? 'active' : 'candidate',
        source: human ? 'manual' : 'mcp',
        approved_by: human && args.tier === 'core' ? 'human' : undefined,
      }),
    ),
  )
}

function replaceCore(db: DB, old: MemoryRow, nextId: string, ts: string): void {
  const result = db
    .prepare(
      "UPDATE memories SET status = 'superseded', superseded_by = ?, updated_at = ? WHERE id = ? AND status = 'active'",
    )
    .run(nextId, ts, old.id)
  if (!result.changes) throw new Error('The core memory has already changed')
}

function update(db: DB, ctx: Context, args: Args, human: boolean) {
  if (args.status !== undefined && (!human || args.status !== 'archived'))
    denied()
  return writeWithConfig(db, ctx, () => {
    const old = getMemory(db, args.id)
    if (!old || !allowed(ctx, old.scope_type, old.scope_id)) denied()
    if (old.status !== 'active')
      throw new Error('Only active memories can be updated')
    if (old.tier === 'episodic' && old.scope_type !== 'project') denied()
    if (args.status === 'archived') {
      if (
        ['title', 'summary', 'content', 'category', 'tags'].some(
          (key) => args[key] !== undefined,
        )
      ) {
        throw new Error('Archive and content edits must be made separately')
      }
      db.prepare(
        "UPDATE memories SET status = 'archived', updated_at = ? WHERE id = ?",
      ).run(now(), old.id)
      if (old.tier === 'core') changedCore(db)
      return memoryResult(getMemory(db, old.id)!)
    }
    const fields = memoryFields(args, old)
    if (
      Object.entries(fields).every(
        ([key, value]) => old[key as keyof MemoryFields] === value,
      )
    )
      return memoryResult(old)
    if (old.tier === 'episodic')
      return memoryResult(overwriteFields(db, old.id, fields))
    const revision = insertMemory(db, {
      ...fields,
      scope_type: old.scope_type,
      scope_id: old.scope_id,
      tier: 'core',
      memory_kind: old.memory_kind,
      source: human ? 'manual' : 'mcp',
      status: human ? 'active' : 'candidate',
      supersedes_id: old.id,
      approved_by: human ? 'human' : undefined,
    })
    if (human) replaceCore(db, old, revision.id, revision.updated_at)
    return memoryResult(revision)
  })
}

function readScope(ctx: Context, scopes?: Scope[]) {
  const conditions: string[] = []
  const params: string[] = []
  if (!scopes || scopes.includes('project')) {
    conditions.push("(m.scope_type = 'project' AND m.scope_id = ?)")
    params.push(ctx.project.id)
  }
  if (!scopes || scopes.includes('group')) {
    const groups = ctx.project.groups.filter((id) => allowed(ctx, 'group', id))
    if (groups.length) {
      conditions.push(
        "(m.scope_type = 'group' AND m.scope_id IN (SELECT value FROM json_each(?)))",
      )
      params.push(JSON.stringify(groups))
    }
  }
  if (
    (!scopes || scopes.includes('global')) &&
    allowed(ctx, 'global', 'global')
  ) {
    conditions.push("(m.scope_type = 'global' AND m.scope_id = 'global')")
  }
  return {
    sql: conditions.length ? `(${conditions.join(' OR ')})` : '0',
    params,
  }
}

function review(db: DB, ctx: Context, args: Args, human: boolean) {
  const action = args.action ?? 'list'
  const group =
    human &&
    args.scope_type === 'group' &&
    ctx.snap.config.groups.find((group) => group.id === args.scope_id)
  if (action === 'list') {
    const scope = group
      ? { sql: "m.scope_type = 'group' AND m.scope_id = ?", params: [group.id] }
      : readScope(ctx)
    const rows = db
      .prepare(
        `SELECT ${qualifiedMemoryColumns} FROM memories m WHERE m.status = 'candidate' AND ${scope.sql}
      ORDER BY m.created_at DESC, m.id DESC LIMIT ?`,
      )
      .all(...scope.params, args.limit ?? 10) as MemoryRow[]
    return rows.map((row) => memoryResult(row))
  }
  if (!human || (action !== 'approve' && action !== 'reject')) denied()
  return writeWithConfig(db, ctx, () => {
    const row = getMemory(db, args.id)
    if (
      !row ||
      (group
        ? row.scope_type !== 'group' || row.scope_id !== group.id
        : !scopeWritable(ctx, row.scope_type, row.scope_id))
    )
      denied()
    if (row.status !== 'candidate' || row.tier !== 'core')
      throw new Error('Only core candidates can be reviewed')
    const ts = now()
    if (action === 'reject') {
      db.prepare(
        `INSERT INTO rejected_fingerprints (scope_type, scope_id, fingerprint, rejected_at)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      ).run(row.scope_type, row.scope_id, row.fingerprint, ts)
      db.prepare(
        "UPDATE memories SET status = 'rejected', updated_at = ? WHERE id = ?",
      ).run(ts, row.id)
    } else {
      if (row.supersedes_id) {
        const old = getMemory(db, row.supersedes_id)
        if (
          !old ||
          old.status !== 'active' ||
          old.scope_type !== row.scope_type ||
          old.scope_id !== row.scope_id ||
          old.tier !== 'core'
        )
          throw new Error('The core memory has already changed')
        replaceCore(db, old, row.id, ts)
      }
      db.prepare(
        "UPDATE memories SET status = 'active', approved_by = 'human', approved_at = ?, updated_at = ? WHERE id = ?",
      ).run(ts, ts, row.id)
      changedCore(db)
    }
    return memoryResult(getMemory(db, row.id)!)
  })
}

function search(db: DB, ctx: Context, args: Args) {
  const query = (args.query ?? '').trim()
  const match = buildFtsQuery(query)
  if (query && !match) return []
  const layers = args.layers ?? ['core', 'episodic']
  const limit = args.limit ?? 10
  const compact = args.compact ?? true
  const scopes: Scope[] | undefined = args.scopes
  const scope = readScope(ctx, scopes)
  const tiers = layers.filter(
    (layer: string) => layer === 'core' || layer === 'episodic',
  )
  const matches = []
  if (tiers.length) {
    const params = [...scope.params, JSON.stringify(tiers)]
    if (match) params.push(match)
    const rows = db
      .prepare(
        `SELECT ${qualifiedMemoryColumns}, ${match ? 'bm25(memories_fts)' : '0'} AS rank FROM memories m
      ${match ? 'JOIN memories_fts ON memories_fts.rowid = m.rowid_id' : ''}
      WHERE m.status = 'active' AND ${scope.sql} AND m.tier IN (SELECT value FROM json_each(?))
      ${match ? 'AND memories_fts MATCH ?' : ''} ORDER BY rank, m.updated_at DESC, m.id DESC LIMIT ?`,
      )
      .all(...params, limit) as (MemoryRow & { rank: number })[]
    matches.push(
      ...rows.map(({ rank, ...row }) => ({
        rank,
        time: row.updated_at,
        result: memoryResult(row, compact),
      })),
    )
  }
  if (
    layers.includes('transcript') &&
    (!scopes || scopes.includes('project'))
  ) {
    const params = [ctx.project.id]
    if (match) params.push(match)
    const rows = db
      .prepare(
        `SELECT t.id, t.session_id, t.turn_index, t.role, t.provenance, t.content, t.tool_summary, t.ts,
      ${match ? 'bm25(session_turns_fts)' : '0'} AS rank, s.title FROM session_turns t
      JOIN sessions s ON s.id = t.session_id ${match ? 'JOIN session_turns_fts ON session_turns_fts.rowid = t.rowid_id' : ''}
      WHERE s.project_id = ? ${match ? 'AND session_turns_fts MATCH ?' : ''} ORDER BY rank, t.ts DESC, t.id DESC LIMIT ?`,
      )
      .all(...params, limit) as (Record<string, string | number> & {
      rank: number
      content: string
      ts: string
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
  return matches
    .sort((a, b) => a.rank - b.rank || b.time.localeCompare(a.time))
    .slice(0, limit)
    .map((match) => match.result)
}

function read(db: DB, ctx: Context, args: Args) {
  if (args.session_id !== undefined) {
    if (args.ids !== undefined)
      throw new Error('Specify memory IDs or a session ID')
    const session = db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(args.session_id)
    if (!session || !allowed(ctx, 'project', String(session.project_id)))
      denied()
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
  return args.ids.map((id: string) => {
    const row = getMemory(db, id)
    if (!row || !allowed(ctx, row.scope_type, row.scope_id)) denied()
    return memoryResult(row)
  })
}

export function call(
  db: DB,
  ctx: Context,
  name: string,
  args: Args,
  human = false,
): any {
  const result = dispatch(db, ctx, name, args, human)
  if (
    name !== 'memory_update' &&
    name !== 'memory_save' &&
    (name !== 'memory_review' || (args.action ?? 'list') === 'list')
  ) {
    fault('memory-before-return')
    if (snapshot().hash !== ctx.snap.hash)
      throw new Error('config conflict during read')
  }
  return result
}

function dispatch(
  db: DB,
  ctx: Context,
  name: string,
  args: Args,
  human: boolean,
) {
  switch (name) {
    case 'memory_context':
      return {
        status: 'linked',
        project: { id: ctx.project.id, name: ctx.project.name },
        groups: ctx.snap.config.groups.filter((group) =>
          allowed(ctx, 'group', group.id),
        ),
        allow_global_read: ctx.snap.config.scopes.allow_global_read,
        allow_mcp_direct_project_core:
          ctx.snap.config.scopes.allow_mcp_direct_project_core,
      }
    case 'memory_search':
      return search(db, ctx, args)
    case 'memory_read':
      return read(db, ctx, args)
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
  db: DB,
  projectId: string,
  sessionId: string,
  content: string,
  evidence: unknown,
): void {
  const clean = redact(content).trim()
  if (!clean) return
  const print = fingerprint(clean)
  if (
    rejected(db, 'project', projectId, print) ||
    db
      .prepare(
        `SELECT 1 FROM memories
    WHERE scope_type = 'project' AND scope_id = ? AND fingerprint = ? AND status IN ('active', 'candidate')`,
      )
      .get(projectId, print)
  )
    return
  const evidenceJson =
    JSON.stringify(evidence, (_key, value: unknown) =>
      typeof value === 'string' ? redact(value) : value,
    ) ?? '[]'
  insertMemory(db, {
    scope_type: 'project',
    scope_id: projectId,
    tier: 'core',
    status: 'candidate',
    source: 'heuristic',
    memory_kind: 'rule',
    category: 'rule',
    title: clean.split('\n', 1)[0].slice(0, 120),
    content: clean,
    summary: '',
    tags: '[]',
    source_session_id: sessionId,
    extractor_version: 'heuristic-v1',
    evidence_json: evidenceJson,
  })
}

export function summary(
  db: DB,
  projectId: string,
  sessionId: string,
  title: string,
  content: string,
): void {
  const clean = redact(content)
  const fields = {
    title: redact(title),
    content: clean,
    summary: clean.slice(0, 240),
    category: 'session_summary',
    tags: '[]',
  }
  const existing = db
    .prepare(
      `SELECT id FROM memories WHERE scope_type = 'project' AND scope_id = ?
    AND source_session_id = ? AND memory_kind = 'session_summary' AND status = 'active'`,
    )
    .get(projectId, sessionId)
  if (existing) {
    overwriteFields(db, String(existing.id), fields)
  } else {
    insertMemory(db, {
      ...fields,
      scope_type: 'project',
      scope_id: projectId,
      tier: 'episodic',
      status: 'active',
      source: 'heuristic',
      memory_kind: 'session_summary',
      source_session_id: sessionId,
      extractor_version: 'heuristic-v1',
    })
  }
}
