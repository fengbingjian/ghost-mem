import { chmodSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, parse, resolve, sep } from 'node:path'
import { z } from 'zod'
import { checkedPath, errno, readFile, stat } from './projection/files.js'
import { atomic, hash, home, now, uuid } from './util.js'

const backupRoot = join(home, 'client-backups')
const idSchema = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
const backupSchema = z.object({
  id: idSchema,
  createdAt: z.string().datetime(),
  agentId: z.string(),
  action: z.enum(['install', 'uninstall', 'instructions']),
  summary: z.string(),
  files: z.array(z.object({
    path: z.string(),
    existed: z.boolean(),
    mode: z.number().int().min(0).max(0o777).nullable(),
    originalHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    payloadFile: z.string().regex(/^file-\d+\.bin$/).optional(),
  })).min(1),
})
type Backup = z.infer<typeof backupSchema>
type FileState = { data: Buffer; hash: string; mode: number } | undefined
export type FileChange = { path: string; before: FileState; after: Buffer | undefined; mode?: number }

function rooted(path: string): [string, string] {
  if (path.includes('\0') || resolve(path) !== path) throw Error(`Unsafe client file path: ${path}`)
  // macOS exposes its system temporary directories through these fixed aliases.
  const canonical = process.platform === 'darwin' && /^\/(?:var|tmp)\//.test(path) ? `/private${path}` : path
  const root = parse(canonical).root
  return [root, canonical.slice(root.length).split(sep).join('/')]
}

export function readClientFile(path: string): FileState {
  return readFile(...rooted(path))
}

function checkDirectory(path: string) {
  checkedPath(...rooted(join(path, '.ghostmem-directory-check')))
}

function safeDirectory(path: string) {
  checkDirectory(path)
  mkdirSync(path, { recursive: true, mode: 0o700 })
}

function readBackup(id: string): Backup {
  const path = join(backupRoot, idSchema.parse(id), 'metadata.json')
  const file = readClientFile(path)
  if (!file) throw Error('Client backup not found')
  const backup = backupSchema.parse(JSON.parse(file.data.toString('utf8')))
  if (backup.id !== id) throw Error('Client backup ID mismatch')
  return backup
}

export function listClientBackups(agentId?: string): Backup[] {
  if (!stat(backupRoot)) return []
  checkDirectory(backupRoot)
  const result: Backup[] = []
  for (const id of readdirSync(backupRoot).filter((name) => idSchema.safeParse(name).success).sort().reverse()) {
    try {
      const backup = readBackup(id)
      if (agentId === undefined || backup.agentId.split(',').includes(agentId)) result.push(backup)
    } catch { /* Ignore incomplete or invalid backups in the listing. */ }
    if (result.length === 50) break
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
}

function saveBackup(agentId: string, action: Backup['action'], changes: FileChange[]): string {
  safeDirectory(backupRoot)
  chmodSync(backupRoot, 0o700)
  const id = uuid(), dir = join(backupRoot, id)
  mkdirSync(dir, { mode: 0o700 })
  try {
    const files = changes.map(({ path, before }, n) => {
      const info = { path, existed: Boolean(before), mode: before?.mode ?? null, originalHash: before?.hash ?? null }
      if (!before) return info
      const payloadFile = `file-${n}.bin`
      writeFileSync(join(dir, payloadFile), before.data, { flag: 'wx', mode: 0o600 })
      return { ...info, payloadFile }
    })
    const backup: Backup = { id, createdAt: now(), agentId, action, summary: `${action} · ${files.length} file(s)`, files }
    atomic(join(dir, 'metadata.json'), `${JSON.stringify(backup, null, 2)}\n`)
    return id
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
}

function verify({ path, before }: FileChange) {
  const current = readClientFile(path)
  if (current?.hash !== before?.hash || current?.mode !== before?.mode) {
    throw Object.assign(Error(`Client file changed during setup: ${path}`), { code: 'CONFLICT' })
  }
}

function applyChange(change: FileChange) {
  const { path, after, mode, before } = change
  verify(change)
  if (after === undefined) {
    try { unlinkSync(path) } catch (error) { if (!errno(error, 'ENOENT')) throw error }
  } else {
    safeDirectory(dirname(path))
    atomic(path, after, mode ?? before?.mode ?? 0o600, () => verify(change))
  }
}

function applyChanges(changes: FileChange[]) {
  for (const change of changes) verify(change)
  const applied: FileChange[] = []
  try {
    for (const change of changes) {
      applyChange(change)
      applied.push(change)
    }
  } catch (error) {
    const failures: string[] = []
    for (const { path, before, after, mode } of applied.reverse()) {
      try {
        applyChange({ path, after: before?.data, mode: before?.mode,
          before: after && { data: after, hash: hash(after), mode: mode ?? before?.mode ?? 0o600 } })
      } catch { failures.push(path) }
    }
    if (failures.length) throw Error(`${String(error)}. Recovery failed for ${failures.join(', ')}`)
    throw error
  }
}

export function commitClientChanges(agentId: string, action: Backup['action'], changes: FileChange[]) {
  const modified = changes.filter(({ before, after }) => !!before !== !!after || (before && after && !before.data.equals(after)))
  if (new Set(modified.map(({ path }) => path)).size !== modified.length)
    throw Error('Multiple client settings resolve to the same file')
  if (!modified.length) return { backupId: null, modifiedFiles: [] }
  const backupId = saveBackup(agentId, action, modified)
  try { applyChanges(modified) }
  catch (error) {
    if (error instanceof Error) error.message += ` (backup ${backupId})`
    throw error
  }
  return { backupId, modifiedFiles: modified.map(({ path }) => path) }
}

export function restoreClientBackup(backupId: string, allowedPaths: Set<string>, modeConfigPath?: string) {
  const backup = readBackup(backupId)
  if (backup.agentId === 'mode' && backup.action === 'instructions' && modeConfigPath) allowedPaths.add(modeConfigPath)
  const targets = new Set<string>()
  const changes = backup.files.map(({ path, existed, mode, originalHash, payloadFile }): FileChange => {
    if (!allowedPaths.has(path) || targets.has(path)) throw Error(`Client backup contains a disallowed target: ${path}`)
    targets.add(path)
    const before = readClientFile(path)
    if (!existed) {
      if (payloadFile || mode !== null || originalHash !== null) throw Error('Invalid absent file backup')
      return { path, before, after: undefined }
    }
    if (!payloadFile || mode === null) throw Error('Invalid client backup payload')
    const payload = readClientFile(join(backupRoot, backup.id, payloadFile))
    if (!payload || payload.hash !== originalHash) throw Error('Client backup payload is missing or has changed')
    return { path, before, after: payload.data, mode }
  })
  applyChanges(changes)
  return { backupId, restoredFiles: changes.map(({ path }) => path) }
}
