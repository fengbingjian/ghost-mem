import { execFileSync } from 'node:child_process'
import { realpathSync, readFileSync, existsSync, statSync } from 'node:fs'
import { isAbsolute, resolve, dirname, join } from 'node:path'
import { parseDocument, isMap, isSeq, type Document } from 'yaml'
import { z } from 'zod'
import { home, hash, atomic, fault } from './util.js'

export const coreApprovalModes = ['agent', 'all', 'preferences', 'none'] as const
export const instructionLanguages = ['en', 'zh'] as const
export type InstructionLanguage = (typeof instructionLanguages)[number]
export const id = z.uuidv7(),
  name = z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}]+$/u)
export const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
const description = z.string().max(1000).default('')
const binding = z
  .object({
    id,
    path: z.string().refine((p) => isAbsolute(p) && !p.includes('\0')),
    projection_dir: z
      .string()
      .regex(/^\.?[a-z0-9][a-z0-9_-]{0,63}$/)
      .refine((x) => !['.git', '.ignore', '.rgignore'].includes(x))
      .default('.memory'),
    git_mode: z.enum(['full', 'projection-only', 'mcp-only']).default('full'),
  })
  .strict()
export const projectionSchema = z.strictObject({
  index_max_lines: z.int().min(40).max(500).default(200),
  index_max_bytes: z.int().min(2048).max(32768).default(12288),
  inline_doc_max_entries: z.int().min(0).max(20).default(6),
  inline_doc_max_bytes: z.int().min(0).max(8192).default(3072),
})

export const agentProviders = ['pi', 'claude', 'codex', 'opencode', 'gemini'] as const
export const automationSettings = {
  background_agent: z.strictObject({
    provider: z.enum(['auto', ...agentProviders]).default('auto'),
    model: z.string().regex(/^(?!-)[A-Za-z0-9._:/@#-]{0,200}$/).default(''),
    timeout_seconds: z.int().min(30).max(3600).default(600),
  }),
  imports: z.strictObject({
    default_directory: z.string().refine((path) => !path || (
      isAbsolute(path) && !/\p{Cc}/u.test(path) && resolve(path) !== '/' && resolve(path) !== home
    ), 'Invalid imports.default_directory').default(''),
  }),
  maintenance: z.strictObject({
    enabled: z.boolean().default(false),
    interval_hours: z.int().min(1).max(720).default(168),
    scope_mode: z.enum(['all', 'selected']).default('all'),
    project_ids: z.array(id).default([]),
    group_ids: z.array(id).default([]),
  }),
}

export function importDirectory(value: string) {
  const path = automationSettings.imports.shape.default_directory.parse(value)
  if (!path) return ''
  const directory = realpathSync(path)
  if (!statSync(directory).isDirectory() || directory === '/' || directory === canonical(home))
    throw Error('Invalid imports.default_directory')
  return automationSettings.imports.shape.default_directory.parse(directory)
}

const schema = z
  .object({
    workspace: z.object({ id: slug.default('default'), name: name.default('default') }).strict().prefault({}),
    projects: z
      .array(
        z
          .object({
            id,
            name,
            description,
            groups: z.array(id).default([]),
            templates: z.array(id).default([]),
            linked_projects: z.array(id).default([]),
            bindings: z.array(binding).default([]),
            repo_identity: z.string().min(1).max(240).optional(),
            auto_registered: z.boolean().optional(),
          })
          .strict(),
      )
      .default([]),
    groups: z.array(z.object({ id, name, slug, description, templates: z.array(id).default([]) }).strict()).default([]),
    templates: z.array(z.object({ id, name, slug, description: z.string().max(400).default('') }).strict()).default([]),
    scopes: z
      .object({
        templates: z.array(id).default([]),
        allow_global_read: z.boolean().default(true),
        core_approval: z.enum(coreApprovalModes).default('agent'),
      })
      .strict()
      .prefault({}),
    integration: z
      .object({
        instruction_mode: z.enum(['global', 'project']).default('global'),
        instruction_language: z.enum(instructionLanguages).default('en'),
        auto_register: z.boolean().default(true),
        auto_register_mode: z.enum(['full', 'mcp-only']).default('full'),
      })
      .strict()
      .prefault({}),
    hooks: z
      .object({
        enabled: z.boolean().default(true),
        agents: z
          .object({
            'claude-code': z.boolean().default(true),
            'gemini-cli': z.boolean().default(true),
            'codex-cli': z.boolean().default(true),
            zcode: z.boolean().default(true),
            opencode: z.boolean().default(true),
            pi: z.boolean().default(true),
            'deepseek-harness': z.boolean().default(true),
            antigravity: z.boolean().default(true),
            cursor: z.boolean().default(true),
            vscode: z.boolean().default(true),
          })
          .strict()
          .prefault({}),
      })
      .strict()
      .prefault({}),
    projection: projectionSchema.prefault({}),
    background_agent: automationSettings.background_agent.prefault({}),
    imports: automationSettings.imports.prefault({}),
    maintenance: automationSettings.maintenance.prefault({}),
    daemon: z
      .object({ retention_days: z.int().positive().default(30) })
      .strict()
      .prefault({}),
    extraction: z
      .object({ enabled: z.boolean().default(true) })
      .strict()
      .prefault({}),
    ui: z
      .object({ auth: z.boolean().default(true) })
      .strict()
      .prefault({}),
  })
  .strict()
export type Config = z.infer<typeof schema>
export type IntegrationMode = Config['integration']['instruction_mode']
export type Project = Config['projects'][number]
export type Binding = Project['bindings'][number]
export type Group = Config['groups'][number]
export type Template = Config['templates'][number]
export type HookAgent = keyof Config['hooks']['agents']
export const hookAgents = Object.keys(schema.shape.hooks.unwrap().shape.agents.unwrap().shape) as HookAgent[]
export type ConfigSnapshot = { hash: string; config: Config }
export const defaultConfig = () => schema.parse({})
export const configPath = join(home, 'config.yaml')
function canonical(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}
function unique(values: string[]) {
  if (new Set(values).size !== values.length)
    throw Error('duplicate name, slug, identity or binding')
}
function validate(raw: unknown) {
  const c = schema.parse(raw)
  const bs = c.projects.flatMap((p) => p.bindings)
  unique([...c.groups, ...c.projects, ...c.templates, ...bs].map((x) => x.id))
  unique(bs.map((b) => canonical(b.path)))
  unique(c.groups.map((g) => g.slug))
  unique(c.groups.flatMap((g) => [g.name, g.id]))
  unique(c.projects.flatMap((p) => [p.name, p.id]))
  unique(c.templates.map((t) => t.slug))
  unique(c.templates.flatMap((t) => [t.name, t.id]))
  const templateIds = new Set(c.templates.map((t) => t.id))
  for (const scope of [c.scopes, ...c.groups, ...c.projects]) {
    unique(scope.templates)
    if (scope.templates.some((templateId) => !templateIds.has(templateId)))
      throw Error('unknown template reference')
  }
  const projectIds = new Set(c.projects.map((p) => p.id))
  const { scope_mode, project_ids, group_ids } = c.maintenance
  const selected = [...project_ids, ...group_ids]
  unique(selected)
  if ((scope_mode === 'selected') !== (selected.length > 0))
    throw Error('Invalid maintenance scope selection')
  if (project_ids.some((id) => !projectIds.has(id)) || group_ids.some((id) => !c.groups.some((g) => g.id === id)))
    throw Error('Unknown maintenance scope')
  for (const p of c.projects) {
    const links = new Set<string>()
    for (const target of p.linked_projects) {
      if (target === p.id) throw Error(`project ${p.name} cannot link to itself`)
      if (!projectIds.has(target)) throw Error(`unknown linked project ${target} in ${p.name}`)
      if (links.has(target)) throw Error(`duplicate linked project ${target} in ${p.name}`)
      links.add(target)
    }
    unique(p.groups)
    if (p.groups.some((i) => !c.groups.some((g) => g.id === i)))
      throw Error(`unknown group in ${p.name}`)
  }
  return c
}
function load() {
  try {
    const raw = readFileSync(configPath, 'utf8'),
      doc = parseDocument(raw)
    if (doc.errors.length) throw doc.errors[0]
    return {
      doc,
      snap: {
        hash: hash(raw),
        config: validate(doc.toJS()),
      },
    }
  } catch (e) {
    throw Error(`config-invalid: ${e}`)
  }
}
export function snapshot(): ConfigSnapshot {
  return load().snap
}
// Keep unchanged scalar nodes, mapping order and comments, including inside sequences.
function patch(doc: Document, path: (string | number)[], a: any, b: any) {
  if (JSON.stringify(a) === JSON.stringify(b)) return
  const node = doc.getIn(path, true)
  if (isMap(node)) {
    for (const k of Object.keys(b)) patch(doc, [...path, k], a[k], b[k])
    return
  }
  if (isSeq(node)) {
    if (path[0] === 'maintenance') {
      doc.setIn(path, doc.createNode(b))
      return
    }
    const key = (x: any) => x.id ?? x
    const keys = b.map(key)
    for (let i = a.length - 1; i >= 0; i--)
      if (!keys.includes(key(a[i]))) node.delete(i)
    b.forEach((x: any, i: number) => {
      const old = a.find((y: any) => key(y) === key(x))
      if (old === undefined) node.add(doc.createNode(x))
      else patch(doc, [...path, i], old, x)
    })
    return
  }
  doc.setIn(path, doc.createNode(b))
}
// Caller owns coordination.db. No config writer runs inside a memory transaction.
export function prepareConfigEdit<T>(fn: (config: Config) => T, expectedHash?: string) {
  const { doc, snap } = load()
  if (expectedHash !== undefined && expectedHash !== snap.hash)
    throw Object.assign(Error('config conflict: stale expectedConfigHash'), { code: 'CONFLICT' })
  const
    copy = structuredClone(snap.config),
    result = fn(copy)
  const next = validate(copy)
  patch(doc, [], snap.config, next)
  const data = doc.toString({ lineWidth: 0 })
  if (
    JSON.stringify(validate(parseDocument(data).toJS())) !==
    JSON.stringify(next)
  )
    throw Error('YAML patch verification failed')
  return { snap, next, data, result }
}

export function editConfig<T>(fn: (config: Config) => T, beforePublish?: (result: T) => void, expectedHash?: string): T {
  const { snap, data, result } = prepareConfigEdit(fn, expectedHash)
  atomic(configPath, data, 0o600, () => {
    fault('config-before-rename')
    if (hash(readFileSync(configPath)) !== snap.hash)
      throw Error('config conflict: edited externally')
    beforePublish?.(result)
    if (beforePublish && hash(readFileSync(configPath)) !== snap.hash)
      throw Error('config conflict: edited externally')
  })
  return result
}
export function groupMembers(config: Config, groupId: string, currentProjectId?: string): Project[] {
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
  return config.projects.filter((project) => project.groups.includes(groupId))
    .sort((a, b) => Number(b.id === currentProjectId) - Number(a.id === currentProjectId)
      || compare(a.name, b.name) || compare(a.id, b.id))
}

export function directLinkedProjects({ config }: ConfigSnapshot, project: Project): Project[] {
  const links = new Set(config.projects.find(({ id }) => id === project.id)?.linked_projects)
  return config.projects.filter(({ id }) => links.has(id)).sort((a, b) => a.id.localeCompare(b.id))
}

export function incomingLinkedProjects(config: Config, project: Project): Project[] {
  return config.projects.filter(({ linked_projects }) => linked_projects.includes(project.id))
    .sort((a, b) => a.id.localeCompare(b.id))
}

export function effectiveTemplateIds({ config }: ConfigSnapshot, project: Project): Set<string> {
  return new Set([
    ...project.templates,
    ...config.groups.filter((group) => project.groups.includes(group.id)).flatMap((group) => group.templates),
    ...(config.scopes.allow_global_read ? config.scopes.templates : []),
  ])
}
export function validateRepoIdentity(value: string): boolean {
  if (value.length > 240 || value !== value.toLowerCase() || /[\s\\@?#\p{Cc}]/u.test(value)) return false
  const match = /^(?:[a-z\d](?:[a-z\d.-]*[a-z\d])?|\[[\da-f:.]+\])(?::([1-9]\d{0,4}))?\/(.+)$/.exec(value)
  if (!match || (match[1] && Number(match[1]) > 65535) || (value.startsWith('[') && !URL.canParse(`ssh://${value}`))) return false
  const path = match[2]
  if (path.endsWith('.git')) return false
  return path.split('/').every((segment) => {
    if (!segment) return false
    try {
      const decoded = decodeURIComponent(segment)
      return decoded !== '.' && decoded !== '..' && !/[\/\\?#@%\p{Cc}]/u.test(decoded)
    } catch { return false }
  })
}

export function normalizeGitRemote(raw: string): string | undefined {
  const remote = raw.trim()
  if (/[\s\\\p{Cc}]/u.test(remote)) return
  try {
    let url: URL
    if (/^(?:https?|ssh|git):\/\/[^/]/i.test(remote)) {
      url = new URL(remote)
    } else {
      if (remote.includes('://')) return
      // SCP-style remotes have a host before the first path separator.
      const scp = /^(?:([^/@:]+)@)?(\[[\da-f:.]+\]|[\w.-]+):([^/][^:]*|\/[^:]*)$/i.exec(remote)
      if (!scp || (!scp[1] && !/[.\[]/.test(scp[2]) && scp[2] !== 'localhost')) return
      url = new URL(`ssh://${scp[2]}/${scp[3].replace(/^\/+/, '')}`)
    }
    if (!/^(?:[a-z\d](?:[a-z\d.-]*[a-z\d])?|\[[\da-f:.]+\])$/i.test(url.hostname)) return
    if (/%(?![\da-f]{2})/i.test(url.pathname)) return
    const path = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').replace(/\/+$/, '')
    if (!path) return
    const port = (url.protocol === 'ssh:' && url.port === '22') ||
      (url.protocol === 'git:' && url.port === '9418') ? '' : url.port
    const identity = `${url.hostname}${port ? `:${port}` : ''}/${path}`.toLowerCase()
    return validateRepoIdentity(identity) ? identity : undefined
  } catch {
    return undefined
  }
}

function git(path: string, args: string[], deadline: number): string {
  return execFileSync('git', ['-C', path, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
    timeout: Math.max(1, Math.min(deadline - Date.now(), 1500)),
  })
}

export function gitRemoteIdentity(repoTop: string, deadline = Infinity): string | undefined {
  if (Date.now() >= deadline) return
  try {
    return normalizeGitRemote(git(repoTop, ['remote', 'get-url', 'origin'], deadline))
  } catch {
    return undefined
  }
}

export function gitInfo(path: string, deadline = Infinity) {
  if (Date.now() >= deadline) throw Error('Git context resolution timed out')
  try {
    const [top, common] = git(
      path,
      ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir'],
      deadline,
    )
      .trimEnd()
      .split('\n')
    return { top: realpathSync(top), common: realpathSync(common) }
  } catch {
    for (let p = resolve(path); ; p = dirname(p)) {
      if (existsSync(join(p, '.git'))) throw Error('cannot verify Git boundary')
      if (p === dirname(p)) break
    }
    return undefined
  }
}
export function resolveContext(
  cwd: string,
  snap: ConfigSnapshot,
  deadline = Infinity,
) {
  const real = realpathSync(resolve(cwd)),
    git = gitInfo(real, deadline)
  const matches: { project: Project; binding: Binding; len: number }[] = [],
    inherited: typeof matches = [],
    others: typeof matches = []
  for (const project of snap.config.projects)
    for (const binding of project.bindings) {
      let path: string
      try {
        path = realpathSync(binding.path)
      } catch {
        continue
      }
      const item = { project, binding, len: path.length }
      if (
        (real === path || real.startsWith(path + '/')) &&
        (!git || path === git.top || path.startsWith(git.top + '/'))
      )
        matches.push(item)
      else if (git) others.push(item)
    }
  const direct = matches.sort((a, b) => b.len - a.len)[0]
  // Explicit matches require only the cwd probe, even in a large registry.
  if (!direct && git)
    for (const item of others) {
      let other
      try {
        other = gitInfo(item.binding.path, deadline)
      } catch {
        if (Date.now() >= deadline)
          throw Error('Git context resolution timed out')
        continue
      }
      if (other?.common === git.common && other.top !== git.top)
        inherited.push(item)
    }
  const hit =
    direct ??
    (new Set(inherited.map((x) => x.project.id)).size === 1
      ? inherited[0]
      : undefined)
  if (!hit) return { status: 'unlinked' as const }
  return {
    status: 'linked' as const,
    project: hit.project,
    binding: hit.binding,
    bindingStatus: direct
      ? ('explicit' as const)
      : ('worktree-inherited' as const),
  }
}
