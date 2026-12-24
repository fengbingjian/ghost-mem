import { createHash, randomBytes } from 'node:crypto'
import {
  writeFileSync,
  renameSync,
  chmodSync,
  unlinkSync,
  existsSync,
} from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'

export const home = resolve(
  process.env.GHOSTMEM_HOME || resolve(homedir(), '.ghostmem'),
)
export const now = () => new Date().toISOString()
export const hash = (data: string | Buffer) =>
  createHash('sha256').update(data).digest('hex')
export function uuid() {
  const b = randomBytes(16)
  b.writeUIntBE(Date.now(), 0, 6)
  b[6] = (b[6] & 15) | 0x70
  b[8] = (b[8] & 63) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}
export function atomic(
  path: string,
  data: string | Buffer,
  mode = 0o600,
  beforeRename?: () => void,
  flush = false,
) {
  const tmp = `${path}.tmp.${uuid()}`
  writeFileSync(tmp, data, { mode, flag: 'wx', flush })
  try {
    chmodSync(tmp, mode)
    beforeRename?.()
    renameSync(tmp, path)
  } catch (e) {
    unlinkSync(tmp)
    throw e
  }
}
const paused = new Set<string>()
export function fault(name: string) {
  if (process.env.NODE_ENV !== 'test') return
  if (process.env.GHOSTMEM_FAULT === name) process.kill(process.pid, 'SIGKILL')
  if (process.env.GHOSTMEM_PAUSE !== name || paused.has(name)) return
  paused.add(name)
  writeFileSync(`${home}/${name}.paused`, String(process.pid))
  const until = Date.now() + 60000
  while (!existsSync(`${home}/${name}.resume`)) {
    if (Date.now() > until) throw Error('fault timeout ' + name)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
}
