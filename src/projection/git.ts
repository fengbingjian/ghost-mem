import { spawnSync } from 'node:child_process'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { readdirSync, realpathSync } from 'node:fs'
import { gitInfo } from '../config.js'
import { checkedPath, errno, FileConflict, readFile, stat } from './files.js'

export interface Repo {
  top: string
  common: string
}

export const excludePath = 'info/exclude'
export const overrideNames = ['.ignore', '.rgignore'] as const

function gitEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  )
}

function git(cwd: string, args: string[]): Buffer {
  const result = spawnSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    env: gitEnvironment(),
    maxBuffer: 32 * 1024 * 1024,
    timeout: 5000,
  })
  if (result.error || result.status !== 0) {
    throw new FileConflict(
      `Cannot verify Git state at ${cwd}: ${result.error?.message ?? result.stderr.toString().trim()}`,
    )
  }
  return result.stdout
}

export function repoAt(root: string): Repo | undefined {
  let repo: Repo | undefined
  try {
    repo = gitInfo(root)
  } catch (error) {
    throw new FileConflict(
      `Cannot verify Git boundary for ${root}: ${String(error)}`,
    )
  }
  if (!repo) return undefined
  const top = realpathSync(repo.top)
  const common = realpathSync(repo.common)
  const path = git(root, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    excludePath,
  ])
    ?.toString()
    .trimEnd()
  if (!path)
    throw new FileConflict(`Cannot resolve Git exclude path at ${root}`)
  const excludeDirectory = dirname(path)
  let actualDirectory: string
  try {
    actualDirectory = realpathSync(excludeDirectory)
  } catch (error) {
    if (!errno(error, 'ENOENT')) throw error
    actualDirectory = join(realpathSync(dirname(excludeDirectory)), 'info')
  }
  if (join(actualDirectory, 'exclude') !== join(common, excludePath)) {
    throw new FileConflict(`Unexpected Git exclude path at ${root}`)
  }
  return { top, common }
}

export function repoRelative(repo: Repo, root: string, rel: string): string {
  const path = relative(repo.top, join(root, rel))
  if (
    !path ||
    isAbsolute(path) ||
    path === '..' ||
    path.startsWith('../') ||
    /[\r\n]/.test(path)
  ) {
    throw new FileConflict(
      `Cannot anchor Git exclude rule for ${join(root, rel)}`,
    )
  }
  return path
}

export function ruleFor(path: string, dir = false): string {
  return `/${path.replace(/[\\*?[\] ]/g, '\\$&')}${dir ? '/' : ''}`
}

export function tracked(top: string, path: string): boolean {
  return Boolean(
    git(top, ['--literal-pathspecs', 'ls-files', '-z', '--', path])?.length,
  )
}

export function isIgnored(top: string, path: string): boolean {
  const result = spawnSync(
    'git',
    [
      '--no-optional-locks',
      '-C',
      top,
      'check-ignore',
      '-v',
      '-z',
      '--no-index',
      '--stdin',
    ],
    {
      env: gitEnvironment(),
      input: `${path}\0`,
      encoding: 'utf8',
      timeout: 5000,
    },
  )
  if (result.status === 1) return false
  if (result.status !== 0)
    throw new FileConflict(
      `Cannot verify Git ignore rule for ${path} in ${top}`,
    )
  const [, , pattern] = result.stdout.split('\0')
  return Boolean(pattern && !pattern.startsWith('!'))
}

export function worktrees(
  repo: Repo,
  warn: (message: string) => void,
): string[] {
  const output =
    git(repo.top, ['worktree', 'list', '--porcelain', '-z'])?.toString() ?? ''
  return output.split('\0\0').flatMap((record) => {
    const fields = record.split('\0')
    if (!fields[0].startsWith('worktree ') || fields.includes('bare')) return []
    const path = fields[0].slice('worktree '.length)
    try {
      const top = realpathSync(path)
      const discovered = gitInfo(top)
      if (
        discovered &&
        realpathSync(discovered.top) === top &&
        realpathSync(discovered.common) === repo.common
      )
        return [top]
    } catch {
      // A registered worktree may reside on a disconnected volume.
    }
    warn(`Could not verify worktree ${path}`)
    return []
  })
}

export function status(top: string): Set<string> {
  const entries = (
    git(top, ['status', '--porcelain=v1', '-z', '-uall'])?.toString() ?? ''
  ).split('\0')
  const result = new Set<string>()
  for (let i = 0; i < entries.length && entries[i]; i++) {
    const entry = entries[i]
    if (/^[RC]|^.[RC]/.test(entry)) result.add(`${entry}\0${entries[++i]}`)
    else result.add(entry)
  }
  return result
}

export function withoutUnmanagedPath(
  roots: string[],
  repo: Repo,
  path: string,
  owned: (top: string, rel: string) => boolean,
  warn: (message: string) => void,
): boolean {
  return roots
    .filter((top) => top !== repo.top)
    .every((top) => {
      const walk = (rel: string): boolean => {
        const candidate = checkedPath(top, rel)
        const info = stat(candidate)
        if (!info) return true
        if (!info.isDirectory()) return info.isFile() && owned(top, rel)
        return readdirSync(candidate).every((name) => walk(`${rel}/${name}`))
      }
      try {
        return !tracked(top, path) && walk(path)
      } catch (error) {
        if (errno(error, 'ENOENT', 'EACCES', 'EPERM', 'ESTALE')) {
          warn(`Could not verify worktree ${top}`)
          return true
        }
        if (error instanceof FileConflict) return false
        throw error
      }
    })
}

const start = '# ghostmem:start'
const end = '# ghostmem:end'

export function union(rules: string[][]): string[] {
  return [...new Set(rules.flat())].sort()
}

function block(rules: string[]): string {
  return rules.length ? `${start}\n${rules.join('\n')}\n${end}\n` : ''
}

export function planExclude(
  common: string,
  previous: string[],
  next: string[],
) {
  const file = readFile(common, excludePath)
  // Latin-1 is a one-to-one byte mapping, so user comments and line endings survive.
  const text = file?.data.toString('latin1') ?? ''
  const before = Buffer.from(block(previous)).toString('latin1')
  const markers = text.match(/^# ghostmem:(?:start|end)\r?$/gm) ?? []
  if (
    (!before && markers.length > 0) ||
    (before && (markers.length !== 2 || !text.includes(before)))
  ) {
    throw new FileConflict(
      `Preserving an unrecognized or edited GhostMem block in ${resolve(common, excludePath)}`,
    )
  }
  const after = Buffer.from(block(next)).toString('latin1')
  const offset = text.indexOf(before)
  const desired = before
    ? `${text.slice(0, offset)}${after}${text.slice(offset + before.length)}`
    : `${after}${text}`
  return { file, data: Buffer.from(desired, 'latin1') }
}
