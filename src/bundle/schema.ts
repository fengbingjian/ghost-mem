import { z } from 'zod'
import { id, name, slug, validateRepoIdentity } from '../config.js'
import { detectMachineLocal } from '../locality.js'
import { redact } from '../security/redact.js'
import { categoryIds, normalizeTopic } from '../taxonomy.js'

export const CLI_BUNDLE_LIMIT = 16 * 1024 * 1024
export const MAX_MEMORIES = 50_000
const MAX_ENTITIES = 10_000
const ids = z.array(id).max(MAX_ENTITIES).refine((values) => new Set(values).size === values.length)
const entity = { id, name, slug, description: z.string().max(1000) }
const timestamp = z.iso.datetime({ offset: false }).refine((value) => /:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) && Number.isFinite(Date.parse(value)))
function timestampAfter(a: string, b: string) {
  const difference = Date.parse(a) - Date.parse(b)
  if (difference) return difference > 0
  const fractional = (value: string) => (value.split('.')[1] ?? '').replace(/Z$/, '').replace(/0+$/, '')
  return fractional(a) > fractional(b)
}
const meaningful = (value: string) => value.trim().length > 0
const topic = z.string().transform((value, ctx) => {
  try {
    const normalized = normalizeTopic(value)
    if (normalized) return normalized
  } catch { /* report only the field */ }
  ctx.addIssue({ code: 'custom', message: 'Invalid topic' })
  return z.NEVER
})

export const PortableMemory = z.strictObject({
  id, scope_type: z.enum(['global', 'template', 'group', 'project']),
  scope_id: z.union([id, z.literal('global')]), tier: z.enum(['core', 'episodic']),
  locality: z.literal('portable'), status: z.literal('active'),
  category: z.string().max(120).refine((value) => meaningful(value) && value.trim().toLowerCase() !== 'session_summary'),
  topic: topic.nullable(), memory_kind: z.enum(['note', 'rule']),
  title: z.string().max(512).refine(meaningful), summary: z.string().max(4096),
  content: z.string().refine((value) => Buffer.byteLength(value) <= 256 * 1024 && meaningful(value)),
  tags: z.array(z.string().max(128)).max(64), created_at: timestamp, updated_at: timestamp,
})
export type PortableMemory = z.infer<typeof PortableMemory>

export const WorkspaceBundle = z.strictObject({
  bundle_version: z.literal(1), export_mode: z.literal('portable'), exported_at: timestamp,
  workspace: z.strictObject({ id: slug, name }),
  global: z.strictObject({ templates: ids }),
  templates: z.array(z.strictObject({ ...entity, description: z.string().max(400) })).max(MAX_ENTITIES),
  groups: z.array(z.strictObject({ ...entity, templates: ids })).max(MAX_ENTITIES),
  projects: z.array(z.strictObject({ id, name, description: entity.description,
    repo_identity: z.string().refine(validateRepoIdentity).optional(), groups: ids, templates: ids, linked_projects: ids,
  })).max(MAX_ENTITIES),
  memories: z.array(PortableMemory).max(MAX_MEMORIES),
}).superRefine((bundle, ctx) => {
  const issue = (...path: (number | string)[]) => ctx.addIssue({ code: 'custom', path, message: 'Invalid workspace bundle field' })
  const scopes = {
    global: new Set(['global']), template: new Set(bundle.templates.map(({ id }) => id)),
    group: new Set(bundle.groups.map(({ id }) => id)), project: new Set(bundle.projects.map(({ id }) => id)),
  }
  const entities = new Set<string>()
  for (const kind of ['templates', 'groups', 'projects'] as const) {
    bundle[kind].forEach(({ id }, index) => {
      if (entities.has(id)) issue(kind, index, 'id')
      entities.add(id)
    })
  }
  if (entities.size > MAX_ENTITIES) issue('projects')
  const templates = (values: string[]) => values.every((value) => scopes.template.has(value))
  if (!templates(bundle.global.templates)) issue('global', 'templates')
  bundle.groups.forEach((group, i) => { if (!templates(group.templates)) issue('groups', i, 'templates') })
  bundle.projects.forEach((project, i) => {
    if (!templates(project.templates)) issue('projects', i, 'templates')
    if (!project.groups.every((group) => scopes.group.has(group))) issue('projects', i, 'groups')
    if (project.linked_projects.some((target) => target === project.id || !scopes.project.has(target)))
      issue('projects', i, 'linked_projects')
  })
  const memories = new Set<string>()
  bundle.memories.forEach((memory, i) => {
    if (memories.has(memory.id)) issue('memories', i, 'id')
    memories.add(memory.id)
    if (!scopes[memory.scope_type].has(memory.scope_id)) issue('memories', i, 'scope_id')
    if (memory.tier === 'core') {
      if (!categoryIds.some((category) => category === memory.category)) issue('memories', i, 'category')
    } else {
      if (memory.scope_type !== 'project') issue('memories', i, 'tier')
      if (memory.topic !== null) issue('memories', i, 'topic')
    }
    if (timestampAfter(memory.created_at, memory.updated_at)) issue('memories', i, 'updated_at')
  })
})
export type WorkspaceBundle = z.infer<typeof WorkspaceBundle>

const homePath = /(?:^|[\s="'`([{:,])(?:\/(?:Users|home|root|mnt|run\/user)\/|~[/\\]|\$(?:HOME|\{HOME\})[/\\]|%USERPROFILE%[/\\]|\\\\[^\s\\]+\\)/iu

export function checkPortableText(bundle: WorkspaceBundle, bindingPaths: Iterable<string> = []): void {
  const known = [...new Set(bindingPaths)].filter((path) => path.length > 1)
  const check = (id: string, field: string, value?: string | null) => {
    if (!value) return
    if (redact(value) !== value || detectMachineLocal(value) || homePath.test(value) || known.some((path) => value.includes(path)))
      throw new BundleValidationError(`Non-portable text in ${id} field ${field}`)
  }
  check('workspace', 'id', bundle.workspace.id)
  check('workspace', 'name', bundle.workspace.name)
  for (const entity of [...bundle.templates, ...bundle.groups, ...bundle.projects]) {
    check(entity.id, 'name', entity.name)
    check(entity.id, 'description', entity.description)
    if ('slug' in entity) check(entity.id, 'slug', entity.slug)
    if ('repo_identity' in entity && entity.repo_identity) check(entity.id, 'repo_identity', decodeURIComponent(entity.repo_identity))
  }
  for (const memory of bundle.memories) {
    for (const field of ['category', 'topic', 'title', 'summary', 'content'] as const) check(memory.id, field, memory[field])
    for (const tag of memory.tags) check(memory.id, 'tags', tag)
  }
}

export class BundleValidationError extends Error {}

export function validateBundle(raw: unknown, bindingPaths?: Iterable<string>): WorkspaceBundle {
  const result = WorkspaceBundle.safeParse(raw)
  if (!result.success) {
    const field = result.error.issues[0]?.path.join('.')
    throw new BundleValidationError(`Invalid WorkspaceBundle${field ? ` field ${field}` : ''}`)
  }
  checkPortableText(result.data, bindingPaths)
  return result.data
}
