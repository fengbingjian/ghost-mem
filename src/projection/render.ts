import { linkedCore, type Context } from '../access.js'
import { directLinkedProjects, effectiveTemplateIds, groupMembers, type ConfigSnapshot, type Project } from '../config.js'
import type { DB } from '../db.js'
import { hash, now, uuid } from '../util.js'
import { redact } from '../security/redact.js'
import { machineSnapshot, type MachineSnapshot } from '../machine.js'
import { documentPath, coreCategory, normalizeTopic, projectLinkSlugs, topicFileSlugs, type Category } from '../taxonomy.js'

type Group = ConfigSnapshot['config']['groups'][number]
type DocumentContext = Context | { snap: ConfigSnapshot; group: Group }
type DocumentOptions = {
  purpose?: 'projection' | 'injection'
  mcpOnly?: boolean
  maxBytes?: number
  maxLines?: number
  directory?: string
}
const INLINE_MAX_ENTRIES = 6
const INLINE_MAX_BYTES = 4000
const INLINE_MAX_LINES = 120
const HINT_MAX_BYTES = 96
const MAX_TITLE_HINTS = 5

interface CoreMemory {
  id: string
  title: string
  summary: string
  content: string
  contentBytes?: number
  trimmedBytes?: number
  category: string
  topic: string | null
  scope_type: 'project' | 'group' | 'template' | 'global'
  scope_id: string
  locality: 'portable' | 'machine'
  created_at: string
}

type ProjectionChange = { entry: CoreMemory; replacesId: string }

type LinkedSource = Pick<Project, 'id' | 'name' | 'description'> & { slug: string }

export function linkedSources(ctx: Context): LinkedSource[] {
  const projects = directLinkedProjects(ctx.snap, ctx.project)
  if (!projects.length) return []
  const slugs = projectLinkSlugs(ctx.snap.config.projects)
  return projects.map(({ id, name, description }) => ({ id, name, description, slug: slugs.get(id)! }))
}

interface Destination {
  role: 'own' | 'group' | 'linked'
  linked?: LinkedSource
  scopeType: 'project' | 'group'
  scopeId: string
  groupSlug?: string
  group?: Group
  name: string
  templateIds: Set<string>
  globalTemplateIds: Set<string>
}

interface Entry {
  id: string
  title: string
  content: string
  category: Category
  topic: string | null
  templateName?: string
  global?: boolean
  access_via?: 'linked'
  linked_from_project_id?: string
  linked_from_project_name?: string
  read_only?: true
}

interface RoutedEntry extends Entry {
  createdAt: string
  contentBytes: number
  trimmedBytes: number
  summary: string
  templateId?: string
  globalTemplate: boolean
  global: boolean
  locality: CoreMemory['locality']
}

export interface Document {
  path: string
  title: string
  count: number
  isIndex?: boolean
  kind?: 'members'
  linked_from_project_id?: string
  linked_from_project_name?: string
  read_only?: true
  content: string
  entries: Entry[]
}

interface DocumentGroup {
  path: string
  title: string
  entries: RoutedEntry[]
  classify: boolean
  local: boolean
  linked?: LinkedSource
  groupName?: string
  topology?: { group: Group; members: Project[]; currentProjectId?: string }
}

const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0
const labels = {
  preferences: '工作偏好', conventions: '开发规范', operations: '操作与工具', pitfalls: '踩坑与排查',
  overview: '项目概览', architecture: '架构决策', contracts: '接口契约',
} satisfies Record<Category, string>
const order = Object.keys(labels) as Category[]
const categoryOrder = (category: Category) => order.indexOf(category)
const isGlobal = (entry: RoutedEntry) => entry.global || entry.globalTemplate
const entryOrder = (a: RoutedEntry, b: RoutedEntry) => Number(isGlobal(b)) - Number(isGlobal(a))
  || categoryOrder(a.category) - categoryOrder(b.category)
  || compare(a.topic ?? '', b.topic ?? '')
  || compare(a.templateName ?? '', b.templateName ?? '')
  || compare(a.templateId ?? '', b.templateId ?? '')
  || compare(a.createdAt, b.createdAt) || compare(a.id, b.id)

function isMcpOnly(ctx: DocumentContext) {
  return 'project' in ctx && (ctx.mcpOnly ?? ctx.project.bindings.every(({ git_mode }) => git_mode === 'mcp-only'))
}

export function attachedGroups({ snap, project }: Context) {
  return snap.config.groups.filter((group) => project.groups.includes(group.id)).sort((a, b) => compare(a.id, b.id))
}

export function referencedTemplates({ snap, project }: Context) {
  const ids = effectiveTemplateIds(snap, project)
  return snap.config.templates
    .filter((template) => ids.has(template.id))
    .map(({ id, name, slug }) => ({ id, name, slug }))
    .sort((a, b) => compare(a.id, b.id))
}

function groupDestination(group: Group): Destination {
  return {
    role: 'group', scopeType: 'group', scopeId: group.id, groupSlug: group.slug, group, name: group.name,
    templateIds: new Set(group.templates), globalTemplateIds: new Set(),
  }
}

function destinations(ctx: DocumentContext, links: LinkedSource[]): Destination[] {
  const { config } = ctx.snap
  if ('group' in ctx) {
    const group = config.groups.find(({ id }) => id === ctx.group.id)
    return group ? [groupDestination(group)] : []
  }
  const project = config.projects.find(({ id }) => id === ctx.project.id)
  if (!project) return []
  const groups = attachedGroups({ snap: ctx.snap, project })
  const inherited = new Set(groups.flatMap(({ templates }) => templates))
  const direct = new Set(project.templates.filter((id) => !inherited.has(id)))
  const global = new Set(config.scopes.allow_global_read
    ? config.scopes.templates.filter((id) => !inherited.has(id) && !direct.has(id))
    : [])
  return [
    { role: 'own', scopeType: 'project', scopeId: project.id, name: project.name,
      templateIds: new Set([...direct, ...global]), globalTemplateIds: global },
    ...groups.map(groupDestination),
    ...links.map((linked): Destination => ({ role: 'linked', linked, scopeType: 'project',
      scopeId: linked.id, name: linked.name, templateIds: new Set(), globalTemplateIds: new Set() })),
  ]
}

function routedEntries(db: DB, ctx: DocumentContext, targets: Destination[], machineId: string | null, includeContent: boolean, change?: ProjectionChange) {
  const templates = new Map(ctx.snap.config.templates.map(({ id, name }) => [id, name]))
  const templateIds = [...new Set(targets.flatMap((target) => [...target.templateIds]))].filter((id) => templates.has(id))
  const includeGlobal = targets.some(({ role }) => role === 'own') && ctx.snap.config.scopes.allow_global_read
  // Filter scope and machine before reading any rows into document groups or counts.
  // Match String.trim() for large bodies whose surrounding whitespace can be dropped.
  const whitespace = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)'
  const body = includeContent ? 'content' : `'' AS content, length(CAST(content AS BLOB)) AS contentBytes,
    length(CAST(trim(content, ${whitespace}) AS BLOB)) AS trimmedBytes`
  const rows = db.prepare(`SELECT id, title, summary, ${body}, category, topic, scope_type, scope_id, locality, created_at
    FROM memories m WHERE tier='core' AND status='active' AND ${machineId === null ? "locality='portable'" : "(locality='portable' OR (locality='machine' AND machine_id=?))"}
    AND ((scope_type='project' AND scope_id=?)
      OR (${linkedCore} AND scope_id IN (SELECT value FROM json_each(?)))
      OR (scope_type='group' AND scope_id IN (SELECT value FROM json_each(?)))
      OR (scope_type='template' AND scope_id IN (SELECT value FROM json_each(?)))
      OR (scope_type='global' AND ?))`)
    .all(...(machineId === null ? [] : [machineId]), targets.find(({ role }) => role === 'own')?.scopeId ?? null,
      JSON.stringify(targets.filter(({ role }) => role === 'linked').map(({ scopeId }) => scopeId)),
      JSON.stringify(targets.filter(({ role }) => role === 'group').map(({ scopeId }) => scopeId)),
      JSON.stringify(templateIds), Number(includeGlobal)) as unknown as CoreMemory[]
  const byScope = new Map<string, CoreMemory[]>()
  if (change) rows.push(change.entry)
  for (const row of rows) {
    if (row.id === change?.replacesId || (row.scope_type === 'global' && !includeGlobal)) continue
    if (!/^[a-z0-9-]{1,64}$/i.test(row.id)) throw Error('Invalid projection memory ID')
    const key = row.scope_type === 'global' ? 'global' : `${row.scope_type}/${row.scope_id}`
    const bucket = byScope.get(key) ?? []
    bucket.push(row)
    byScope.set(key, bucket)
  }
  return targets.map((target) => {
    const rows = [...(byScope.get(`${target.scopeType}/${target.scopeId}`) ?? []),
      ...(target.role === 'own' ? byScope.get('global') ?? [] : []),
      ...[...target.templateIds].flatMap((id) => byScope.get(`template/${id}`) ?? [])]
    return { target, rows: rows.map((row) => {
      const category = coreCategory(row.category)
      const templateId = row.scope_type === 'template' ? row.scope_id : undefined
      return {
        id: row.id, title: row.title, content: row.content, summary: row.summary, category,
        contentBytes: row.contentBytes ?? Buffer.byteLength(row.content),
        trimmedBytes: row.trimmedBytes ?? Buffer.byteLength(row.content.trim()),
        topic: normalizeTopic(row.topic), createdAt: row.created_at,
        templateId, templateName: templateId ? templates.get(templateId) : undefined,
        globalTemplate: !!templateId && target.globalTemplateIds.has(templateId), locality: row.locality,
        global: row.scope_type === 'global',
      }
    }) }
  })
}

function documentGroups(db: DB, ctx: DocumentContext, links: LinkedSource[], machineId: string | null, includeContent: boolean, change?: ProjectionChange): DocumentGroup[] {
  const result: DocumentGroup[] = []
  const currentProjectId = 'project' in ctx ? ctx.project.id : undefined
  for (const { target, rows } of routedEntries(db, ctx, destinations(ctx, links), machineId, includeContent, change)) {
    const { group, groupSlug, linked } = target
    if (group && machineId !== null) {
      result.push({
        path: `groups/${group.slug}/members.md`,
        title: `${group.name} · 分组成员与关系`,
        entries: [], classify: false, local: false, groupName: group.name,
        topology: { group, members: groupMembers(ctx.snap.config, group.id, currentProjectId), currentProjectId },
      })
    }
    const topics = (global: boolean) => topicFileSlugs(rows.flatMap((row) =>
      isGlobal(row) === global && row.locality === 'portable' && row.topic ? [row.topic] : []))
    const globalTopics = topics(true)
    const ownTopics = topics(false)
    const docs = new Map<string, DocumentGroup>()
    rows.sort(entryOrder)
    for (const row of rows) {
      const local = row.locality === 'machine'
      const global = isGlobal(row)
      const slugs = global ? globalTopics : ownTopics
      const path = documentPath({ ...row, global, groupSlug, linkSlug: linked?.slug, slug: row.topic ? slugs.get(row.topic) : undefined })
      let doc = docs.get(path)
      if (!doc) {
        const title = local ? `${global ? '全局' : target.name} · 本机记忆` : row.topic ?? labels[row.category]
        doc = { path, title, entries: [], classify: local || !!row.topic, local, linked, groupName: group?.name }
        docs.set(path, doc)
      }
      doc.entries.push(row)
    }
    result.push(...[...docs.values()].sort((a, b) => Number(a.local) - Number(b.local)
      || Number(isGlobal(b.entries[0])) - Number(isGlobal(a.entries[0]))
      || Number(a.classify) - Number(b.classify)
      || (a.classify ? compare(a.title, b.title) : categoryOrder(a.entries[0].category) - categoryOrder(b.entries[0].category))))
  }
  if (new Set(result.map(({ path }) => path)).size !== result.length) throw Error('Duplicate projection document path')
  return [...result.filter((doc) => !doc.local), ...result.filter((doc) => doc.local)]
}

export function projectionTargetPaths(
  db: DB, snap: ConfigSnapshot, scopeType: CoreMemory['scope_type'], scopeId: string,
  fields: Pick<CoreMemory, 'category' | 'topic' | 'locality'>, replacesId: string,
  options: { machineId?: string; draft?: Pick<CoreMemory, 'title' | 'content'>; includeDirectory?: boolean } = {},
): string[] {
  const { config } = snap
  const { machineId = machineSnapshot().machine_id, draft, includeDirectory } = options
  if (scopeType === 'global' && !config.scopes.allow_global_read) return []
  const previous = !draft && replacesId ? db.prepare(`SELECT title, content FROM memories WHERE id=?
    AND (locality='portable' OR machine_id=?)`).get(replacesId, machineId) as Pick<CoreMemory, 'title' | 'content'> | undefined : undefined
  const entry: CoreMemory = {
    ...fields, id: uuid(), scope_type: scopeType, scope_id: scopeId,
    title: draft?.title ?? previous?.title ?? '', content: draft?.content ?? previous?.content ?? '',
    summary: '', created_at: now(),
  }
  const change = { entry, replacesId }
  const paths = new Set<string>()
  for (const project of config.projects) {
    const directories = project.bindings.filter(({ git_mode }) => git_mode !== 'mcp-only').map(({ projection_dir }) => projection_dir)
    if (!directories.length) continue
    if (scopeType === 'project' && project.id !== scopeId && !project.linked_projects.includes(scopeId)) continue
    if (scopeType === 'group' && !project.groups.includes(scopeId)) continue
    const ctx = { snap, project }
    if (scopeType === 'template' && !effectiveTemplateIds(snap, project).has(scopeId)) continue
    const { paths: targets } = projectionPlan(db, ctx, machineId, false, {}, change)
    for (const path of targets.get(entry.id) ?? []) {
      if (includeDirectory) for (const directory of directories) paths.add(`${directory}/${path}`)
      else paths.add(path)
    }
  }
  return [...paths]
}

export function projectedMemoryPaths(db: DB, ctx: DocumentContext, machineId: string): Map<string, string> {
  const paths = new Map<string, string>()
  if (isMcpOnly(ctx)) return paths
  const plan = projectionPlan(db, ctx, machineId, false)
  for (const [id, targets] of plan.paths) paths.set(id, targets[0])
  return paths
}

export function markdownLabel(value: string): string {
  return value
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, ' ')
    .replace(/[\\`*[\]~<>&]/g, '\\$&')
    .replace(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, '\\_')
}

function shortEntry({ content }: Entry) {
  return [...content].length <= 240 && !/[\r\n]/.test(content)
    && !/^(?: {0,3}(?:[>#]|`{3}|~{3}|[-+*]\s|\d+[.)]\s)| {4}|\t)/.test(content)
}

function entryBlocks(entries: RoutedEntry[], classify = false, local = false) {
  const blocks: string[] = []
  let classification = ''
  let templateId: string | undefined
  for (const entry of entries) {
    const key = `${entry.category}/${local ? entry.topic ?? '' : ''}`
    if (classify && key !== classification) {
      classification = key
      templateId = undefined
      const topic = local && entry.topic ? ` · ${markdownLabel(entry.topic)}` : ''
      blocks.push(`### ${labels[entry.category]}${topic}`)
    }
    if (entry.templateId !== templateId) {
      templateId = entry.templateId
      if (entry.templateName) blocks.push(`> 来自${entry.globalTemplate ? '全局' : ''}公共模板 · ${markdownLabel(entry.templateName)}`)
    }
    const title = `**${markdownLabel(entry.title.trim())}**`
    if (!shortEntry(entry)) {
      blocks.push(`${title}\n\n${entry.content}`)
      continue
    }
    const bullet = `- ${title} — ${entry.content}`
    if (blocks.at(-1)?.startsWith('- ')) blocks[blocks.length - 1] += `\n${bullet}`
    else blocks.push(bullet)
  }
  return blocks
}

const globalNote = '全局为默认，项目特例优先。'
function markdownDocument({ title, classify, local, entries, linked }: DocumentGroup): string {
  const blocks = [`# ${markdownLabel(title)}`]
  if (linked) blocks.push(`> 来自项目 ${markdownLabel(linked.name)} · 单向只读引用（内容变更请在来源项目中进行）`)
  blocks.push(...entryBlocks(entries, classify, local))
  return `${blocks.join('\n\n')}\n`
}

function linkedMetadata(linked: LinkedSource | undefined) {
  return linked ? { access_via: 'linked' as const, linked_from_project_id: linked.id,
    linked_from_project_name: linked.name, read_only: true as const } : {}
}

function presentedEntries(entries: RoutedEntry[], linked?: LinkedSource): Entry[] {
  return entries.map(({ id, title, content, category, topic, templateName, global, globalTemplate }) =>
    ({ id, title, content, category, topic, templateName, ...(global || globalTemplate ? { global: true } : {}), ...linkedMetadata(linked) }))
}

function loadContents(db: DB, entries: RoutedEntry[], draft?: CoreMemory) {
  const ids = new Set(entries.filter(({ id }) => id !== draft?.id).map(({ id }) => id))
  if (!ids.size) return
  const rows = db.prepare('SELECT id, content FROM memories WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify([...ids])) as Pick<CoreMemory, 'id' | 'content'>[]
  const contents = new Map(rows.map(({ id, content }) => [id, content]))
  for (const entry of entries) entry.content = contents.get(entry.id) ?? entry.content
}

function lineCount(markdown: string) {
  return markdown.split(/\r\n?|\n/).length - Number(/[\r\n]$/.test(markdown))
}

// A title equal to the body can be rendered once. Trimmed whitespace and
// escaped labels can also change the size, so only use a proven lower bound.
function minimumBytes(entry: RoutedEntry) {
  return Math.min(entry.contentBytes, entry.trimmedBytes)
}

export function markdownCode(value: string): string {
  const text = value.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/gu, (char) =>
    `\\u${char.codePointAt(0)!.toString(16).padStart(4, '0')}`,
  )
  const delimiter = '`'.repeat(1 + Math.max(0, ...[...text.matchAll(/`+/g)].map(([run]) => run.length)))
  const padded = /^[` ]|[` ]$/.test(text)
  return padded ? `${delimiter} ${text} ${delimiter}` : `${delimiter}${text}${delimiter}`
}

export function briefText(raw: string, maxChars: number): string {
  const cleaned = redact(raw.trim()).replace(/\s+/gu, ' ')
  if (!cleaned) return ''
  const chars = [...cleaned]
  return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : cleaned
}

function markdownMembers({ group, members, currentProjectId }: NonNullable<DocumentGroup['topology']>): string {
  const blocks = [`# ${markdownLabel(group.name)} · 分组成员与项目关系`]
  const description = redact(group.description.trim())
  if (description) {
    blocks.push('## 分组关系说明', description.split(/\r\n?|\n/).map((line) => `> ${markdownLabel(line)}`).join('\n'))
  }
  blocks.push(`## 成员项目（${members.length} 个）`)
  for (const member of members) {
    const current = member.id === currentProjectId ? '（当前项目）' : ''
    blocks.push(`### ${markdownLabel(member.name)}${current}`)
    const role = redact(member.description.trim())
    const lines: string[] = []
    if (role) lines.push(`- **职责说明**：${markdownLabel(role)}`)
    if (member.repo_identity) lines.push(`- **仓库地址**：${markdownCode(member.repo_identity)}`)
    const paths = member.bindings.map(({ path }) => path).sort()
    if (paths.length) lines.push(...paths.map((path) => `- **本机路径**：${markdownCode(path)}`))
    else lines.push('- **本机路径**：未绑定本地目录')
    blocks.push(lines.join('\n'))
  }
  return `${blocks.join('\n\n')}\n`
}

const markdownBytes = (lines: string[]) => lines.reduce((total, line) => total + Buffer.byteLength(line) + 1, 0)
const indexLimit = (value: number | undefined, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback

function boundedLabel(value: string, maxBytes: number): string {
  const escaped = markdownLabel(value)
  if (Buffer.byteLength(escaped) <= maxBytes) return escaped
  let prefix = '', label = ''
  for (const char of value) {
    prefix += char
    const candidate = markdownLabel(`${prefix}…`)
    if (Buffer.byteLength(candidate) > maxBytes) break
    label = candidate
  }
  return label
}

interface NavigationRow {
  line: string
  document?: DocumentGroup
}

// Check the whole redacted title so truncation cannot hide a path or redaction marker.
const sensitiveLocalTitle = /\[REDACTED\b|~\/|[a-z]:[\\/]|\\\\[^\\\s]|\/(?:users|volumes|home|private|var|opt|tmp|etc|root|mnt|usr)\/|(?:^|[\s\p{P}=])\/[^\s/]/iu

function titleCandidates(doc: DocumentGroup) {
  const titles = new Set<string>()
  const represented = new Set<Category>()
  const representatives: string[] = []
  const rest: string[] = []
  for (const { title, category } of doc.entries) {
    if (doc.local && sensitiveLocalTitle.test(redact(title))) continue
    const brief = briefText(title, 32)
    const key = boundedLabel(brief, HINT_MAX_BYTES).normalize('NFC').toLowerCase()
    if (!key || titles.has(key)) continue
    titles.add(key)
    if (doc.classify && !represented.has(category)) {
      representatives.push(brief)
      represented.add(category)
    } else rest.push(brief)
  }
  return [...representatives, ...rest]
}

function addTitleHints(rows: NavigationRow[], remainingBytes: number, purpose: DocumentOptions['purpose']) {
  const pending = rows.flatMap((row) => {
    const doc = row.document
    if (!doc || doc.topology || (doc.local && purpose !== 'projection')) return []
    const candidates = titleCandidates(doc)
    return candidates.length ? [{ row, base: row.line, candidates: candidates.slice(0, MAX_TITLE_HINTS),
      total: candidates.length, shown: [] as string[], next: 0 }] : []
  })
  if (!pending.length) return remainingBytes
  type Hint = (typeof pending)[number]
  const format = (hint: Hint, label: string) => {
    const omitted = hint.shown.length + 1 < hint.total && !label.endsWith('…') ? '…' : ''
    return `${hint.base}：${[...hint.shown, label].join('、')}${omitted}`
  }
  const cost = (hint: Hint, line: string) => Buffer.byteLength(line) - Buffer.byteLength(hint.row.line)
  const add = (hint: Hint, label: string, line: string) => {
    remainingBytes -= cost(hint, line)
    hint.row.line = line
    hint.shown.push(label)
  }
  const first = pending.map((hint) => {
    const label = boundedLabel(hint.candidates[0], HINT_MAX_BYTES)
    const line = format(hint, label)
    const minimumLabel = `${markdownLabel(String.fromCodePoint(hint.candidates[0].codePointAt(0)!))}…`
    const bytes = cost(hint, line)
    return { hint, label, line, bytes, minimum: Math.min(bytes, cost(hint, format(hint, minimumLabel))) }
  })
  const allFirstFit = first.reduce((total, { bytes }) => total + bytes, 0) <= remainingBytes
  const share = Math.floor(remainingBytes / pending.length)
  let reserved = first.reduce((total, { minimum }) => total + minimum, 0)
  const canSeedAll = reserved <= remainingBytes
  const seed = ({ hint, label, line, bytes }: (typeof first)[number], allowance: number) => {
    if (bytes <= allowance) add(hint, label, line)
    else {
      const overhead = cost(hint, format(hint, '…')) - Buffer.byteLength('…')
      const labelBudget = Math.min(Buffer.byteLength(label) - 1, allowance - overhead)
      const shortened = boundedLabel(hint.candidates[0], labelBudget)
      if (!shortened) return
      add(hint, shortened, format(hint, shortened))
    }
    hint.next++
  }
  for (const candidate of first) {
    reserved -= candidate.minimum
    // Keep enough room for the shortest hint in each remaining document.
    const allowance = canSeedAll ? Math.min(remainingBytes - reserved, Math.max(share, candidate.minimum)) : share
    seed(candidate, allFirstFit ? candidate.bytes : allowance)
  }
  // Give any unused first-round budget to documents that could not use their share.
  for (const candidate of first) if (!candidate.hint.next) seed(candidate, remainingBytes)
  let active = pending.filter((hint) => hint.next < hint.candidates.length)
  while (active.length && remainingBytes > 0) {
    let added = false
    for (const hint of active) {
      while (hint.next < hint.candidates.length) {
        const label = boundedLabel(hint.candidates[hint.next++], HINT_MAX_BYTES)
        const line = format(hint, label)
        if (hint.shown.includes(label) || cost(hint, line) > remainingBytes) continue
        add(hint, label, line)
        added = true
        break
      }
    }
    if (!added) break
    active = active.filter((hint) => hint.next < hint.candidates.length)
  }
  return remainingBytes
}

interface Scope {
  heading: string
  docs: DocumentGroup[]
}

function scopes(docs: DocumentGroup[], links: LinkedSource[]): Scope[] {
  const own = docs.filter((doc) => !doc.local && !doc.linked && !doc.groupName)
  const result: Scope[] = [
    { heading: '## 全局', docs: own.filter((doc) => isGlobal(doc.entries[0])) },
    { heading: '## 当前项目', docs: own.filter((doc) => !isGlobal(doc.entries[0])) },
  ]
  for (const [group, members] of grouped(docs.filter((doc) => !doc.local && doc.groupName), (doc) => doc.path.split('/')[1])) {
    const name = members[0].groupName ?? group
    result.push({ heading: `## 分组 · ${markdownLabel(name)}`, docs: members })
  }
  for (const link of links) {
    result.push({ heading: `### ${markdownLabel(link.name)}`, docs: docs.filter((doc) => !doc.local && doc.linked?.id === link.id) })
  }
  result.push({ heading: '## 本机', docs: docs.filter((doc) => doc.local) })
  return result
}

const linkedHeading = '## 引用项目（单向只读）'
function indexLayout(name: string, sections: Scope[], selected: Set<DocumentGroup>, concise = false) {
  const blocks: NavigationRow[] = [{ line: `# ${boundedLabel(name, 160)}` }]
  const entries: Entry[] = []
  let linked = false
  for (const scope of sections) {
    const global = scope.heading === '## 全局'
    const inline = scope.docs.filter((doc) => selected.has(doc))
    const external = scope.docs.filter((doc) => !selected.has(doc))
    const reference = scope.heading.startsWith('### ')
    if (!inline.length && !external.length) continue
    if (reference && !linked) {
      blocks.push({ line: linkedHeading })
      linked = true
    }
    blocks.push({ line: scope.heading })
    if (global) blocks.push({ line: globalNote })
    const simpleGlobal = global && inline.length === 1 && !inline[0].classify && inline[0].entries.every(shortEntry)
    for (const doc of inline) {
      const rows = doc.entries
      if (!reference && !simpleGlobal) {
        const title = doc.classify ? `专题 · ${doc.title}` : doc.title
        blocks.push({ line: `### ${markdownLabel(title)}` })
      }
      if (reference) blocks.push({ line: `**${doc.classify ? '专题 · ' : ''}${markdownLabel(doc.title)}**` })
      blocks.push({ line: entryBlocks(rows).join('\n\n') })
      entries.push(...presentedEntries(rows, doc.linked))
    }
    if (external.length && inline.length && !reference) blocks.push({ line: '### 更多文档' })
    let topics = false
    for (const doc of external) {
      if (!inline.length && !reference && doc.classify && !doc.local && !topics) {
        blocks.push({ line: '### 专题' })
        topics = true
      }
      const label = concise && !doc.classify ? '' : ` — ${markdownLabel(doc.title)}`
      blocks.push({ line: `- ${markdownCode(doc.path)}${label}`, document: doc })
    }
  }
  return { blocks, entries }
}

function markdownIndex(blocks: NavigationRow[], tight = false) {
  let content = ''
  let previousPath = false
  for (const { line, document } of blocks) {
    if (content && !tight && !(previousPath && document)) content += '\n'
    content += line + '\n'
    previousPath = !!document
  }
  return content
}

function boundedIndex(name: string, sections: Scope[], selected: Set<DocumentGroup>,
  fits: (content: string) => boolean): { entries: Entry[]; content: string; blocks?: NavigationRow[] } | undefined {
  const layout = indexLayout(name, sections, selected)
  const { blocks, entries } = layout
  const full = markdownIndex(blocks)
  if (fits(full)) return { entries, content: full, blocks }
  if (selected.size) return undefined
  const tight = markdownIndex(blocks, true)
  if (fits(tight)) return { entries, content: tight }
  const minimal = indexLayout(name, sections, selected, true).blocks
  const concise = markdownIndex(minimal, true)
  if (fits(concise)) return { entries, content: concise }

  // The full set of paths exceeds the budget. Keep the highest priority prefix,
  // reserving the notice even when a source heading or a topic label is too long.
  const notice = '另有文档未列出，请查看投影目录。'
  const kept: NavigationRow[] = []
  let lastPath = 0
  for (const block of minimal) {
    if (!fits(markdownIndex([...kept, block, { line: notice }], true))) break
    kept.push(block)
    if (block.document) lastPath = kept.length
  }
  const prefix = kept.slice(0, lastPath || 1)
  const content = markdownIndex([...prefix, { line: notice }], true)
  return { entries, content: fits(content) ? content : fits(notice + '\n') ? notice + '\n' : '' }
}

interface ProjectionPlan {
  mode: 'compact' | 'hybrid' | 'split'
  index: Document
  external: DocumentGroup[]
  inline: DocumentGroup[]
  paths: Map<string, string[]>
  lines: number
  bytes: number
}

function grouped<T, K>(items: T[], key: (item: T) => K) {
  const groups = new Map<K, T[]>()
  for (const item of items) {
    const id = key(item)
    const bucket = groups.get(id) ?? []
    bucket.push(item)
    groups.set(id, bucket)
  }
  return groups
}

function candidateOrder(candidates: DocumentGroup[], docBytes: number) {
  const sizes = new Map(candidates.map((doc) => [doc, Buffer.byteLength(markdownDocument(doc))]))
  const eligible = candidates.filter((doc) => sizes.get(doc)! <= docBytes)
  const priority = (doc: DocumentGroup) => doc.classify ? order.length : categoryOrder(doc.entries[0].category)
  return eligible.sort((a, b) => priority(a) - priority(b)
    || sizes.get(a)! - sizes.get(b)! || compare(a.path, b.path))
}

function linkedCandidates(candidates: DocumentGroup[], docBytes: number) {
  const lists = [...grouped(candidates, (doc) => doc.linked!.id).values()].map((docs) => candidateOrder(docs, docBytes))
  const result: DocumentGroup[] = []
  for (let round = 0; lists.some((list) => list.length > round); round++) {
    for (const list of lists) if (list[round]) result.push(list[round])
  }
  return result
}

function projectionPlan(db: DB, ctx: DocumentContext, machineId: string, includeContent: boolean,
  options: DocumentOptions = {}, change?: ProjectionChange): ProjectionPlan {
  const { projection } = ctx.snap.config
  const name = 'project' in ctx ? ctx.project.name : ctx.group.name
  const links = 'project' in ctx ? linkedSources(ctx) : []
  const docs = documentGroups(db, ctx, links, machineId, includeContent, change)
  const mcpOnly = options.mcpOnly ?? isMcpOnly(ctx)
  const maxLines = Math.min(projection.index_max_lines, indexLimit(options.maxLines, projection.index_max_lines))
  const maxBytes = Math.min(projection.index_max_bytes, indexLimit(options.maxBytes, projection.index_max_bytes))
  const paths = new Map<string, string[]>()
  const selected = new Set<DocumentGroup>()
  const loaded = new Set<string>()
  function hydrate(groups: DocumentGroup[]) {
    if (includeContent) return
    const rows = groups.flatMap(({ entries }) => entries).filter(({ id }) => !loaded.has(id))
    loadContents(db, rows, change?.entry)
    for (const row of rows) loaded.add(row.id)
  }
  const eligible = !mcpOnly && 'project' in ctx
  const sections = scopes(mcpOnly ? docs.filter((doc) => doc.topology) : docs, mcpOnly ? [] : links)
  const fits = (content: string) => lineCount(content) <= maxLines && Buffer.byteLength(content) <= maxBytes
  const layout = () => boundedIndex(name, sections, selected, fits)
  let compact = false
  if (eligible && !links.length && !docs.some((doc) => doc.topology || doc.local || doc.classify)) {
    const entries = docs.flatMap((doc) => doc.entries)
    if (entries.length && entries.length <= INLINE_MAX_ENTRIES && entries.reduce((n, row) => n + minimumBytes(row), 0) <= INLINE_MAX_BYTES) {
      hydrate(docs)
      for (const doc of docs) selected.add(doc)
      const content = layout()?.content
      compact = !!content && lineCount(content) <= INLINE_MAX_LINES && Buffer.byteLength(content) <= INLINE_MAX_BYTES
      if (!compact) selected.clear()
    }
  }
  const { inline_doc_max_entries: maxEntries, inline_doc_max_bytes: docBytes } = projection
  // Reserve space for navigation before spending the remaining budget on complete documents.
  if (eligible && !compact && maxEntries && docBytes && layout()?.blocks) {
    const candidates = docs.filter((doc) => !doc.local && !doc.topology &&
      (isGlobal(doc.entries[0]) || doc.entries.length <= maxEntries) &&
      doc.entries.reduce((n, entry) => n + minimumBytes(entry), 0) <= (isGlobal(doc.entries[0]) ? maxBytes : docBytes))
    const batches = [candidates.filter((doc) => isGlobal(doc.entries[0])),
      candidates.filter((doc) => !isGlobal(doc.entries[0]) && !doc.groupName && !doc.linked),
      candidates.filter((doc) => doc.groupName), candidates.filter((doc) => doc.linked)]
    for (const batch of batches) {
      hydrate(batch)
      const budget = batch.length && isGlobal(batch[0].entries[0]) ? maxBytes : docBytes
      const ordered = batch[0]?.linked ? linkedCandidates(batch, budget) : candidateOrder(batch, budget)
      for (const doc of ordered) {
        selected.add(doc)
        if (!layout()) selected.delete(doc)
      }
    }
  }
  const inline = docs.filter((doc) => selected.has(doc))
  const external = docs.filter((doc) => !selected.has(doc))
  const final = layout()!
  const { entries } = final
  let { content } = final
  if (mcpOnly) {
    const notice = 'MCP-only 模式：当前项目不生成本地记忆文档，请通过 MCP 工具读写与检索记忆。'
    const preview = content.replace('\n', `\n\n${notice}\n`)
    const fallback = notice + '\n'
    content = fits(preview) ? preview : fits(fallback) ? fallback : ''
  }
  if (final.blocks && !mcpOnly) {
    addTitleHints(final.blocks, maxBytes - Buffer.byteLength(content), options.purpose)
    content = markdownIndex(final.blocks)
  }
  for (const doc of docs) {
    for (const entry of doc.entries) {
      const targets = paths.get(entry.id) ?? []
      const path = selected.has(doc) ? 'index.md' : doc.path
      if (!targets.includes(path)) targets.push(path)
      paths.set(entry.id, targets)
    }
  }
  const index = { path: 'index.md', title: compact ? '核心记忆' : '知识地图', count: entries.length,
    content, entries, ...(inline.length ? { isIndex: true } : {}) }
  return { mode: compact ? 'compact' : inline.length ? 'hybrid' : 'split', index, external, inline, paths,
    lines: lineCount(content), bytes: Buffer.byteLength(content) }
}

export function buildDocuments(db: DB, ctx: DocumentContext, machine = machineSnapshot(), options: DocumentOptions = {}): Document[] {
  const plan = projectionPlan(db, ctx, machine.machine_id, true, options)
  return [plan.index, ...plan.external.map((doc) => ({
    path: doc.path, title: doc.title, count: doc.topology?.members.length ?? doc.entries.length,
    ...(doc.topology ? { kind: 'members' as const } : {}),
    content: doc.topology ? markdownMembers(doc.topology) : markdownDocument(doc),
    ...linkedMetadata(doc.linked), entries: presentedEntries(doc.entries, doc.linked),
  }))]
}

export function renderIndex(db: DB, ctx: Context, _machine?: MachineSnapshot, options: DocumentOptions = {}): string {
  const sources = linkedSources(ctx)
  const docs = documentGroups(db, ctx, sources, null, false)
  const mcpOnly = options.mcpOnly ?? isMcpOnly(ctx)
  const maxLines = Math.min(120, indexLimit(options.maxLines, 120))
  const maxBytes = Math.min(5700, indexLimit(options.maxBytes, 5700))
  const fits = (lines: string[]) => lines.length <= maxLines && markdownBytes(lines) <= maxBytes
  const lines = ['# ' + boundedLabel(ctx.project.name, 160)]
  if (mcpOnly) lines.push('', 'MCP-only 模式：请通过 MCP 工具读写与检索记忆。')
  if (!fits(lines)) return ''
  const sections = scopes(docs, sources).filter(scope => scope.docs.length)
  // Pick whole entries in priority order, then present them in index order.
  const priority = [...sections].sort((a, b) => Number(b.heading === '## 当前项目') - Number(a.heading === '## 当前项目'))
  const candidates: RoutedEntry[] = []
  const eligible = new Set<DocumentGroup>()
  let remaining = maxBytes * 2
  const collect = (scope: Scope, firstOnly: boolean) => {
    for (const doc of scope.docs) {
      if (mcpOnly || doc.linked) continue
      for (const row of doc.entries) {
        const bytes = row.contentBytes + Buffer.byteLength(row.title) + 8
        if (bytes > maxBytes || bytes > remaining || candidates.includes(row)) continue
        eligible.add(doc)
        candidates.push(row)
        remaining -= bytes
        if (firstOnly) return
      }
    }
  }
  // Give both a project exception and a global default a chance before filling the budget.
  for (const scope of priority.slice(0, 2)) collect(scope, true)
  for (const scope of priority) collect(scope, false)
  loadContents(db, candidates)
  // Reuse the index layout when every portable body fits. Linked projects stay navigation-only.
  if (!mcpOnly && docs.every(doc => eligible.has(doc)) && candidates.length === docs.reduce((n, doc) => n + doc.entries.length, 0)) {
    const complete = markdownIndex(indexLayout(ctx.project.name, sections, eligible).blocks)
    if (lineCount(complete) <= maxLines && Buffer.byteLength(complete) <= maxBytes) return complete
  }
  if (!mcpOnly) {
    const indexPath = markdownCode((options.directory ?? '.memory') + '/index.md')
    lines.push('', 'GhostMem · 如需补查未展开的内容，请查看 ' + indexPath + ' 或使用 memory_search。')
    if (!fits(lines)) return ''
  }
  const selected = new Set<RoutedEntry>()
  const bodySections = sections.map(scope => ({ ...scope, docs: scope.docs.filter(doc => eligible.has(doc)) }))
  const render = () => {
    const blocks = [...lines]
    for (const scope of bodySections) {
      const docs = scope.docs.filter(doc => doc.entries.some(row => selected.has(row)))
      if (!docs.length) continue
      blocks.push(scope.heading)
      if (scope.heading === '## 全局') blocks.push(globalNote)
      for (const doc of docs) {
        const rows = doc.entries.filter(row => selected.has(row))
        blocks.push('### ' + boundedLabel(doc.title, 96), ...entryBlocks(rows).join('\n\n').split(/\r\n?|\n/))
      }
    }
    return blocks
  }
  for (const row of candidates) {
    selected.add(row)
    if (!fits(render())) selected.delete(row)
  }
  const result = render()
  let linked = false
  for (const scope of sections) {
    const reference = scope.heading.startsWith('### ')
    const heading = [...(reference && !linked ? [linkedHeading] : []), scope.heading]
    if (scope.heading === '## 全局') heading.push(globalNote)
    const hasBody = scope.docs.some(doc => doc.entries.some(row => selected.has(row)))
    const omitted = scope.docs.filter(doc => doc.entries.some(row => !selected.has(row)))
    if (!omitted.length) continue
    const navigation = hasBody ? ['### 更多条目'] : heading
    const hints: string[] = []
    for (const doc of omitted) {
      if (!fits([...result, ...navigation, ...hints, '- x'])) break
      const label = boundedLabel(doc.title, 96)
      const titles = doc.entries.filter(row => !selected.has(row)).slice(0, 3)
        .map(({ title }) => boundedLabel(briefText(title, 32), HINT_MAX_BYTES))
      const hint = '- ' + label + '：' + titles.join('、')
      if (fits([...result, ...navigation, ...hints, hint])) hints.push(hint)
      else if (fits([...result, ...navigation, ...hints, '- ' + label])) hints.push('- ' + label)
    }
    if (!hints.length) continue
    const start = hasBody ? result.indexOf(scope.heading) : -1
    const next = hasBody ? result.findIndex((line, index) => index > start && line.startsWith('## ')) : -1
    result.splice(next < 0 ? result.length : next, 0, ...navigation, ...hints)
    if (reference) linked = true
  }
  return result.join('\n') + '\n'
}

export function renderFiles(db: DB, ctx: Context, dir: string, bindingId: string, machine: MachineSnapshot): Map<string, Buffer> {
  const [index, ...documents] = buildDocuments(db, ctx, machine, { mcpOnly: false, purpose: 'projection' })
  const files = new Map([...documents, index].map(({ path, content }) => [`${dir}/${path}`, Buffer.from(content)] as const))
  const hashes = Object.fromEntries(Array.from(files, ([path, data]) => [path, hash(data)]))
  files.set(`${dir}/.manifest.json`, Buffer.from(`${JSON.stringify({ version: 1, binding_id: bindingId, files: hashes }, null, 2)}\n`))
  return files
}
