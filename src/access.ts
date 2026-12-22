import { homedir } from 'node:os'
import { realpathSync } from 'node:fs'
import {
  snapshot,
  resolveContext,
  type ConfigSnapshot,
  type Project,
} from './config.js'
export type Context = { snap: ConfigSnapshot; project: Project }
export function allowed({ snap, project }: Context, type: string, id: string) {
  const p = snap.config.projects.find((p) => p.id === project.id)
  if (!p) return false
  switch (type) {
    case 'project':
      return id === p.id
    case 'group':
      return p.groups.includes(id)
    case 'global':
      return id === 'global' && snap.config.scopes.allow_global_read
    default:
      return false
  }
}
type Options = { cwd?: string; project?: string; allowGlobalAdmin?: boolean }
export class AccessBoundary {
  private roots?: string[]
  private startup = process.cwd()
  private pins = new Map<string, string>()
  constructor(private opts: Options = {}) {
    if (!opts.cwd && !opts.project)
      this.opts = {
        ...opts,
        cwd: process.env.GHOSTMEM_CWD,
        project: process.env.GHOSTMEM_PROJECT,
      }
    // Freeze startup authority even when no tool has been called yet.
    if (!this.opts.allowGlobalAdmin && !this.opts.project) {
      try {
        this.resolve(snapshot())
      } catch {
        this.pins.set(this.opts.cwd ?? this.startup, '')
      }
    }
  }
  setRoots(paths: string[]) {
    this.roots = [...paths]
  }
  resolve(snap: ConfigSnapshot, cwd?: string): Project | undefined {
    const { project, allowGlobalAdmin } = this.opts
    const resolvePath = (path: string, startup = false) => {
      try {
        const real = realpathSync(path)
        if (startup && (real === '/' || real === realpathSync(homedir())))
          return
        const c = resolveContext(real, snap)
        if (
          c.status === 'linked' &&
          (!startup || c.bindingStatus === 'explicit')
        )
          return c
      } catch {
        return
      }
    }
    if (allowGlobalAdmin)
      return resolvePath(cwd ?? this.opts.cwd ?? this.startup)?.project
    const grants = new Map<string, Project>()
    if (project) {
      const p = snap.config.projects.find((p) => p.id === project)
      if (p) grants.set(p.id, p)
    } else {
      const startup = !this.opts.cwd && this.roots === undefined
      for (const path of this.opts.cwd
        ? [this.opts.cwd]
        : (this.roots ?? [this.startup])) {
        const p = resolvePath(path, startup)
        const pin = p
          ? [p.project.id, p.binding.id, p.bindingStatus].join('/')
          : ''
        if (!this.pins.has(path)) this.pins.set(path, pin)
        if (p && this.pins.get(path) === pin)
          grants.set(p.project.id, p.project)
      }
    }
    if (!cwd) return grants.size === 1 ? [...grants.values()][0] : undefined
    const requested = resolvePath(cwd)?.project
    if (!requested || !grants.has(requested.id))
      throw Error('Access denied: requested cwd outside authorized boundary')
    return requested
  }
}
