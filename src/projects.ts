import { automationSettings, coreApprovalModes, importDirectory, instructionLanguages } from './config.js'
import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import {
  type Config,
  type Project,
  type Binding,
  type ConfigSnapshot,
  type Template,
  directLinkedProjects,
  editConfig,
  incomingLinkedProjects,
  projectionSchema,
  gitInfo,
  gitRemoteIdentity,
  resolveContext,
  snapshot,
} from './config.js'
import { coordinated, identities, transaction, type DB } from './db.js'
import { sync } from './projection.js'
import { recoverPendingImport } from './bundle/recovery.js'
import { updateInstructionSettings } from './init.js'
import { now, uuid } from './util.js'
import { redact } from './security/redact.js'

export function find<T extends { id: string; name: string }>(
  items: T[],
  key: string,
): T {
  const hit = items.find((p) => p.id === key || p.name === key)
  if (!hit) throw Object.assign(Error(`unknown identity: ${key}`), { code: 'NOT_FOUND' })
  return hit
}
export function current(
  snap: ConfigSnapshot,
  opts: { project?: string; cwd?: string },
) {
  if (opts.project) return find(snap.config.projects, opts.project)
  const hit = resolveContext(opts.cwd ?? process.cwd(), snap)
  if (hit.status === 'unlinked')
    throw Error('unlinked directory, use ghostmem link or --project')
  return hit.project
}
export function changeDetailed<T>(db: DB, fn: (c: Config) => T, expectedConfigHash?: string, beforePublish?: (result: T) => void) {
  const committed = coordinated(() => {
    recoverPendingImport(db)
    const result = editConfig(fn, beforePublish, expectedConfigHash),
      snap = snapshot()
    transaction(db, () => {
      if (snapshot().hash !== snap.hash)
        throw Error('config conflict while recording identities')
      identities(db, snap)
    })
    return { result, configHash: snap.hash }
  })
  sync(db)
  return { ...committed, projectionConflicts: projectionConflicts(db) }
}
export function change<T>(db: DB, fn: (c: Config) => T) { return changeDetailed(db, fn).result }
type AutomationSection = keyof typeof automationSettings
type ConfigPatch = { [K in AutomationSection]?: Partial<Config[K]> } & Partial<Pick<Config, 'scopes' | 'hooks' | 'daemon' | 'extraction' | 'ui'>> & {
  projection?: Partial<Config['projection']>
  integration?: Partial<Config['integration']>
}
export function updateConfig(db: DB, patch: ConfigPatch, expectedConfigHash: string) {
  const allowed = ['scopes', 'hooks', 'daemon', 'extraction', 'ui', 'integration', 'projection', ...Object.keys(automationSettings)]
  const agentKeys = ['claude-code', 'gemini-cli', 'codex-cli'] as const
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some((key) => !allowed.includes(key as typeof allowed[number]))) throw Error('invalid structured config patch')
  const sectionObject = (value: unknown, section: string) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(`invalid structured config section: ${section}`)
    return value as Record<string, unknown>
  }
  const onlyKeys = (value: Record<string, unknown>, keys: readonly string[], section: string) => {
    if (Object.keys(value).some((key) => !keys.includes(key))) throw Error(`invalid ${section} config`)
  }
  const sections = Object.keys(automationSettings) as AutomationSection[]
  for (const section of sections) {
    if (patch[section] === undefined) continue
    const value = sectionObject(patch[section], section)
    onlyKeys(value, Object.keys(automationSettings[section].shape), section)
    if (Object.values(value).includes(undefined)) throw Error(`invalid ${section} config`)
  }
  if (patch.scopes !== undefined) {
    const value = sectionObject(patch.scopes, 'scopes')
    onlyKeys(value, ['allow_global_read', 'core_approval'], 'scopes')
    for (const [key, item] of Object.entries(value)) {
      if (key === 'core_approval') {
        if (!coreApprovalModes.some((mode) => mode === item))
          throw Error('invalid core_approval setting')
      } else if (typeof item !== 'boolean') {
        throw Error('invalid scopes config')
      }
    }
  }
  if (patch.projection !== undefined) {
    const value = sectionObject(patch.projection, 'projection')
    onlyKeys(value, Object.keys(projectionSchema.shape), 'projection')
    for (const [key, item] of Object.entries(value)) {
      const field = projectionSchema.shape[key as keyof Config['projection']]
      if (typeof item !== 'number' || !field.safeParse(item).success)
        throw Error(`invalid projection.${key} setting`)
    }
  }
  if (patch.daemon !== undefined) {
    const value = sectionObject(patch.daemon, 'daemon')
    onlyKeys(value, ['retention_days'], 'daemon')
    if (value.retention_days !== undefined && (typeof value.retention_days !== 'number' || !Number.isInteger(value.retention_days) || value.retention_days < 1)) throw Error('invalid daemon config')
  }
  if (patch.extraction !== undefined) {
    const value = sectionObject(patch.extraction, 'extraction')
    onlyKeys(value, ['enabled'], 'extraction')
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw Error('invalid extraction config')
  }
  if (patch.ui !== undefined) {
    const value = sectionObject(patch.ui, 'ui')
    onlyKeys(value, ['auth'], 'ui')
    if (value.auth !== undefined && typeof value.auth !== 'boolean') throw Error('invalid ui config')
  }
  if (patch.hooks !== undefined) {
    const value = sectionObject(patch.hooks, 'hooks')
    onlyKeys(value, ['enabled', 'agents'], 'hooks')
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw Error('invalid hooks config')
    if (value.agents !== undefined) {
      const agents = sectionObject(value.agents, 'hooks.agents')
      onlyKeys(agents, agentKeys, 'hooks.agents')
      for (const item of Object.values(agents)) if (typeof item !== 'boolean') throw Error('invalid hooks.agents config')
    }
  }
  if (patch.integration !== undefined) {
    const value = sectionObject(patch.integration, 'integration')
    onlyKeys(value, ['instruction_mode', 'instruction_language', 'auto_register', 'auto_register_mode'], 'integration')
    if (value.instruction_mode !== undefined && value.instruction_mode !== 'global' && value.instruction_mode !== 'project') throw Error('invalid instruction mode')
    if (value.instruction_language !== undefined && !instructionLanguages.some((lang) => lang === value.instruction_language)) throw Error('invalid instruction language')
    if (value.auto_register !== undefined && typeof value.auto_register !== 'boolean') throw Error('invalid auto-register setting')
    if (value.auto_register_mode !== undefined && value.auto_register_mode !== 'full' && value.auto_register_mode !== 'mcp-only') throw Error('invalid auto-register mode')
  }
  const apply = (config: Config) => {
    for (const section of sections) Object.assign(config[section], patch[section])
    if (patch.imports?.default_directory !== undefined)
      config.imports.default_directory = importDirectory(patch.imports.default_directory)
    if (patch.scopes) Object.assign(config.scopes, patch.scopes)
    if (patch.projection) Object.assign(config.projection, patch.projection)
    if (patch.daemon) Object.assign(config.daemon, patch.daemon)
    if (patch.extraction) Object.assign(config.extraction, patch.extraction)
    if (patch.ui) Object.assign(config.ui, patch.ui)
    if (patch.integration?.auto_register !== undefined)
      config.integration.auto_register = patch.integration.auto_register
    if (patch.integration?.auto_register_mode !== undefined)
      config.integration.auto_register_mode = patch.integration.auto_register_mode
    if (patch.hooks) {
      if (patch.hooks.enabled !== undefined) config.hooks.enabled = patch.hooks.enabled
      if (patch.hooks.agents) {
        for (const key of agentKeys) {
          const value = patch.hooks.agents[key]
          if (value !== undefined) config.hooks.agents[key] = value
        }
      }
    }
  }
  if (patch.integration?.instruction_mode !== undefined || patch.integration?.instruction_language !== undefined) {
    const result = updateInstructionSettings(
      db,
      { mode: patch.integration.instruction_mode, language: patch.integration.instruction_language },
      expectedConfigHash,
      apply,
    )
    sync(db)
    return { ...result, projectionConflicts: projectionConflicts(db) }
  }
  return changeDetailed(db, apply, expectedConfigHash)
}

export function syncAfterReview(db: DB) {
  let projectionError: string | undefined
  try { sync(db) } catch (error) { projectionError = redact(String(error)) }
  return { projectionConflicts: projectionConflicts(db), projectionError }
}

export function projectionConflicts(db: DB) {
  return db.prepare("SELECT binding_id,project_id,last_error,updated_at FROM projection_state WHERE status='conflict' OR (status='pending' AND last_error IS NOT NULL)").all()
}
export function linkDetailed(
  db: DB,
  path: string,
  opts: {
    project?: string
    description?: string
    mode?: Binding['git_mode']
    projectionDir?: string
    allowRoots?: string[]
    expectedConfigHash?: string
  },
) {
  path = realpathSync(resolve(path))
  if (opts.allowRoots && !opts.allowRoots.some((root) => path === root || path.startsWith(root + '/')))
    throw Error('link path is outside allowed roots')
  if (path === '/' || !statSync(path).isDirectory())
    throw Error('expected a project directory')
  return changeDetailed(db, (c) => {
    const hit = resolveContext(path, { config: c, hash: '' })
    const existing = c.projects.find((p) =>
      p.bindings.some((b) => b.path === path),
    )
    let project: Project | undefined = opts.project
      ? c.projects.find((p) => p.id === opts.project || p.name === opts.project)
      : (existing ??
        (hit.status === 'linked' && hit.bindingStatus === 'worktree-inherited'
          ? hit.project
          : undefined))
    if (existing && existing !== project)
      throw Error('already linked, unlink first')
    const git = project?.repo_identity ? undefined : gitInfo(path)
    const remoteId = git && gitRemoteIdentity(git.top)
    if (!opts.project && !project) {
      if (remoteId) {
        project = c.projects.find((p) => p.repo_identity === remoteId) ??
          c.projects.find((p) => p.bindings.some((binding) => gitRemoteIdentity(binding.path) === remoteId))
      }
      if (!project) {
        const previous = db.prepare(`SELECT project_id FROM binding_history
          WHERE canonical_root_path = ? AND removed_at IS NOT NULL ORDER BY removed_at DESC LIMIT 1`).get(path)
        project = c.projects.find((p) => p.auto_registered && p.id === previous?.project_id)
      }
    }
    if (!project) {
      const name = (opts.project ?? basename(path)).trim()
      if (c.projects.some((p) => p.name === name))
        throw Error(
          'name already registered, specify --project to reuse or choose another name',
        )
      project = { id: uuid(), name, description: '', groups: [], templates: [], linked_projects: [], bindings: [] }
      c.projects.push(project)
    }
    if (opts.description !== undefined) project.description = opts.description
    if (remoteId && !project.repo_identity) project.repo_identity = remoteId
    const b = project.bindings.find((b) => b.path === path) ?? {
      id: uuid(),
      path,
      projection_dir: '.memory',
      git_mode: 'full',
    }
    if (opts.mode) b.git_mode = opts.mode
    if (opts.projectionDir) b.projection_dir = opts.projectionDir
    if (!existing) project.bindings.push(b)
    return project
  }, opts.expectedConfigHash)
}
export function link(db: DB, path: string, opts: Parameters<typeof linkDetailed>[2]) { return linkDetailed(db, path, opts).result }
export function editProject(db: DB, projectKey: string, patch: { name?: string; description?: string }, expectedConfigHash?: string) {
  return changeDetailed(db, (config) => {
    const project = find(config.projects, projectKey)
    if (patch.name !== undefined) project.name = patch.name.trim()
    if (patch.description !== undefined) project.description = patch.description
    return project
  }, expectedConfigHash)
}

export function projectLinks(snap: ConfigSnapshot, project: Project) {
  return { outgoing: directLinkedProjects(snap, project), incoming: incomingLinkedProjects(snap.config, project) }
}

type LinkChange = { sourceKey: string; targetKey: string }

export function changeProjectLinks(db: DB, changes: LinkChange[], action: 'add' | 'remove', expectedConfigHash: string) {
  return changeDetailed(db, (config) => {
    const identity = ({ id, name }: Project) => ({ id, name })
    return changes.map(({ sourceKey, targetKey }) => {
      const source = find(config.projects, sourceKey)
      const target = find(config.projects, targetKey)
      if (source.id === target.id) throw Error(`project ${source.name} cannot link to itself`)
      const index = source.linked_projects.indexOf(target.id)
      const changed = action === 'add' ? index < 0 : index >= 0
      if (changed && action === 'add') source.linked_projects.push(target.id)
      if (changed && action === 'remove') source.linked_projects.splice(index, 1)
      return { source: identity(source), target: identity(target), changed }
    })
  }, expectedConfigHash)
}

export function deleteProject(db: DB, projectKey: string, expectedConfigHash: string) {
  return changeDetailed(db, (config) => {
    const project = find(config.projects, projectKey)
    for (const source of incomingLinkedProjects(config, project))
      source.linked_projects = source.linked_projects.filter((id) => id !== project.id)
    config.projects = config.projects.filter(({ id }) => id !== project.id)
    return { id: project.id, name: project.name }
  }, expectedConfigHash, (removed) => {
    const snap = snapshot()
    const project = find(snap.config.projects, removed.id)
    const at = now()
    transaction(db, () => {
      identities(db, snap)
      for (const binding of project.bindings) {
        let root = binding.path
        try { root = realpathSync(root) } catch { /* Keep the last-known path for an offline binding. */ }
        recordUnlink(db, binding, project.id, root, at)
      }
    })
  })
}

export function wasUnlinked(db: DB, path: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM binding_history
    WHERE canonical_root_path = ? AND removed_at IS NOT NULL LIMIT 1`).get(path))
}

function autoProjectName(projects: Project[], root: string, id: string): string {
  const names = new Set(projects.flatMap((project) => [project.name, project.id]))
  const clean = (part: string) => part.replace(/\p{Cc}/gu, '').trim()
  const base = clean(basename(root)) || 'Repository'
  const parent = clean(basename(dirname(root)))
  for (const candidate of [base, parent && `${parent}/${base}`]) {
    const name = candidate.slice(0, 120).trimEnd()
    if (name && !names.has(name)) return name
  }
  const prefix = `${base.slice(0, 100)}-${id.slice(0, 6)}`
  let name = prefix
  for (let n = 2; names.has(name); n++) name = `${prefix}-${n}`
  return name
}

export function autoRegisterProject(db: DB, rawPath: string, onBinding?: (binding: Binding) => void): Project | undefined {
  let active: Binding | undefined
  let added = false
  const project = coordinated(() => {
    recoverPendingImport(db)
    const snap = snapshot()
    if (!snap.config.integration.auto_register) return
    const forbidden = new Set(['/', homedir(), '/tmp', '/private/tmp', '/var', '/etc', '/usr', '/System', '/Applications', '/Volumes'].map((path) => {
      try { return realpathSync(path) } catch { return path }
    }))
    let root: string
    let hit: ReturnType<typeof resolveContext>
    try {
      const real = realpathSync(rawPath)
      if (forbidden.has(real) || !statSync(real).isDirectory()) return
      const git = gitInfo(real)
      if (!git || forbidden.has(git.top) || (real !== git.top && !real.startsWith(git.top + '/'))) return
      root = git.top
      hit = resolveContext(root, snap)
    } catch {
      return
    }
    if (hit.status === 'linked' && hit.bindingStatus === 'explicit') {
      active = hit.binding
      return hit.project
    }
    if (wasUnlinked(db, root)) return
    const activePaths = new Set(snap.config.projects.flatMap((project) => project.bindings.map((binding) => binding.path)))
    const removed = db.prepare(`SELECT DISTINCT canonical_root_path FROM binding_history
      WHERE removed_at IS NOT NULL AND instr(canonical_root_path, ?) = 1`).all(root + '/')
    if (removed.some(({ canonical_root_path }) => {
      const path = String(canonical_root_path)
      if (activePaths.has(path)) return false
      try { return gitInfo(path)?.top === root } catch { return true }
    })) return

    const remoteId = gitRemoteIdentity(root)
    const project = editConfig((config) => {
      const match = hit.status === 'linked'
        ? config.projects.find((candidate) => candidate.id === hit.project.id)
        : remoteId && config.projects.find((candidate) => candidate.repo_identity === remoteId)
      const id = match ? match.id : uuid()
      const project: Project = match || {
        id, name: autoProjectName(config.projects, root, id), description: '', groups: [], templates: [], linked_projects: [], bindings: [], auto_registered: true,
      }
      if (!match) config.projects.push(project)
      if (remoteId && !project.repo_identity) project.repo_identity = remoteId
      active = { id: uuid(), path: root, projection_dir: '.memory', git_mode: config.integration.auto_register_mode }
      project.bindings.push(active)
      return project
    }, undefined, snap.hash)
    const fresh = snapshot()
    transaction(db, () => {
      if (snapshot().hash !== fresh.hash) throw Error('config conflict while recording identities')
      identities(db, fresh)
    })
    added = true
    return project
  })
  if (added) sync(db)
  if (active) onBinding?.(active)
  return project
}

function removeBinding(db: DB, binding: (item: Binding) => boolean, message: string, expectedConfigHash?: string) {
  let projectId: string
  return changeDetailed(db, (config) => {
    for (const project of config.projects) {
      const index = project.bindings.findIndex(binding)
      if (index < 0) continue
      projectId = project.id
      return project.bindings.splice(index, 1)[0]
    }
    throw Error(message)
  }, expectedConfigHash, (removed) => {
    // Publish the unlink marker before the config removal while both writers hold coordination.
    const at = now()
    const snap = snapshot()
    let root = removed.path
    try { root = realpathSync(root) } catch { /* Keep the last-known path for an offline binding. */ }
    transaction(db, () => {
      identities(db, snap)
      recordUnlink(db, removed, projectId, root, at)
    })
  })
}

function recordUnlink(db: DB, binding: Binding, projectId: string, root: string, at: string) {
  db.prepare(`INSERT INTO binding_history
    (binding_id, project_id, canonical_root_path, projection_dir, cleanup_status, removed_at, updated_at)
    VALUES (?, ?, ?, ?, 'cleaned', ?, ?)
    ON CONFLICT(binding_id) DO UPDATE SET removed_at = COALESCE(removed_at, excluded.removed_at), updated_at = excluded.updated_at`
  ).run(binding.id, projectId, root, binding.projection_dir, at, at)
}

export function unlink(db: DB, path: string) {
  try {
    path = realpathSync(path)
  } catch {
    path = resolve(path)
  }
  return removeBinding(db, (binding) => binding.path === path, 'no explicit binding for path').result
}
export function unlinkBinding(db: DB, bindingId: string, expectedConfigHash?: string) {
  return removeBinding(db, (binding) => binding.id === bindingId, 'unknown binding id', expectedConfigHash)
}
export function groupDetailed(
  db: DB,
  action: string,
  key: string,
  opts: { project?: string; cwd?: string; name?: string; slug?: string; description?: string; expectedConfigHash?: string },
  newName?: string,
) {
  return changeDetailed(db, (c) => {
    if (action === 'create') {
      const id = uuid()
      const slug = opts.slug ?? identitySlug(key, `group-${id.slice(-12)}`)
      const g = { id, name: key.trim(), slug, description: opts.description ?? '', templates: [] }
      c.groups.push(g)
      return g
    }
    const g = find(c.groups, key)
    if (action === 'rename' || action === 'edit') {
      const name = newName ?? opts.name
      if (name !== undefined) g.name = name.trim()
      if (opts.slug !== undefined) g.slug = opts.slug
      if (opts.description !== undefined) g.description = opts.description
    } else if (action === 'delete') {
      c.groups = c.groups.filter((x) => x !== g)
      for (const p of c.projects) p.groups = p.groups.filter((i) => i !== g.id)
    } else {
      const p = current({ config: c, hash: '' }, opts)
      if (action === 'remove') p.groups = p.groups.filter((i) => i !== g.id)
      else if (!p.groups.includes(g.id)) p.groups.push(g.id)
      return p
    }
    return g
  }, opts.expectedConfigHash)
}
export function group(db: DB, action: string, key: string, opts: Parameters<typeof groupDetailed>[3], newName?: string) { return groupDetailed(db, action, key, opts, newName).result }

function identitySlug(name: string, fallback: string) {
  return name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64) || fallback
}

export function findTemplate({ templates }: Config, key: string): Template {
  const byId = templates.find((template) => template.id === key)
  if (byId) return byId
  const matches = templates.filter((template) => template.name === key || template.slug === key)
  if (matches.length > 1) throw Error(`ambiguous template identity: ${key}. Use the template ID.`)
  if (!matches.length) throw Error(`unknown template: ${key}`)
  return matches[0]
}

type TemplateDetails = Pick<Template, 'name' | 'slug' | 'description'>
export function newTemplate({ name, slug, description = '' }: Pick<Template, 'name'> & Partial<TemplateDetails>): Template {
  const id = uuid()
  return { id, name: name.trim(), slug: slug ?? identitySlug(name, `template-${id.slice(-12)}`), description }
}

export function createTemplate(db: DB, details: Parameters<typeof newTemplate>[0], hash?: string) {
  return changeDetailed(db, (config) => {
    const template = newTemplate(details)
    config.templates.push(template)
    return template
  }, hash)
}

export function editTemplate(db: DB, key: string, details: Partial<TemplateDetails>, hash?: string) {
  return changeDetailed(db, (config) => {
    const template = findTemplate(config, key)
    if (details.name !== undefined) template.name = details.name.trim()
    if (details.slug !== undefined) template.slug = details.slug
    if (details.description !== undefined) template.description = details.description
    return template
  }, hash)
}

export function deleteTemplate(db: DB, key: string, hash?: string) {
  return changeDetailed(db, (config) => {
    const template = findTemplate(config, key)
    config.templates = config.templates.filter(({ id }) => id !== template.id)
    for (const owner of [config.scopes, ...config.groups, ...config.projects])
      owner.templates = owner.templates.filter((id) => id !== template.id)
    return template
  }, hash)
}

export type TemplateTarget = { type: 'global' } | { type: 'group' | 'project'; key: string }
export function referenceTemplate(db: DB, key: string, target: TemplateTarget, action: 'attach' | 'detach', hash?: string) {
  return changeDetailed(db, (config) => {
    const template = findTemplate(config, key)
    const owner = target.type === 'global' ? config.scopes
      : target.type === 'group' ? find(config.groups, target.key) : find(config.projects, target.key)
    if (action === 'detach') owner.templates = owner.templates.filter((id) => id !== template.id)
    else if (!owner.templates.includes(template.id)) owner.templates.push(template.id)
    return template
  }, hash)
}
