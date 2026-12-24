import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { home, now } from './util.js'

export const schema = z.strictObject({
  version: z.literal(1),
  machine_id: z.string().min(1).max(128),
  label: z.string().trim().min(1).max(120).regex(/^[^\p{Cc}]+$/u),
  created_at: z.iso.datetime(),
})
export type Machine = z.infer<typeof schema>
export type MachineSnapshot = { machine_id: string; label: string; hash: string }
export const machinePath = join(home, 'machine.json')

export function override(): string | undefined {
  const value = process.env.GHOSTMEM_MACHINE_ID
  if (value === undefined || value === '') return undefined
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(value)) throw Error('machine-invalid: invalid override')
  return value
}

export function loadMachine(): Machine {
  const id = override()
  if (id) {
    const base = loadFile(false)
    return { version: 1, machine_id: id, label: base?.label ?? 'local', created_at: base?.created_at ?? now() }
  }
  return loadFile(true)!
}

export function loadFile(required: true): Machine
export function loadFile(required: false): Machine | undefined
export function loadFile(required: boolean): Machine | undefined {
  if (!existsSync(machinePath)) {
    if (required) throw Error('machine-invalid: machine.json is missing')
    return undefined
  }
  try {
    const info = statSync(machinePath)
    if (!info.isFile() || (info.mode & 0o077) !== 0) throw Error('unsafe permissions')
    return schema.parse(JSON.parse(readFileSync(machinePath, 'utf8')))
  } catch (error) {
    throw Error(`machine-invalid: ${error instanceof Error ? error.message : String(error)}`)
  }
}

