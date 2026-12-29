import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { parse, sep } from 'node:path'
import type { ExplorationRepository } from '../agent/types.js'
import type { ConfigSnapshot } from '../config.js'
import { hash, home } from '../util.js'

export function authorizedDirectory(binding: string, roots?: string[]) {
  try {
    const path = realpathSync(binding)
    const state = realpathSync(home)
    if (path === parse(path).root || /[\x00-\x1f\x7f]/.test(path) || !statSync(path).isDirectory()) return
    if (path === state || state.startsWith(path + sep) || path.startsWith(state + sep)) return
    if (roots && !roots.some(root => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))) return
    accessSync(path, constants.R_OK | constants.X_OK)
    return path
  } catch { return undefined }
}

export function projectRepository(snap: ConfigSnapshot, projectId: string, roots: string[]): ExplorationRepository | undefined {
  if (!roots?.length) return
  const project = snap.config.projects.find(item => item.id === projectId)
  if (!project) return
  let path: string | undefined
  const dirs = new Set<string>()
  for (const binding of project.bindings) {
    const candidate = authorizedDirectory(binding.path, roots)
    if (!candidate) continue
    if (path && path !== candidate) return
    path = candidate
    dirs.add(binding.projection_dir)
  }
  return path ? { path, projectionDirs: [...dirs].sort() } : undefined
}

// Configured binding path strings for output redaction only (no filesystem access).
export function configuredBindingPaths(snap: ConfigSnapshot, scope: { scope_type: string; scope_id: string }) {
  const projects = scope.scope_type === 'project'
    ? snap.config.projects.filter(item => item.id === scope.scope_id)
    : snap.config.projects
  const paths = new Set<string>()
  for (const project of projects) {
    for (const binding of project.bindings) {
      const normalized = binding.path.replace(/\/+$/, '')
      if (normalized && normalized !== '/') paths.add(normalized)
    }
  }
  return [...paths].sort((a, b) => b.length - a.length)
}

// Pin the authorized directory at enqueue time, including its identity if replaced in place.
export function repositoryFingerprint(repo: ExplorationRepository) {
  try {
    const { dev, ino } = statSync(repo.path, { bigint: true })
    return hash(JSON.stringify([repo, String(dev), String(ino)]))
  } catch { return undefined }
}
