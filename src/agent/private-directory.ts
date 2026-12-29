import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { AgentError } from './types.js'

// Check every component again after asynchronous work, including the configured state root.
export function privateDirectory(home: string, path: string, create = false, repo?: string) {
  const invalid = () => new AgentError('invalid_session', 'Unsafe private directory')
  if (resolve(path) !== path || !path.startsWith(home + sep) || !lstatSync(home).isDirectory()) throw invalid()
  const base = realpathSync(home)
  if (repo && (repo === base || repo.startsWith(base + sep) || base.startsWith(repo + sep))) throw invalid()
  let current = home
  for (const part of path.slice(home.length + 1).split(sep)) {
    current = join(current, part)
    if (create && !lstatSync(current, { throwIfNoEntry: false })) mkdirSync(current, { mode: 0o700 })
    const stat = lstatSync(current)
    if (!stat.isDirectory() || (stat.mode & 0o077) || realpathSync(current) !== join(base, current.slice(home.length))) throw invalid()
  }
  return path
}
