import { spawn } from 'node:child_process'
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, unlinkSync } from 'node:fs'
import { get } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { coordinated } from './lock.js'
import { startUi, type UiInstance, type UiOptions } from './ui.js'
import { atomic, home } from './util.js'

const statePath = join(home, 'ui.json')
const log = join(home, 'ui.log')
const backgroundEnv = 'GHOSTMEM_UI_BACKGROUND'
const instanceSchema = z.object({
  instanceId: z.uuid(), pid: z.number().int().min(2).max(0x7fffffff),
  host: z.string().min(1), port: z.number().int().min(1).max(65535),
  authDisabled: z.boolean(), allowRoots: z.array(z.string()), urls: z.array(z.string()),
  log: z.string(), startedAt: z.string(),
})

function readState() {
  let raw: string
  try { raw = readFileSync(statePath, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try { return { raw, instance: instanceSchema.safeParse(JSON.parse(raw)).data } } catch { return { raw } }
}

function pidAlive(pid: number) {
  try { process.kill(pid, 0); return true } catch (error) {
    if (['ESRCH', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

function matchesHealth({ pid, instanceId, port }: UiInstance) {
  return new Promise<boolean>((resolve, reject) => {
    const signal = AbortSignal.timeout(1750)
    const onError = () => {
      if (signal.aborted && pidAlive(pid)) reject(Error(`GhostMem UI (PID ${pid}) did not answer the health check. Log: ${log}`))
      else resolve(false)
    }
    const request = get({ hostname: '127.0.0.1', port, path: '/api/health', agent: false, signal }, (res) => {
      if (res.statusCode !== 200) { res.destroy(); resolve(false); return }
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        body += chunk
        if (body.length > 1024) { res.destroy(); resolve(false) }
      })
      res.on('error', onError)
      res.on('end', () => {
        try {
          const health = JSON.parse(body)
          resolve(health?.ok === true && health.pid === pid && health.instanceId === instanceId)
        } catch { resolve(false) }
      })
    })
    request.on('error', onError)
  })
}

function removeState(raw: string) {
  return coordinated(() => {
    if (readState()?.raw !== raw) return false
    unlinkSync(statePath)
    return true
  })
}

async function activeUi() {
  for (;;) {
    const state = readState()
    if (!state) return undefined
    const { instance, raw } = state
    const healthy = instance && pidAlive(instance.pid) && await matchesHealth(instance)
    if (healthy) {
      if (readState()?.raw === raw) return { raw, instance }
    } else if (removeState(raw)) return undefined
  }
}

const idle = { running: false } as const
function publicStatus(instance: z.infer<typeof instanceSchema>) {
  const { pid, host, port, urls, authDisabled, allowRoots, startedAt } = instance
  return { running: true as const, pid, host, port, urls, authDisabled, allowRoots, log, startedAt }
}

export async function uiStatus() {
  const current = await activeUi()
  return current ? publicStatus(current.instance) : idle
}

export async function serveUi(options: UiOptions) {
  if ((await uiStatus()).running) throw Error('GhostMem UI is already running')
  const background = process.env[backgroundEnv] === '1' && typeof process.send === 'function'
  await startUi(options, {
    background,
    ready(instance, launch) {
      coordinated(() => {
        if (readState()) throw Error('Another GhostMem UI instance started concurrently')
        atomic(statePath, JSON.stringify({ ...instance, log }) + '\n')
      })
      if (background && process.connected) process.send?.({ launch: instance.authDisabled ? undefined : launch })
    },
    close(instanceId) {
      const state = readState()
      if (state?.instance?.instanceId === instanceId) removeState(state.raw)
    },
  })
}

function uiArgs({ host, port, open, auth, allowRoots }: UiOptions) {
  return [
    ...(host === undefined ? [] : ['--host', host]),
    ...(port === undefined ? [] : ['--port', String(port)]),
    ...(open === false ? ['--no-open'] : []),
    ...(auth === undefined ? [] : [auth ? '--auth' : '--no-auth']),
    ...(allowRoots ?? []).flatMap((root) => ['--allow-root', root]),
  ]
}

function logTail(fd: number, start: number) {
  const end = fstatSync(fd).size
  const offset = Math.min(end, Math.max(start, end - 4096))
  const tail = Buffer.alloc(end - offset)
  const count = readSync(fd, tail, 0, tail.length, offset)
  return tail.subarray(0, count).toString('utf8').trim()
}

export async function startUiService(options: UiOptions) {
  const existing = await uiStatus()
  if (existing.running) return { ...existing, alreadyRunning: true }

  mkdirSync(home, { recursive: true, mode: 0o700 })
  const fd = openSync(log, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    if (!fstatSync(fd).isFile()) throw Error(`GhostMem UI log must be a regular file: ${log}`)
    fchmodSync(fd, 0o600)
    const logStart = fstatSync(fd).size
    const child = spawn(process.execPath, [process.argv[1], 'ui', 'start', '--foreground', ...uiArgs(options)], {
      detached: true, stdio: ['ignore', fd, fd, 'ipc'], env: { ...process.env, [backgroundEnv]: '1' },
    })
    let startup: { launch?: string } | undefined
    let spawnError: Error | undefined
    let started = false
    child.on('message', (message: { launch?: string }) => { startup = message })
    child.on('error', (error) => { spawnError = error })
    child.unref()
    try {
      const deadline = Date.now() + 6000
      let reason = 'timed out waiting for readiness'
      let exitObservedAt: number | undefined
      while (Date.now() < deadline) {
        const status = await uiStatus()
        if (status.running && status.pid !== child.pid) return { ...status, alreadyRunning: true }
        if (status.running && startup) {
          started = true
          return { ...status, ...(startup.launch ? { launch: startup.launch } : {}) }
        }
        if (spawnError || child.exitCode !== null || child.signalCode !== null) {
          reason = spawnError?.message ?? `child exited (${child.signalCode ?? child.exitCode})`
          // A competing process may have bound the port and still be publishing its state.
          exitObservedAt ??= Date.now()
          if (Date.now() - exitObservedAt >= 500) break
        }
        await delay(50)
      }
      const tail = logTail(fd, logStart)
      throw Error(`GhostMem UI failed to start: ${reason}. Log: ${log}${tail ? `\n${tail}` : ''}`)
    } finally {
      if (!started && child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      if (child.connected) child.disconnect()
    }
  } finally { closeSync(fd) }
}

export async function stopUiService() {
  let current = await activeUi()
  while (current) {
    const { instance: { pid }, raw } = current
    const signaled = coordinated(() => {
      if (readState()?.raw !== raw) return false
      try { process.kill(pid, 'SIGTERM') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      return true
    })
    if (signaled) break
    current = await activeUi()
  }
  if (!current) return { ...idle, stopped: false }

  const { instance: { pid }, raw } = current
  const deadline = Date.now() + 5000
  while (pidAlive(pid)) {
    if (Date.now() >= deadline) throw Error(`GhostMem UI (PID ${pid}) did not stop after SIGTERM. Log: ${log}`)
    await delay(50)
  }
  removeState(raw)
  return { ...idle, stopped: true, pid }
}

export async function restartUiService(options: UiOptions) {
  const prior = readState()?.instance
  await stopUiService()
  return startUiService({
    host: options.host ?? prior?.host,
    port: options.port ?? prior?.port,
    open: options.open,
    auth: options.auth ?? (prior && !prior.authDisabled),
    allowRoots: options.allowRoots ?? prior?.allowRoots,
  })
}
