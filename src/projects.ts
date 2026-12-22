import { realpathSync, statSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  type Config,
  type Project,
  type Binding,
  type ConfigSnapshot,
  editConfig,
  resolveContext,
  snapshot,
} from './config.js'
import { coordinated, identities, transaction, type DB } from './db.js'
import { sync } from './projection.js'
import { uuid } from './util.js'

export function find<T extends { id: string; name: string }>(
  items: T[],
  key: string,
): T {
  const hit = items.find((p) => p.id === key || p.name === key)
  if (!hit) throw Error(`unknown identity: ${key}`)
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
export function change<T>(db: DB, fn: (c: Config) => T) {
  const result = coordinated(() => {
    const result = editConfig(fn),
      snap = snapshot()
    transaction(db, () => {
      if (snapshot().hash !== snap.hash)
        throw Error('config conflict while recording identities')
      identities(db, snap)
    })
    return result
  })
  sync(db)
  return result
}
export function link(
  db: DB,
  path: string,
  opts: {
    project?: string
    mode?: Binding['git_mode']
    projectionDir?: string
  },
) {
  path = realpathSync(resolve(path))
  if (path === '/' || !statSync(path).isDirectory())
    throw Error('expected a project directory')
  return change(db, (c) => {
    const hit = resolveContext(path, { config: c, hash: '', mtimeMs: 0 })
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
    if (!project) {
      const name = opts.project ?? basename(path)
      if (c.projects.some((p) => p.name === name))
        throw Error(
          'name already registered, specify --project to reuse or choose another name',
        )
      project = { id: uuid(), name, groups: [], bindings: [] }
      c.projects.push(project)
    }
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
  })
}
export function unlink(db: DB, path: string) {
  try {
    path = realpathSync(path)
  } catch {
    path = resolve(path)
  }
  return change(db, (c) => {
    for (const p of c.projects) {
      const i = p.bindings.findIndex((b) => b.path === path)
      if (i >= 0) return p.bindings.splice(i, 1)[0]
    }
    throw Error('no explicit binding for path')
  })
}
export function group(
  db: DB,
  action: string,
  key: string,
  opts: { project?: string; cwd?: string; slug?: string },
  newName?: string,
) {
  return change(db, (c) => {
    if (action === 'create') {
      const id = uuid(),
        slug =
          opts.slug ??
          (key
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^[^a-z0-9]+/, '')
            .slice(0, 64) ||
            'group-' + id.slice(-12))
      const g = { id, name: key, slug }
      c.groups.push(g)
      return g
    }
    const g = find(c.groups, key)
    if (action === 'rename') {
      g.name = newName!
      if (opts.slug) g.slug = opts.slug
    } else if (action === 'delete') {
      c.groups = c.groups.filter((x) => x !== g)
      for (const p of c.projects) p.groups = p.groups.filter((i) => i !== g.id)
    } else {
      const p = current({ config: c, hash: '', mtimeMs: 0 }, opts)
      if (action === 'remove') p.groups = p.groups.filter((i) => i !== g.id)
      else if (!p.groups.includes(g.id)) p.groups.push(g.id)
      return p
    }
    return g
  })
}
