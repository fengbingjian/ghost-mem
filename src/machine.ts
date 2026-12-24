import { hostname } from 'node:os'
import { hash, atomic, now, uuid } from './util.js'
import { coordinated, type DB } from './lock.js'
import { loadMachine, loadFile, override, schema, machinePath, type Machine, type MachineSnapshot } from './machine-file.js'
export { loadMachine, machinePath, type Machine, type MachineSnapshot } from './machine-file.js'

export function machineSnapshot(machine = loadMachine()): MachineSnapshot {
  return { machine_id: machine.machine_id, label: machine.label, hash: hash(JSON.stringify([machine.machine_id, machine.label])) }
}

// Caller already owns coordination.db. Never call this inside a memory transaction.
export function ensureMachineUnlocked(): Machine {
  if (override()) return loadMachine()
  const existing = loadFile(false)
  if (existing) return existing
  const machine: Machine = { version: 1, machine_id: uuid(), label: (hostname() || 'local').slice(0, 120), created_at: now() }
  atomic(machinePath, `${JSON.stringify(machine, null, 2)}\n`, 0o600)
  return machine
}

export function ensureMachine(): Machine {
  if (override()) return loadMachine()
  const existing = loadFile(false)
  if (existing) return existing
  return coordinated(() => ensureMachineUnlocked())
}

export function setMachineLabel(label: string, expectedHash?: string): MachineSnapshot {
  const clean = schema.shape.label.parse(label)
  return coordinated(() => {
    const machine = ensureMachineUnlocked()
    if (expectedHash !== undefined && machineSnapshot(machine).hash !== expectedHash)
      throw Object.assign(Error('machine conflict'), { code: 'CONFLICT' })
    const next: Machine = { ...machine, label: clean }
    atomic(machinePath, `${JSON.stringify(next, null, 2)}\n`, 0o600)
    return machineSnapshot(next)
  })
}

export function registerMachine(db: DB, machine: Machine): void {
  db.prepare(`INSERT INTO machine_identities (id,label,created_at,last_seen_at) VALUES (?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET label=excluded.label,last_seen_at=excluded.last_seen_at`)
    .run(machine.machine_id, machine.label, machine.created_at, now())
}
