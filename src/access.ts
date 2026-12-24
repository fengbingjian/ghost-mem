import { homedir } from 'node:os'
import { realpathSync } from 'node:fs'
import { relative, isAbsolute, sep } from 'node:path'
import {
  snapshot,
  gitInfo,
  resolveContext,
  effectiveTemplateIds,
  type ConfigSnapshot,
  type Project,
} from './config.js'
import type { DB } from './db.js'
import { autoRegisterProject, wasUnlinked } from './projects.js'

export type ScopeContext = { snap: ConfigSnapshot; project?: Project; mcpOnly?: boolean }
export type Context = ScopeContext & { project: Project }
export function allowed({ snap, project }: ScopeContext, type: string, id: string) {
  if (!project) return false
  const p = snap.config.projects.find((p) => p.id === project.id)
  if (!p) return false
  switch (type) {
    case 'project':
      return id === p.id
    case 'group':
      return p.groups.includes(id)
    case 'global':
      return id === 'global' && snap.config.scopes.allow_global_read
    case 'template':
      return effectiveTemplateIds(snap, p).has(id)
    default:
      return false
  }
}
// Share the row restrictions between linked search, statistics and projections.
export const linkedCore = "m.scope_type='project' AND m.tier='core' AND m.status='active' AND m.memory_kind NOT IN ('session_summary','transcript') AND m.category <> 'session_summary'"

export function linkedCoreRow(row: { scope_type: string; tier: string; status: string; memory_kind: string; category: string }) {
  return row.scope_type === 'project' && row.tier === 'core' && row.status === 'active' &&
    row.memory_kind !== 'session_summary' && row.memory_kind !== 'transcript' && row.category !== 'session_summary'
}

type Options = { cwd?: string; project?: string; allowGlobalAdmin?: boolean }
type Grant = { project: Project; mcpOnly?: boolean }
export class AccessBoundary {
  private roots?: string[]
  private startup = process.cwd()
  private pins = new Map<string, string>()
  constructor(private opts: Options = {}, private db?: DB) {
    if (!opts.cwd && !opts.project)
      this.opts = {
        ...opts,
        cwd: process.env.GHOSTMEM_CWD,
        project: process.env.GHOSTMEM_PROJECT,
      }
    // Freeze startup authority even when no tool has been called yet.
    if (!this.opts.allowGlobalAdmin && !this.opts.project) {
      try {
        this.grants(snapshot(), true)
      } catch {
        this.pins.set(this.opts.cwd ?? this.startup, '')
      }
    }
  }
  setRoots(paths: string[]) {
    this.roots = [...paths]
  }
  private trustedPaths(): string[] {
    if (this.opts.allowGlobalAdmin || this.opts.project) return []
    if (this.opts.cwd) return [this.opts.cwd]
    return this.roots ?? [this.startup]
  }
  private eligible(path: string): boolean {
    return !this.pins.get(path)
  }
  private resolvePath(snap: ConfigSnapshot, path: string, startup = false) {
    try {
      const real = realpathSync(path)
      if (startup && (real === '/' || real === realpathSync(homedir()))) return
      const hit = resolveContext(real, snap)
      if (hit.status !== 'linked') return
      if (hit.bindingStatus === 'worktree-inherited') {
        if (startup) return
        const top = this.db && !this.opts.allowGlobalAdmin ? gitInfo(real)?.top : undefined
        if (top && this.db && wasUnlinked(this.db, top)) return
      }
      return hit
    } catch {
      return
    }
  }
  private pin(hit: NonNullable<ReturnType<AccessBoundary['resolvePath']>>): string {
    return [hit.project.id, hit.binding.id, hit.bindingStatus].join('/')
  }
  private grants(snap: ConfigSnapshot, deferInherited = false): Map<string, Grant> {
    const grants = new Map<string, Grant>()
    if (this.opts.project) {
      const project = snap.config.projects.find((p) => p.id === this.opts.project)
      if (project) grants.set(project.id, { project })
      return grants
    }
    const startup = !this.opts.cwd && this.roots === undefined
    for (const path of this.trustedPaths()) {
      const hit = this.resolvePath(snap, path, startup)
      // Give a new inherited root its first chance to get an explicit binding.
      if (deferInherited && snap.config.integration.auto_register && this.eligible(path) &&
          hit?.bindingStatus === 'worktree-inherited') continue
      const pin = hit ? this.pin(hit) : ''
      if (!this.pins.has(path)) this.pins.set(path, pin)
      if (hit && this.pins.get(path) === pin) {
        const project = hit.project
        const mcpOnly = hit.binding.git_mode === 'mcp-only' && grants.get(project.id)?.mcpOnly !== false
        grants.set(project.id, { project, mcpOnly })
      }
    }
    return grants
  }
  hasGrants(snap: ConfigSnapshot): boolean {
    return this.opts.allowGlobalAdmin === true || this.grants(snap, true).size > 0
  }
  private registrationPaths(cwd?: string): string[] {
    const trusted = this.trustedPaths().filter((path) => this.eligible(path))
    if (!cwd || !trusted.length) return trusted
    let requested: string, top: string | undefined
    try {
      requested = realpathSync(cwd)
      top = gitInfo(requested)?.top
    } catch {
      return []
    }
    if (!top) return []
    const advertised = !this.opts.cwd && this.roots !== undefined
    return trusted.filter((path) => {
      try {
        const real = realpathSync(path)
        const inside = relative(advertised ? real : top, requested)
        return !isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`) && gitInfo(real)?.top === top
      } catch {
        return false
      }
    })
  }
  tryAutoRegister(db: DB, snap: ConfigSnapshot, cwd?: string): ConfigSnapshot | undefined {
    if (!snap.config.integration.auto_register) return
    let fresh: ConfigSnapshot | undefined
    for (const path of this.registrationPaths(cwd)) {
      let bindingId: string | undefined
      const project = autoRegisterProject(db, path, (binding) => { bindingId = binding.id })
      if (!project || !bindingId) continue
      fresh = snapshot()
      const hit = this.resolvePath(fresh, path)
      if (hit?.bindingStatus === 'explicit' && hit.project.id === project.id && hit.binding.id === bindingId)
        this.pins.set(path, this.pin(hit))
    }
    return fresh
  }
  targetsUnpinnedRoot(cwd?: string): boolean {
    return Boolean(cwd && !this.opts.cwd && this.roots?.length && this.registrationPaths(cwd).length)
  }
  resolve(snap: ConfigSnapshot, cwd?: string): Grant | undefined {
    if (this.opts.allowGlobalAdmin) {
      const hit = this.resolvePath(snap, cwd ?? this.opts.cwd ?? this.startup)
      return hit && { project: hit.project, mcpOnly: hit.binding.git_mode === 'mcp-only' }
    }
    const grants = this.grants(snap)
    if (!cwd) return grants.size === 1 ? [...grants.values()][0] : undefined
    const requested = this.resolvePath(snap, cwd)
    if (!requested || !grants.has(requested.project.id))
      throw Error('Access denied: requested cwd outside authorized boundary')
    return { project: requested.project, mcpOnly: requested.binding.git_mode === 'mcp-only' }
  }
}
