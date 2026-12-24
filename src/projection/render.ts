import { linkedCore, type Context } from '../access.js'
import { directLinkedProjects, effectiveTemplateIds, groupMembers, type ConfigSnapshot, type Project } from '../config.js'
import type { DB } from '../db.js'
import { hash, now, uuid } from '../util.js'
import { redact } from '../security/redact.js'
import { machineSnapshot, type MachineSnapshot } from '../machine.js'
import { categoryIds, categoryTitles, documentPath, coreCategory, normalizeTopic, projectLinkSlugs, topicFileSlugs, type Category } from '../taxonomy.js'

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
const categoryOrder = (category: Category) => categoryIds.indexOf(category)
const sourceOrder = (entry: RoutedEntry) => entry.global ? 1 : entry.templateId ? 2 : 0
const entryOrder = (a: RoutedEntry, b: RoutedEntry) => sourceOrder(a) - sourceOrder(b)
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

function routedEntries(db: DB, ctx: DocumentContext, targets: Destination[], machineId: string, includeContent: boolean, change?: ProjectionChange) {
  const templates = new Map(ctx.snap.config.templates.map(({ id, name }) => [id, name]))
  const templateIds = [...new Set(targets.flatMap((target) => [...target.templateIds]))].filter((id) => templates.has(id))
  const includeGlobal = targets.some(({ role }) => role === 'own') && ctx.snap.config.scopes.allow_global_read
  // Filter scope and machine before reading any rows into document groups or counts.
  // Match String.trim() for large bodies whose surrounding whitespace can be dropped.
  const whitespace = 'char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)'
  const body = includeContent ? 'content' : `'' AS content, length(CAST(content AS BLOB)) AS contentBytes,
    length(CAST(trim(content, ${whitespace}) AS BLOB)) AS trimmedBytes`
  const rows = db.prepare(`SELECT id, title, summary, ${body}, category, topic, scope_type, scope_id, locality, created_at
    FROM memories m WHERE tier='core' AND status='active' AND (locality='portable' OR (locality='machine' AND machine_id=?))
    AND ((scope_type='project' AND scope_id=?)
      OR (${linkedCore} AND scope_id IN (SELECT value FROM json_each(?)))
      OR (scope_type='group' AND scope_id IN (SELECT value FROM json_each(?)))
      OR (scope_type='template' AND scope_id IN (SELECT value FROM json_each(?)))
      OR (scope_type='global' AND ?))`)
    .all(machineId, targets.find(({ role }) => role === 'own')?.scopeId ?? null,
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

function documentGroups(db: DB, ctx: DocumentContext, links: LinkedSource[], machineId: string, includeContent: boolean, change?: ProjectionChange): DocumentGroup[] {
  const result: DocumentGroup[] = []
  const currentProjectId = 'project' in ctx ? ctx.project.id : undefined
  for (const { target, rows } of routedEntries(db, ctx, destinations(ctx, links), machineId, includeContent, change)) {
    const { group, groupSlug, linked } = target
    if (group) {
      result.push({
        path: `groups/${group.slug}/members.md`,
        title: `${group.name} · 分组成员与关系`,
        entries: [], classify: false, local: false,
        topology: { group, members: groupMembers(ctx.snap.config, group.id, currentProjectId), currentProjectId },
      })
    }
    const slugs = topicFileSlugs(rows.flatMap(({ locality, topic }) => locality === 'portable' && topic ? [topic] : []))
    const docs = new Map<string, DocumentGroup>()
    rows.sort(entryOrder)
    for (const row of rows) {
      const local = row.locality === 'machine'
      const path = documentPath({ ...row, groupSlug, linkSlug: linked?.slug, slug: row.topic ? slugs.get(row.topic) : undefined })
      let doc = docs.get(path)
      if (!doc) {
        const title = local ? `${target.name} · 本机记忆` : row.topic ?? categoryTitles[row.category]
        doc = { path, title, entries: [], classify: local || !!row.topic, local, linked, groupName: group?.name }
        docs.set(path, doc)
      }
      doc.entries.push(row)
    }
    result.push(...[...docs.values()].sort((a, b) => Number(a.local) - Number(b.local)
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

function markdownEntry({ title, content }: Entry, level: number): string {
  const prefix = '#'.repeat(level)
  const heading = markdownLabel(title.trim())
  const body = content.trim()
  const short = [...body].length <= 240 && !/[\r\n]/.test(body)
    && !/^(?:[>#]|`{3}|~{3}|[-+*]\s|\d+[.)]\s)|^ {4}/m.test(content)
  const same = body === title.trim()
  if (short) return same ? `- ${heading}` : `- **${heading}** — ${body}`
  if (same && !/[\r\n]/.test(body)) return `${prefix} ${heading}`
  return `${prefix} ${heading}\n\n${content.trimEnd()}`
}

function markdownDocument({ title, classify, local, entries, linked }: DocumentGroup, level = 1): string {
  const headingPrefix = '#'.repeat(level)
  const blocks = [`${headingPrefix} ${markdownLabel(title)}`]
  if (linked) blocks.push(`> 来自项目 ${markdownLabel(linked.name)} · 单向只读引用（内容变更请在来源项目中进行）`)
  let classification = ''
  let templateId: string | undefined
  let previousWasBullet = false
  for (const entry of entries) {
    const globalPreference = entry.global && !local && entry.category === 'preferences' && !entry.topic
    const classificationKey = entry.global && !local
      ? (globalPreference ? 'global-preferences' : 'global') : `${entry.global}/${entry.category}/${local ? entry.topic ?? '' : ''}`
    if ((classify || entry.global) && classificationKey !== classification) {
      classification = classificationKey
      templateId = undefined
      previousWasBullet = false
      const subtitle = local && entry.topic ? ` · ${markdownLabel(entry.topic)}` : ''
      const heading = entry.global
        ? local ? `全局本机记忆 · ${categoryTitles[entry.category]}`
          : globalPreference ? '全局偏好' : '全局记忆'
        : categoryTitles[entry.category]
      blocks.push(`${headingPrefix}# ${heading}${subtitle}`)
    }
    if (entry.templateId !== templateId) {
      templateId = entry.templateId
      previousWasBullet = false
      if (entry.templateName)
        blocks.push(`${headingPrefix}# 来自${entry.globalTemplate ? '全局' : ''}公共模板 · ${markdownLabel(entry.templateName)}`)
    }
    const text = markdownEntry(entry, level + 2)
    const bullet = text.startsWith('- ')
    if (bullet && previousWasBullet) blocks[blocks.length - 1] += `\n${text}`
    else blocks.push(text)
    previousWasBullet = bullet
  }
  return `${blocks.join('\n\n')}\n`
}

function linkedMetadata(linked: LinkedSource | undefined) {
  return linked ? { access_via: 'linked' as const, linked_from_project_id: linked.id,
    linked_from_project_name: linked.name, read_only: true as const } : {}
}

function presentedEntries(entries: RoutedEntry[], linked?: LinkedSource): Entry[] {
  return entries.map(({ id, title, content, category, topic, templateName, global }) =>
    ({ id, title, content, category, topic, templateName, ...(global ? { global } : {}), ...linkedMetadata(linked) }))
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

type Fits = (lines: string[]) => boolean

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

const omittedDocuments = (count: number) => `另有 ${count} 份文档未列出，完整目录请查看投影目录。`

function navigationRows(docs: DocumentGroup[], fits: Fits, paths = docs.map((doc) => `- ${markdownCode(doc.path)}`)): NavigationRow[] {
  for (const shorten of [false, true]) {
    const rows = docs.map((document, index) => {
      const title = shorten ? boundedLabel(briefText(document.title, 24), 72) : markdownLabel(document.title)
      const count = document.topology ? `${document.topology.members.length} 个项目` : `${document.entries.length} 条`
      return { line: `${paths[index]} — ${title} · ${count}`, document }
    })
    if (fits(rows.map(({ line }) => line))) return rows
  }
  if (fits(paths)) return paths.map((line) => ({ line }))

  const listed: string[] = []
  for (const path of paths) {
    if (!fits([...listed, path, omittedDocuments(paths.length - listed.length - 1)])) break
    listed.push(path)
  }
  const omitted = omittedDocuments(paths.length - listed.length)
  if (fits([...listed, omitted])) listed.push(omitted)
  return listed.map((line) => ({ line }))
}

function relationLines(directories: DocumentGroup[], fits: Fits): string[] {
  const lines: string[] = []
  for (const { topology } of directories) {
    if (!topology) continue
    const groupDesc = briefText(topology.group.description, 90)
    const groupLine = groupDesc
      ? `- **${markdownLabel(topology.group.name)}**：${markdownLabel(groupDesc)}`
      : `- **${markdownLabel(topology.group.name)}**（${topology.members.length} 个项目）`
    const heading = lines.length ? [groupLine] : ['', '## 分组成员关系', groupLine]
    if (!fits([...lines, ...heading])) break
    lines.push(...heading)
    for (const member of topology.members) {
      const current = member.id === topology.currentProjectId ? '（当前项目）' : ''
      const paths = member.bindings.map(({ path }) => path).sort()
      const location = paths.length
        ? markdownCode(paths[0])
        : member.repo_identity ? markdownCode(member.repo_identity) : '未绑定本地目录'
      const role = briefText(member.description, 60)
      const line = `  - **${markdownLabel(member.name)}**${current} — ${location}${role ? ` · ${markdownLabel(role)}` : ''}`
      if (!fits([...lines, line])) break
      lines.push(line)
    }
  }
  return lines
}

function summaryLines(docs: DocumentGroup[], fits: Fits): string[] {
  const byScope = Array.from({ length: 3 }, () => ({ preferences: [] as RoutedEntry[], other: [] as RoutedEntry[] }))
  for (const doc of docs) {
    const represented = new Set<number>()
    for (const entry of doc.entries) {
      if (entry.locality !== 'portable' || entry.templateId) continue
      const scope = doc.path.startsWith('groups/') ? 2 : entry.global ? 1 : 0
      if (entry.category === 'preferences') byScope[scope].preferences.push(entry)
      else if (!represented.has(scope)) {
        byScope[scope].other.push(entry)
        represented.add(scope)
      }
    }
  }
  const lines: string[] = []
  for (const entry of byScope.flatMap(({ preferences, other }) => [...preferences, ...other]).slice(0, 3)) {
    const summary = `- ${markdownLabel([...(entry.summary.trim() || entry.title.trim())].slice(0, 120).join(''))}`
    const next = lines.length ? [summary] : ['', '## 核心摘要', summary]
    if (fits([...lines, ...next])) lines.push(...next)
  }
  return lines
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
    return candidates.length ? [{ row, base: row.line, candidates, shown: [] as string[], next: 0 }] : []
  })
  if (!pending.length) return remainingBytes
  type Hint = (typeof pending)[number]
  const format = (hint: Hint, label: string) => {
    const omitted = hint.shown.length + 1 < hint.candidates.length && !label.endsWith('…') ? '…' : ''
    return `${hint.base}（${[...hint.shown, label].join('、')}${omitted}）`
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

function linkedNavigation(links: LinkedSource[], docs: DocumentGroup[], mcpOnly: boolean, fits: Fits, minimalOnly = false): string[] {
  if (!links.length) return []
  const heading = ['', '## 引用项目（单向只读）']
  if (!fits(heading)) return []
  const entries = new Map<string, RoutedEntry[]>()
  for (const doc of docs) {
    if (!doc.linked) continue
    const rows = entries.get(doc.linked.id) ?? []
    rows.push(...doc.entries)
    entries.set(doc.linked.id, rows)
  }
  const rows = links.map((source) => {
    const memories = entries.get(source.id) ?? []
    const local = memories.filter(({ locality }) => locality === 'machine').length
    const topics = new Set(memories.flatMap(({ topic }) => topic ? [topic] : [])).size
    const paths = mcpOnly ? [] : [
      ...(memories.length > local ? [markdownCode(`links/${source.slug}/`)] : []),
      ...(local ? [markdownCode(`local/links/${source.slug}.md`)] : []),
    ]
    const label = boundedLabel(source.name, 96)
    const count = `- ${label} — ${memories.length} 条核心记忆 · ${topics} 个主题 · 本机 ${local} 条`
    const description = boundedLabel(briefText(source.description, 80), 180)
    const path = paths.length ? ` · ${paths.join(' · ')}` : ''
    return { full: count + path + (description ? ` · ${description}` : ''), compact: count + path,
      minimal: `- ${label} — ${memories.length} 条${path}` }
  })
  for (const key of ['full', 'compact', 'minimal'] as const) {
    if (minimalOnly && key !== 'minimal') continue
    const lines = [...heading, ...rows.map((row) => row[key])]
    if (fits(lines)) return lines
  }
  const lines = [...heading]
  const omitted = (count: number) => `另有 ${count} 个引用项目未列出。`
  for (const [index, { minimal }] of rows.entries()) {
    if (!fits([...lines, minimal, omitted(rows.length - index - 1)])) break
    lines.push(minimal)
  }
  const remaining = rows.length - (lines.length - heading.length)
  if (remaining && fits([...lines, omitted(remaining)])) lines.push(omitted(remaining))
  return lines
}

function linkedExpanded(
  links: LinkedSource[],
  docs: DocumentGroup[],
  mcpOnly: boolean,
  maxLines: number,
  maxBytes: number,
  purpose: DocumentOptions['purpose'],
  all: DocumentGroup[],
): string[] {
  const fits: Fits = (lines) => lines.length <= maxLines && markdownBytes(lines) <= maxBytes
  const fallback = linkedNavigation(links, all, true, fits)
  if (!links.length || mcpOnly || !fallback.length) return fallback
  const heading = ['', '## 引用项目（单向只读）']
  const bySource = new Map<string, DocumentGroup[]>()
  for (const doc of docs) {
    if (!doc.linked) continue
    const list = bySource.get(doc.linked.id) ?? []
    list.push(doc)
    bySource.set(doc.linked.id, list)
  }
  const sections = links.map((source) => {
    const sourceDocs = bySource.get(source.id) ?? []
    const memories = all.filter((doc) => doc.linked?.id === source.id).flatMap((doc) => doc.entries)
    const local = memories.filter(({ locality }) => locality === 'machine').length
    const topics = new Set(memories.flatMap(({ topic }) => topic ? [topic] : [])).size
    const label = boundedLabel(source.name, 96)
    const description = boundedLabel(briefText(source.description, 80), 180)
    const summary = `${sourceDocs.length} 份独立文档 · ${memories.length} 条核心记忆 · ${topics} 个主题 · 本机 ${local} 条`
    const fullHeader = `### ${label} — ${summary}${description ? ` · ${description}` : ''}`
    const compactHeader = `### ${label} — ${summary}`
    const minimalHeader = `### ${label} — ${memories.length} 条`
    return { source, docs: sourceDocs, fullHeader, compactHeader, minimalHeader, header: fullHeader, rows: [] as NavigationRow[], next: 0, omittedLine: '' }
  })
  // Choose the richest header level that fits all linked sources.
  let headersFit = false
  for (const key of ['fullHeader', 'compactHeader', 'minimalHeader'] as const) {
    const candidate = [...heading, ...sections.map((section) => section[key])]
    if (fits(candidate)) {
      for (const section of sections) section.header = section[key]
      headersFit = true
      break
    }
  }
  if (!headersFit) return fallback

  let remainingLines = maxLines - heading.length - sections.length
  let remainingBytes = maxBytes - markdownBytes([...heading, ...sections.map((section) => section.header)])
  const docLine = (doc: DocumentGroup, shorten: boolean) => {
    const title = shorten ? boundedLabel(briefText(doc.title, 24), 72) : markdownLabel(doc.title)
    return `- ${markdownCode(doc.path)} — ${title} · ${doc.entries.length} 条`
  }
  const omittedLinked = (count: number) => `- 另有 ${count} 份引用文档未列出，详见对应链接目录。`

  // Fair round-robin allocation of linked sub-document lines across all linked sources.
  let active = sections.filter((section) => section.next < section.docs.length)
  while (active.length && remainingLines > 0 && remainingBytes > 0) {
    let added = false
    for (const section of active) {
      if (section.next >= section.docs.length) continue
      const doc = section.docs[section.next]
      const leftAfter = section.docs.length - section.next - 1
      const reserveNotice = leftAfter > 0 ? omittedLinked(leftAfter) : ''
      const noticeLines = reserveNotice ? 1 : 0
      const noticeBytes = reserveNotice ? markdownBytes([reserveNotice]) : 0
      const fullLine = docLine(doc, false)
      const shortLine = docLine(doc, true)
      const pathOnly = `- ${markdownCode(doc.path)}`
      const chosen = [fullLine, shortLine, pathOnly].find((line) =>
        1 + noticeLines <= remainingLines && markdownBytes([line]) + noticeBytes <= remainingBytes)
      if (!chosen) continue
      section.rows.push({ line: chosen, document: doc })
      section.next++
      remainingLines -= 1
      remainingBytes -= markdownBytes([chosen])
      added = true
    }
    if (!added) break
    active = sections.filter((section) => section.next < section.docs.length)
  }

  // Append explicit omission notice for any linked source whose documents could not all be listed.
  for (const section of sections) {
    const left = section.docs.length - section.next
    if (!left) continue
    const notice = omittedLinked(left)
    const noticeBytes = markdownBytes([notice])
    if (remainingLines >= 1 && remainingBytes >= noticeBytes) {
      section.omittedLine = notice
      remainingLines -= 1
      remainingBytes -= noticeBytes
    }
  }

  // Distribute remaining byte budget fairly as inline title hints across all listed linked docs.
  const allDocRows = sections.flatMap((section) => section.rows)
  if (allDocRows.length && remainingBytes > 0) {
    addTitleHints(allDocRows, remainingBytes, purpose)
  }

  // If no sub-document lines fit at all, fall back to the compact directory-path summary.
  if (!allDocRows.length && sections.some((section) => section.docs.length > 0)) return fallback

  const result = [...heading]
  for (const section of sections) {
    result.push(section.header, ...section.rows.map(({ line }) => line))
    if (section.omittedLine) result.push(section.omittedLine)
  }
  return fits(result) ? result : fallback
}

interface IndexMap {
  total: number
  paths: Map<DocumentGroup, string>
  primary: DocumentGroup[]
  directories: DocumentGroup[]
  links: string[]
}

function indexContent(name: string, all: DocumentGroup[], links: LinkedSource[], mcpOnly: boolean,
  options: DocumentOptions & { maxLines: number; maxBytes: number }, selected: Set<DocumentGroup>, map: IndexMap, preview = false): string {
  let { maxLines: remainingLines, maxBytes: remainingBytes } = options
  const inline = all.filter((doc) => selected.has(doc))
  const blocks = inlineBlocks(inline)
  const fits: Fits = (lines) => lines.length <= remainingLines && markdownBytes(lines) <= remainingBytes
  const reserve = (lines: string[]) => {
    remainingLines -= lines.length
    remainingBytes -= markdownBytes(lines)
    return lines
  }
  const primaryDocs = map.primary.filter((doc) => !selected.has(doc))
  const directories = map.directories
  const listed = mcpOnly ? directories : primaryDocs
  const primaryTotal = primaryDocs.reduce((count, doc) => count + doc.entries.length, 0)
  const total = map.total
  const mapHeading = inline.length
    ? `## 知识地图（${total} 条核心记忆 · ${inline.length} 份文档已内联 · ${all.length - inline.length} 份独立文档）`
    : `## 知识地图（${primaryDocs.length} 份文档 · ${primaryTotal} 条核心记忆）`
  const mcpNotice = 'MCP-only 模式：当前项目不生成本地记忆文档，请通过 MCP 工具读写与检索记忆。'
  const prefix = '# '
  const required = [...(mcpOnly ? [mcpNotice] : []), mapHeading]
  const spaced = [...(mcpOnly ? ['', mcpNotice] : []), '', mapHeading]
  const pathLines = listed.map((doc) => map.paths.get(doc)!)
  const details = fits([prefix, ...spaced, ...pathLines]) ? spaced : required
  const base = [prefix, ...details]
  const navigation = fits([...base, ...pathLines]) ? pathLines : listed.length ? [omittedDocuments(listed.length)] : []
  const protectedBytes = fits([...base, ...navigation]) ? markdownBytes(navigation) : 0
  const label = boundedLabel(name, Math.min(160, remainingBytes - markdownBytes(base) - protectedBytes))
  const title = label ? prefix + label : '# Memory'
  const heading = fits([title, ...details]) ? reserve([title, ...details]) : reserve(fits([title]) ? [title] : [])
  const protectedLinks = map.links
  if (inline.length) {
    const basic = navigationRows(listed, (lines) => fits([...lines, ...protectedLinks]), pathLines)
    const required = [...basic.map(({ line }) => line), ...protectedLinks]
    const requiredLines = required.length + lineCount(blocks.join('\n') + '\n')
    if (requiredLines > remainingLines || markdownBytes([...required, ...blocks]) > remainingBytes)
      return ''
    if (preview) return [...heading, ...required, ...blocks].join('\n') + '\n'
    remainingLines -= lineCount(blocks.join('\n') + '\n')
    remainingBytes -= markdownBytes(blocks)
  }
  const rows = navigationRows(listed, (lines) => fits([...lines, ...protectedLinks]), pathLines)
  reserve(rows.map(({ line }) => line))
  // Give the existing summary priority over optional relationship details when links are present.
  const summary = links.length ? reserve(summaryLines(primaryDocs, (lines) => fits([...lines, ...protectedLinks]))) : undefined
  const relations = reserve(relationLines(directories, (lines) => fits([...lines, ...protectedLinks])))
  const primarySummary = summary ?? reserve(summaryLines(primaryDocs, fits))
  const protectedLinkBytes = markdownBytes(protectedLinks)
  if (remainingBytes > protectedLinkBytes && !mcpOnly) {
    const primaryHintBudget = remainingBytes - protectedLinkBytes
    const leftover = addTitleHints(rows, primaryHintBudget, options.purpose)
    remainingBytes -= primaryHintBudget - leftover
  }
  const external = all.filter((doc) => !selected.has(doc))
  const linked = reserve(linkedExpanded(links, external, mcpOnly, remainingLines, remainingBytes, options.purpose, all))
  return [...heading, ...rows.map(({ line }) => line), ...relations, ...primarySummary, ...linked, ...blocks].map((line) => line + '\n').join('')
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

function inlineBlocks(docs: DocumentGroup[]) {
  const blocks: string[] = []
  let previous = ''
  for (const doc of docs) {
    const source = doc.linked ? `引用项目 · ${doc.linked.name}` : doc.groupName ? `分组 · ${doc.groupName}` : '当前项目'
    if (previous !== source) {
      blocks.push('', `## ${markdownLabel(source)} · 已内联全文`)
      previous = source
    }
    blocks.push('', markdownDocument(doc, 3).slice(0, -1))
  }
  return blocks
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
  const ordered = candidates.filter((doc) => sizes.get(doc)! <= docBytes)
    .sort((a, b) => sizes.get(a)! - sizes.get(b)!)
  const own = ordered.filter(({ path }) => path.startsWith('project/'))
  const groups = ordered.filter(({ groupName }) => groupName !== undefined)
  const linked = grouped(ordered.filter(({ linked }) => linked), (doc) => doc.linked!.id)
  const result = [...own.filter(({ path }) => path === 'project/preferences.md'),
    ...own.filter(({ path }) => path !== 'project/preferences.md'), ...groups]
  let round = 0
  let sources = [...linked.values()]
  while (sources.length) {
    for (const docs of sources) result.push(docs[round])
    round++
    sources = sources.filter((docs) => docs.length > round)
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
  const limits = { ...options, maxLines, maxBytes }
  const fits = (content: string) => lineCount(content) <= maxLines && Buffer.byteLength(content) <= maxBytes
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
  let compact: string | undefined
  if (eligible && !links.length && !docs.some((doc) => doc.topology || doc.local || doc.classify)) {
    const entries = docs.flatMap(({ entries }) => entries).sort(entryOrder)
    if (entries.length && entries.length <= INLINE_MAX_ENTRIES && entries.reduce((n, row) => n + minimumBytes(row), 0) <= INLINE_MAX_BYTES) {
      hydrate(docs)
      const content = markdownDocument({ path: 'index.md', title: name, classify: true, local: false, entries })
      if (fits(content) && lineCount(content) <= INLINE_MAX_LINES && Buffer.byteLength(content) <= INLINE_MAX_BYTES) {
        compact = content
        for (const doc of docs) selected.add(doc)
      }
    }
  }
  const directories = docs.filter(({ topology }) => topology)
  const primary = [...directories, ...docs.filter((doc) => !doc.linked && !doc.topology)]
  const map: IndexMap = {
    total: new Set(docs.flatMap(({ entries }) => entries.map(({ id }) => id))).size,
    primary, directories,
    paths: new Map(primary.map((doc) => [doc, `- ${markdownCode(doc.path)}`])),
    links: linkedNavigation(links, docs, true, (lines) =>
      lines.length <= maxLines / 4 && markdownBytes(lines) <= maxBytes / 4, true),
  }
  const { inline_doc_max_entries: maxEntries, inline_doc_max_bytes: docBytes } = projection
  if (eligible && !compact && maxEntries && docBytes) {
    const candidates = docs.filter((doc) => !doc.local && !doc.topology && doc.entries.length <= maxEntries &&
      doc.entries.reduce((n, entry) => n + minimumBytes(entry), 0) <= docBytes)
    const batches = [candidates.filter((doc) => !doc.groupName && !doc.linked),
      candidates.filter((doc) => doc.groupName), candidates.filter((doc) => doc.linked)]
    let usedLines = 0
    let usedBytes = 0
    for (const batch of batches) {
      if (usedLines + 3 > maxLines || usedBytes >= maxBytes) break
      hydrate(batch)
      for (const doc of candidateOrder(batch, docBytes)) {
        const block = markdownDocument(doc, 3)
        const lines = lineCount(block) + 1
        const bytes = Buffer.byteLength(block) + 1
        if (usedLines + lines > maxLines || usedBytes + bytes > maxBytes) continue
        selected.add(doc)
        const preview = indexContent(name, docs, links, false, limits, selected, map, true)
        if (preview && fits(preview)) {
          usedLines += lines
          usedBytes += bytes
        } else selected.delete(doc)
      }
    }
  }
  const inline = docs.filter((doc) => selected.has(doc))
  const external = docs.filter((doc) => !selected.has(doc))
  const content = compact ?? indexContent(name, docs, links, mcpOnly, limits, selected, map)
  if (!content || !fits(content)) throw Error('Projection index exceeds configured budget')
  const entries = compact ? presentedEntries(inline.flatMap((doc) => doc.entries).sort(entryOrder))
    : inline.flatMap((doc) => presentedEntries(doc.entries, doc.linked))
  for (const doc of docs) {
    for (const entry of doc.entries) {
      const targets = paths.get(entry.id) ?? []
      const path = selected.has(doc) ? 'index.md' : doc.path
      if (!targets.includes(path)) targets.push(path)
      paths.set(entry.id, targets)
    }
  }
  const index = { path: 'index.md', title: compact ? '核心记忆' : '知识地图', count: entries.length,
    content, entries, ...(inline.length && !compact ? { isIndex: true } : {}) }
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

export function renderIndex(db: DB, ctx: Context, machine = machineSnapshot(), options: DocumentOptions = {}): string {
  const sources = linkedSources(ctx)
  const docs = documentGroups(db, ctx, sources, machine.machine_id, false)
  const mcpOnly = options.mcpOnly ?? isMcpOnly(ctx)
  const maxLines = Math.min(120, indexLimit(options.maxLines, 120))
  const maxBytes = Math.min(5700, indexLimit(options.maxBytes, 5700))
  const fits = (lines: string[]) => lines.length <= maxLines && markdownBytes(lines) <= maxBytes
  const heading = [`# ${boundedLabel(ctx.project.name, 160)}`, '', mcpOnly
    ? 'MCP-only 模式：请通过 MCP 工具读写与检索记忆。'
    : `GhostMem · 请阅读 ${markdownCode(`${options.directory ?? '.memory'}/index.md`)} 查看知识地图与文档入口。`]
  if (!fits(heading)) return ''
  const lines = [...heading]
  const primary = docs.filter((doc) => !doc.linked && !doc.local && !doc.topology)
  const summary = summaryLines(primary, (rows) => fits([...lines, ...rows]))
  lines.push(...summary)
  const links = linkedNavigation(sources, docs, true, (rows) => fits([...lines, ...rows]))
  lines.push(...links)
  const categories = grouped(primary, (doc) => doc.groupName ?? '')
  for (const doc of docs) {
    if (doc.topology && !categories.has(doc.topology.group.name)) categories.set(doc.topology.group.name, [])
  }
  for (const [group, items] of categories) {
    const label = group ? `分组 · ${boundedLabel(group, 96)}` : '当前项目'
    const counts = grouped(items.flatMap(({ entries }) => entries), (entry) => entry.category)
    const line = counts.size ? `- ${label} · ${[...counts].map(([key, rows]) => `${categoryTitles[key]} ${rows.length} 条`).join(' · ')}` : `- ${label}`
    if (fits([...lines, line])) lines.push(line)
  }
  const hints = primary.map((document) => ({ document, line: `- ${boundedLabel(document.title, 72)}` }))
  const visible: NavigationRow[] = []
  let available = maxBytes - markdownBytes(lines)
  for (const row of hints) {
    const cost = markdownBytes([row.line])
    if (lines.length + visible.length >= maxLines || available < cost) break
    visible.push(row)
    available -= cost
  }
  addTitleHints(visible, available, 'injection')
  lines.push(...visible.map(({ line }) => line))
  return lines.join('\n') + '\n'
}

export function renderFiles(db: DB, ctx: Context, dir: string, bindingId: string, machine: MachineSnapshot): Map<string, Buffer> {
  const [index, ...documents] = buildDocuments(db, ctx, machine, { mcpOnly: false, purpose: 'projection' })
  const files = new Map([...documents, index].map(({ path, content }) => [`${dir}/${path}`, Buffer.from(content)] as const))
  const hashes = Object.fromEntries(Array.from(files, ([path, data]) => [path, hash(data)]))
  files.set(`${dir}/.manifest.json`, Buffer.from(`${JSON.stringify({ version: 1, binding_id: bindingId, files: hashes }, null, 2)}\n`))
  return files
}
