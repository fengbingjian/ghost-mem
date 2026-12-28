import { spawn } from 'node:child_process'
import { Worker } from 'node:worker_threads'
import {
  watch,
  mkdirSync,
  lstatSync,
  realpathSync,
  unlinkSync,
  readFileSync,
  existsSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { coordinated, openDB, transaction, type DB } from './db.js'
import { setBusyWait } from './lock.js'
import { home, uuid, atomic, hash } from './util.js'
import { snapshot } from './config.js'
import { WorkerRunner } from './worker.js'
import { sync } from './projection.js'

export function wakeExecutor() {
  const daemon = daemonStatusReadOnly()
  if (daemon.running && !daemon.stopping) return
  const child = spawn(process.execPath, [process.argv[1], 'automation', 'work', '--once'],
    { detached: true, shell: false, stdio: 'ignore' })
  child.on('error', error => console.error(error.message))
  child.unref()
}

// A receipt authorizes pruning only the unchanged file we actually moved.
function pruneProcessed(db: DB, processed: string, cutoff: number) {
  if (
    !existsSync(processed) ||
    !lstatSync(processed).isDirectory() ||
    realpathSync(processed) !== join(realpathSync(home), 'processed')
  )
    return
  const rows = db
    .prepare(
      'SELECT envelope_id,envelope_hash FROM processed_envelopes WHERE processed_at<? AND envelope_hash IS NOT NULL',
    )
    .all(new Date(cutoff).toISOString())
  for (const row of rows) {
    const id = String(row.envelope_id)
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        id,
      )
    )
      continue
    const path = join(processed, id + '.json')
    try {
      const info = lstatSync(path)
      if (
        !info.isFile() ||
        info.mtimeMs >= cutoff ||
        hash(readFileSync(path)) !== row.envelope_hash
      )
        continue
      unlinkSync(path)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
    transaction(db, () =>
      db
        .prepare(
          'DELETE FROM processed_envelopes WHERE envelope_id=? AND envelope_hash=?',
        )
        .run(id, row.envelope_hash),
    )
  }
}
export function daemonStatusReadOnly() {
  const path = join(home, 'coordination.db')
  if (!existsSync(path)) return { running: false, stopping: false }
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(path, { readOnly: true })
    db.exec('PRAGMA busy_timeout=100; PRAGMA query_only=ON;')
    const row = db.prepare('SELECT * FROM daemon_leases WHERE id=1').get() as {lease_until:number;stop:number}|undefined
    return { running: !!row && Number(row.lease_until) > Date.now(), stopping: !!row?.stop }
  } catch { return { running: false, stopping: false } } finally { try { db?.close() } catch { /* ignore */ } }
}
export function daemonStatus(stop = false) {
  return coordinated((lock) => {
    if (stop) lock.exec('UPDATE daemon_leases SET stop=1 WHERE id=1')
    const row = lock.prepare('SELECT * FROM daemon_leases WHERE id=1').get()
    return {
      running: !!row && Number(row.lease_until) > Date.now(),
      stopping: !!row?.stop,
    }
  })
}
export async function start() {
  if (daemonStatus().running) return daemonStatus()
  const child = spawn(
    process.execPath,
    [process.argv[1], 'daemon', 'start', '--foreground'],
    { stdio: 'ignore', detached: true },
  )
  child.unref()
  for (let i = 0; i < 60; i++) {
    await delay(50)
    const s = daemonStatus()
    if (s.running) return s
    if (child.exitCode !== null) break
  }
  throw Error('daemon failed to start, check with daemon start --foreground')
}
export async function serve() {
  const owner = uuid(),
    pid = join(home, 'daemon.pid'),
    inbox = join(home, 'inbox'),
    processed = join(home, 'processed')
  function renew(initial = false) {
    return coordinated((lock) => {
      const until = Date.now() + 30000
      if (initial)
        return (
          lock
            .prepare(
              `INSERT INTO daemon_leases VALUES(1,?,?,0) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until,stop=0 WHERE daemon_leases.lease_until<=?`,
            )
            .run(owner, until, Date.now()).changes === 1
        )
      return (
        lock
          .prepare(
            'UPDATE daemon_leases SET lease_until=? WHERE owner=? AND stop=0',
          )
          .run(until, owner).changes === 1
      )
    })
  }
  const db = openDB(),
    runner = new WorkerRunner(db)
  // Inbox and projection transactions share this connection with the 350 ms loop.
  setBusyWait(db, 50)
  if (!renew(true)) {
    db.close()
    throw Error('daemon already running')
  }
  let stop = false,
    dirty = true
  const watchers: ReturnType<typeof watch>[] = []
  let automation: Worker | undefined
  function startAutomation() {
    const worker = new Worker(new URL(import.meta.url), { argv: ['automation', 'work'] })
    worker.on('error', error => console.error(error.message))
    worker.once('exit', () => { automation = undefined })
    automation = worker
  }
  try {
    atomic(pid, String(process.pid))
    mkdirSync(inbox, { recursive: true, mode: 0o700 })
    for (const dir of [home, inbox])
      try {
        watchers.push(
          watch(dir, (_, name) => {
            if (dir === inbox || name === 'config.yaml') dirty = true
          }).on('error', (e) => console.error(e.message)),
        )
      } catch (e) {
        console.error(String(e))
      }
    process.once('SIGTERM', () => {
      stop = true
    })
    process.once('SIGINT', () => {
      stop = true
    })
    let poll = 0,
      prune = 0
    while (!stop && renew()) {
      if (!automation) startAutomation()
      if (dirty || Date.now() >= poll) {
        dirty = false
        poll = Date.now() + 5000
        try {
          const { config } = snapshot()
          runner.flush()
          sync(db)
          if (Date.now() >= prune) {
            const cutoff = Date.now() - config.daemon.retention_days * 86400000
            pruneProcessed(db, processed, cutoff)
            prune = Date.now() + 3600000
          }
        } catch (e) {
          if (/database (?:is |table is )?(?:locked|busy)/i.test(String(e))) dirty = true
          else console.error(String(e))
        }
      }
      await delay(350)
    }
  } finally {
    const worker = automation
    if (worker) {
      const exited = new Promise<void>(resolve => worker.once('exit', resolve))
      worker.postMessage('stop')
      await exited
    }
    for (const w of watchers) w.close()
    db.close()
    coordinated((lock) => {
      if (
        lock.prepare('DELETE FROM daemon_leases WHERE owner=?').run(owner)
          .changes
      )
        try {
          unlinkSync(pid)
        } catch {
          /* diagnostic only */
        }
    })
  }
}
