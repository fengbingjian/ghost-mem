import { closeSync, fsyncSync, openSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { z } from 'zod'
import { configPath } from '../config.js'
import { transaction, type DB } from '../lock.js'
import { atomic, fault, hash } from '../util.js'

export const pendingImportKey = 'pending_workspace_import'
export const configDigest = z.string().regex(/^[a-f0-9]{64}$/)
const pendingSchema = z.strictObject({
  operationId: z.uuidv7(), previousConfigHash: configDigest, nextConfigHash: configDigest,
  nextConfigYaml: z.string(), createdAt: z.iso.datetime(),
})
export type PendingImport = z.infer<typeof pendingSchema>

export function pendingImport(db: DB) {
  return db.prepare('SELECT value FROM meta WHERE key=?').get(pendingImportKey)?.value
}

export function assertImportReady(db: DB) {
  if (pendingImport(db) !== undefined)
    throw Object.assign(Error('Workspace import publication is pending. Retry after recovery.'), { code: 'CONFLICT' })
}

function currentHash(): string | undefined {
  try { return hash(readFileSync(configPath)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const divergence = () => Error('Workspace import recovery blocked: config.yaml diverged from the pending import.')

// The caller holds coordination.db through publication and marker cleanup.
export function publishPendingImport(db: DB, pending: PendingImport, importing = false) {
  const current = currentHash()
  if (hash(pending.nextConfigYaml) !== pending.nextConfigHash)
    throw Error('Workspace import recovery blocked: invalid pending config digest.')
  if (current !== pending.nextConfigHash || (importing && current === pending.previousConfigHash)) {
    if (current !== pending.previousConfigHash) throw divergence()
    atomic(configPath, pending.nextConfigYaml, 0o600, () => {
      if (importing) fault('import-before-rename')
      if (currentHash() !== pending.previousConfigHash) throw divergence()
    }, true)
  }
  if (currentHash() !== pending.nextConfigHash) throw divergence()
  if (process.platform !== 'win32') {
    const directory = openSync(dirname(configPath), 'r')
    try { fsyncSync(directory) } finally { closeSync(directory) }
  }
  transaction(db, () => db.prepare('DELETE FROM meta WHERE key=?').run(pendingImportKey))
}

export function recoverPendingImport(db: DB) {
  const raw = pendingImport(db)
  if (raw === undefined) return
  let pending: PendingImport
  try { pending = pendingSchema.parse(JSON.parse(String(raw))) } catch {
    throw Error('Workspace import recovery blocked: invalid pending import marker.')
  }
  publishPendingImport(db, pending)
}
