import { randomUUID } from 'node:crypto'
import { linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { privateDirectory } from '../../agent/private-directory.js'
import { z } from 'zod'
import type { AgentProvider } from '../../agent/types.js'
import { snapshot } from '../../config.js'
import type { DB } from '../../db.js'
import { loadMachine } from '../../machine.js'
import { atomic, hash, home } from '../../util.js'
import { loadValidProposal } from '../review.js'
import { AdvisoryError, bindings } from './context.js'
import type { Report } from './protocol.js'

export const turnLimit = 12
const day = 86400000
const quota = 256 * 1024 * 1024
const root = join(home, 'agent-sessions', 'advisory')
export type Job = {
  jobId: string; proposalId: string; requestId: string; version: number; turn: number
  status: 'queued' | 'running' | 'completed' | 'canceled' | 'failed' | 'interrupted' | 'stale'
  owner: string; pid: number; error?: string; cancelRequested?: boolean
}
export type Identity = { runId: string; bindingId: string; provider: AgentProvider; model: string }
export type Manifest = Identity & {
  machineId: string; pathHash: string; generation: number; turns: number; createdAt: number; lastUsedAt: number
  effectiveModel?: string; nativeSessionId?: string; nativeState: 'empty' | 'ready' | 'invalid'; jobs: Job[]
}
export type Turn = { jobId: string; turn: number; version: number; createdAt: number; report: Report }
export const active = (job: Job) => job.status === 'queued' || job.status === 'running'
export const sessionKey = (id: Identity) => hash(JSON.stringify([id.runId, id.bindingId, id.provider, id.model]))
export const directory = (key: string) => join(root, key)
const manifestPath = (key: string) => join(directory(key), 'manifest.json')
const proposalPath = (key: string, id: string) => join(directory(key), 'proposals', id + '.json')
const busy = () => new AdvisoryError(409, 'Advisory session is busy')

function guard(path: string, create = false) {
  try { privateDirectory(home, path, create) } catch { throw busy() }
}

function write(path: string, value: unknown) {
  const check = () => guard(dirname(path))
  check()
  atomic(path, JSON.stringify(value), 0o600, check)
}

function read<T>(path: string): T | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) return
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > quota) throw busy()
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { throw busy() }
}

function alive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH' }
}

function size(path: string): number {
  const stat = lstatSync(path)
  if (!stat.isDirectory()) return stat.size
  return readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0)
}

export class Store {
  readonly owner = randomUUID()
  private readonly held = new Set<string>()
  private readonly abandoned = new Set<string>()
  abandon(id: string) { this.abandoned.add(id) }
  constructor(private db: DB) {
    guard(root, true)
  }

  keys() {
    guard(root)
    return readdirSync(root).filter(key => /^[0-9a-f]{64}$/.test(key))
  }
  load(key: string) {
    guard(root)
    const stat = lstatSync(directory(key), { throwIfNoEntry: false })
    if (!stat) return
    guard(directory(key))
    const manifest = read<Manifest>(manifestPath(key))
    if (manifest && (sessionKey(manifest) !== key || manifest.machineId !== loadMachine().machine_id || !Array.isArray(manifest.jobs))) throw busy()
    return manifest
  }

  // A fully written owner record is linked atomically. Active jobs keep the session reserved across awaits.
  lock<T>(key: string, generation: number, fn: () => T): T {
    guard(root)
    if (this.held.has(key)) throw busy()
    const lock = join(root, key + '.lock')
    const owner = randomUUID()
    const tmp = join(root, owner + '.tmp')
    const record = { pid: process.pid, instance: this.owner, owner, generation, machineId: loadMachine().machine_id, acquiredAt: Date.now() }
    writeFileSync(tmp, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
    try {
      try { linkSync(tmp, lock) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const previous = read<typeof record>(lock)
        if (!previous || alive(previous.pid)) throw busy()
        guard(root)
        const recovery = lock + '.recover'
        try { mkdirSync(recovery, { mode: 0o700 }) } catch { throw busy() }
        try {
          if (read<typeof record>(lock)?.owner !== previous.owner) throw busy()
          unlinkSync(lock)
          linkSync(tmp, lock)
        } finally { guard(recovery); rmSync(recovery, { recursive: true, force: true }) }
      }
    } finally { guard(root); unlinkSync(tmp) }
    this.held.add(key)
    try { return fn() } finally {
      this.held.delete(key)
      guard(root)
      if (read<typeof record>(lock)?.owner === owner) unlinkSync(lock)
    }
  }

  save(key: string, manifest: Manifest) {
    if (!this.held.has(key)) throw busy()
    guard(join(directory(key), 'proposals'), true)
    manifest.lastUsedAt = Date.now()
    write(manifestPath(key), manifest)
  }

  history(key: string, id: string) {
    guard(join(directory(key), 'proposals'))
    if (!z.uuidv7().safeParse(id).success) throw busy()
    return read<{ latest: Turn; history: Turn[] }>(proposalPath(key, id))?.history ?? []
  }

  publish(key: string, id: string, turn: Turn) {
    if (!this.held.has(key)) throw busy()
    const previous = this.history(key, id)
    const path = proposalPath(key, id)
    write(path, { latest: turn, history: [...previous, turn] })
    return () => {
      guard(dirname(path))
      if (previous.length) write(path, { latest: previous.at(-1), history: previous })
      else unlinkSync(path)
    }
  }

  clear(key: string) {
    if (!this.held.has(key)) throw busy()
    guard(directory(key))
    for (const child of ['proposals', 'native']) {
      const path = join(directory(key), child)
      if (lstatSync(path, { throwIfNoEntry: false })) guard(path)
    }
    rmSync(directory(key), { recursive: true, force: true })
  }

  collect() {
    const snap = snapshot()
    // A different UI may have narrower allowRoots. Only a removed or relocated binding invalidates shared data.
    const candidates = bindings(snap)
    const now = Date.now()
    const idle: { key: string; lastUsedAt: number; bytes: number }[] = []
    let bytes = 0
    for (const key of this.keys()) {
      try {
        this.lock(key, 0, () => {
          const m = this.load(key)
          if (!m) return
          let changed = false
          for (const job of m.jobs.filter(active)) {
            if (!alive(job.pid) || this.abandoned.has(job.jobId)) {
              this.abandoned.delete(job.jobId)
              if (job.status === 'running') m.nativeState = 'invalid'
              job.status = 'interrupted'
              changed = true
            }
          }
          const running = m.jobs.some(active)
          const binding = candidates.find(b => b.bindingId === m.bindingId)
          const run = this.db.prepare("SELECT id FROM automation_runs WHERE id=? AND machine_id=? AND status='awaiting_review'").get(m.runId, m.machineId)
          if (!running && (!run || !binding || hash(binding.path) !== m.pathHash || now - m.lastUsedAt >= day || now - m.createdAt >= 7 * day)) {
            this.clear(key)
            return
          }
          const proposals = join(directory(key), 'proposals')
          guard(proposals)
          for (const name of readdirSync(proposals)) {
            if (!name.endsWith('.json')) continue
            const id = name.slice(0, -5)
            if (!z.uuidv7().safeParse(id).success) continue
            const item = loadValidProposal(this.db, id, snap.config)
            if (!item || !bindings(snap, undefined, item).some(candidate => candidate.bindingId === m.bindingId)) {
              guard(proposals)
              unlinkSync(proposalPath(key, id))
              m.jobs = m.jobs.filter(job => job.proposalId !== id || active(job))
              changed = true
            }
          }
          if (changed) this.save(key, m)
          const used = size(directory(key))
          bytes += used
          if (!running) idle.push({ key, lastUsedAt: m.lastUsedAt, bytes: used })
        })
      } catch (error) {
        if (!(error instanceof AdvisoryError)) throw error
      }
    }
    for (const entry of idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt)) {
      if (bytes <= quota) break
      this.lock(entry.key, 0, () => {
        const m = this.load(entry.key)
        if (m && m.lastUsedAt === entry.lastUsedAt && !m.jobs.some(active)) {
          this.clear(entry.key)
          bytes -= entry.bytes
        }
      })
    }
  }
}
