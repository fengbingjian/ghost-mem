import { chmodSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { home } from './util.js'

export type DB = DatabaseSync
const budgets = new WeakMap<DB, number>()

export function setBusyWait(db: DB, milliseconds: number) {
  db.exec('PRAGMA busy_timeout=' + milliseconds)
  budgets.set(db, milliseconds)
}

export function transaction<T>(db: DB, fn: () => T, kind = 'IMMEDIATE'): T {
  const budget = budgets.get(db) ?? 6000, until = Date.now() + budget
  for (;;) {
    try { db.exec('BEGIN ' + kind); break } catch (error) {
      if (!/busy|locked/i.test(String(error)) || Date.now() >= until) throw error
    }
  }
  try { const result = fn(); db.exec('COMMIT'); return result } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* transaction may already be rolled back */ }
    throw error
  }
}

export function coordinated<T>(fn: (lock: DB) => T): T {
  mkdirSync(home, { recursive: true, mode: 0o700 })
  const path = join(home, 'coordination.db'), lock = new DatabaseSync(path)
  budgets.set(lock, 12000)
  try {
    chmodSync(path, 0o600)
    lock.exec('PRAGMA busy_timeout=10000; PRAGMA journal_mode=DELETE;')
    return transaction(lock, () => {
      lock.exec('CREATE TABLE IF NOT EXISTS daemon_leases (id INTEGER PRIMARY KEY, owner TEXT, lease_until INTEGER, stop INTEGER DEFAULT 0)')
      return fn(lock)
    })
  } finally { lock.close() }
}
