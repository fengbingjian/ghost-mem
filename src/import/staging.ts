import { spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import { z } from 'zod'
import { conflict } from '../automation/queue.js'
import { id } from '../config.js'
import { transaction, type DB } from '../db.js'
import { loadMachine } from '../machine.js'
import { atomic, hash, home, now, uuid } from '../util.js'
import { inside, readRegular } from './paths.js'
import { session, type Session } from './sessions.js'

export const maxFile = 5 * 1024 * 1024
export const maxChunk = 512 * 1024
const maxTotal = 20 * 1024 * 1024
const maxFiles = 200
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const fileRequest = z.strictObject({ name: z.string().min(1).max(255).regex(/^[^/\\\p{Cc}]+$/u),
  size: z.int().positive().max(maxFile), sha256: digest })
const chunkRequest = z.strictObject({ fileId: id, offset: z.int().nonnegative(), sha256: digest,
  data: z.string().min(1).max(Math.ceil(maxChunk / 3) * 4) })

type Upload = { fileId: string; original: string; name: string; size: number; sha256: string; received: number }
type Budget = { files: Upload[]; pastes: number }

function checkedDirectory(path: string) {
  const info = lstatSync(path)
  if (!info.isDirectory() || realpathSync(path) !== path || (info.mode & 0o077)) throw Error('Unsafe staging directory')
}

export function stagingRoot(stagingId: string, create = false) {
  id.parse(stagingId)
  if (!lstatSync(home).isDirectory()) throw Error('Unsafe GhostMem home')
  const parent = join(realpathSync(home), 'import-staging')
  if (create) mkdirSync(parent, { mode: 0o700, recursive: true })
  checkedDirectory(parent)
  const root = join(parent, stagingId)
  if (create) mkdirSync(root, { mode: 0o700 })
  checkedDirectory(root)
  return root
}

export function verifiedRoot(row: Pick<Session, 'staging_id' | 'id' | 'cleaned_at' | 'source_root'>) {
  if (!row.staging_id || row.cleaned_at || row.staging_id !== row.id) throw Error('Staging unavailable')
  const root = stagingRoot(row.staging_id)
  if (root !== row.source_root) throw Error('Staging mismatch')
  return root
}

function inventory(root: string, budget: Budget, added: number) {
  let count = 0, size = 0
  function visit(path: string) {
    for (const name of readdirSync(path)) {
      const child = join(path, name)
      const info = lstatSync(child)
      if (info.isSymbolicLink()) continue
      if (!inside(root, child) || realpathSync(child) !== child) throw Error('Unsafe staging entry')
      if (info.isDirectory()) visit(child)
      if (info.isFile() && !(path === root && budget.files.some(file => file.received < file.size && name === '.' + file.fileId + '.part'))) {
        count++
        size += info.size
        if (info.size > maxFile) throw Error('Staging file exceeds 5 MiB')
      }
    }
  }
  visit(root)
  for (const file of budget.files) if (file.received < file.size) {
    count++
    size += file.size
  }
  if (count + (added ? 1 : 0) > maxFiles || size + added > maxTotal) throw Error('Staging limit exceeded')
}

export function checkInventory(row: Session) {
  const budget = JSON.parse(row.budget_json) as Budget
  if (budget.files.some(file => file.received < file.size)) conflict('Incomplete file upload')
  inventory(verifiedRoot(row), budget, 0)
}

export function upload(db: DB, sessionId: string, action: 'files' | 'chunks' | 'text', body: unknown) {
  return transaction(db, () => {
    const row = session(db, sessionId)
    if (['queued', 'scanning', 'applying', 'expired'].includes(row.status) || row.expires_at! <= now()) conflict()
    const root = verifiedRoot(row)
    const budget = JSON.parse(row.budget_json) as Budget
    let result: object
    if (action === 'files') {
      const file = fileRequest.parse(body)
      inventory(root, budget, file.size)
      const fileId = uuid()
      const name = fileId + '-' + basename(file.name).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120)
      budget.files.push({ ...file, original: file.name, name, fileId, received: 0 })
      result = { fileId, name, offset: 0 }
    } else if (action === 'text') {
      const { text } = z.strictObject({ text: z.string().trim().min(1).max(maxFile) }).parse(body)
      const bytes = Buffer.from(text)
      if (bytes.length > maxFile) throw Error('Text exceeds 5 MiB')
      inventory(root, budget, bytes.length)
      let name: string
      do { name = 'paste-' + ++budget.pastes + '.md' } while (existsSync(join(root, name)))
      atomic(join(root, name), bytes)
      result = { name }
    } else {
      const chunk = chunkRequest.parse(body)
      const file = budget.files.find(item => item.fileId === chunk.fileId)
      if (!file || file.received !== chunk.offset || file.received === file.size) conflict('Upload offset changed')
      const data = Buffer.from(chunk.data, 'base64')
      if (data.length > maxChunk || data.toString('base64') !== chunk.data || hash(data) !== chunk.sha256 ||
        file.received + data.length > file.size) throw Error('Invalid chunk or SHA-256')
      const part = join(root, '.' + file.fileId + '.part')
      const previous = file.received ? readRegular(part, root, maxFile) : Buffer.alloc(0)
      if (previous.length !== file.received) conflict('Upload changed')
      const bytes = Buffer.concat([previous, data])
      const complete = bytes.length === file.size
      if (complete && hash(bytes) !== file.sha256) throw Error('File SHA-256 mismatch')
      inventory(root, budget, 0)
      const path = complete ? join(root, file.name) : part
      if ((complete || !file.received) && existsSync(path)) conflict('Staging file already exists')
      atomic(path, bytes)
      if (complete && file.received) unlinkSync(part)
      file.received = bytes.length
      result = { fileId: file.fileId, offset: file.received, complete }
    }
    db.prepare('UPDATE import_sessions SET budget_json=?,version=version+1 WHERE id=?').run(JSON.stringify(budget), row.id)
    return result
  })
}

export async function openFolder(row: Parameters<typeof verifiedRoot>[0]) {
  const root = verifiedRoot(row)
  if (process.env.NODE_ENV === 'test') return { opened: false, intercepted: true, path: root }
  const command = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open'
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [root], { shell: false, stdio: 'ignore' })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(Error('Could not open staging folder')))
  })
  return { opened: true }
}

function removeTree(root: string, path: string) {
  if (!inside(root, path) || realpathSync(path) !== path || !lstatSync(path).isDirectory()) throw Error('Unsafe staging cleanup')
  for (const name of readdirSync(path)) {
    const child = join(path, name)
    if (lstatSync(child).isDirectory()) removeTree(root, child)
    else unlinkSync(child)
  }
  rmdirSync(path)
}

export function cleanup(db: DB, sessionId: string, expired = false) {
  return transaction(db, () => {
    const row = session(db, sessionId)
    if (['scanning', 'queued', 'applying'].includes(row.status)) conflict()
    const root = verifiedRoot(row)
    removeTree(root, root)
    db.prepare('UPDATE import_sessions SET cleaned_at=?,status=?,version=version+1 WHERE id=?')
      .run(now(), expired ? 'expired' : row.status, row.id)
    if (expired) {
      db.prepare("UPDATE import_proposals SET status='expired',version=version+1,updated_at=? WHERE session_id=? AND status='pending'").run(now(), row.id)
      db.prepare("UPDATE automation_runs SET status='expired',version=version+1 WHERE id=? AND status='awaiting_review'").run(row.run_id)
    }
    return { cleaned: true }
  })
}

export function expireStaging(db: DB) {
  const rows = db.prepare(`SELECT id FROM import_sessions WHERE machine_id=? AND staging_id IS NOT NULL AND cleaned_at IS NULL
    AND expires_at<=? AND status NOT IN ('queued','scanning','applying')`).all(loadMachine().machine_id, now())
  for (const row of rows) {
    try { cleanup(db, String(row.id), true) } catch { /* A replaced directory must stay untouched. */ }
  }
}
