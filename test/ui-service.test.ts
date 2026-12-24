import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, test } from 'vitest'

const cli = resolve('dist/cli.js')
const exec = promisify(execFile)
let cwd: string, state: string, stateFile: string, env: NodeJS.ProcessEnv

beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-ui-service-')))
  const home = join(cwd, 'home')
  mkdirSync(home)
  state = join(cwd, 'state')
  stateFile = join(state, 'ui.json')
  env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, GHOSTMEM_HOME: state, NODE_ENV: 'test' }
})

function run(...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, [cli, 'ui', ...args], { cwd, env, encoding: 'utf8', timeout: 8000 }))
}

afterEach(() => {
  try { if (existsSync(stateFile)) run('stop') } finally { rmSync(cwd, { recursive: true, force: true }) }
})

function health(port: number, headers: Record<string, string> = {}, method = 'GET') {
  return new Promise<{ status: number | undefined; body: unknown; cache: string | undefined }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path: '/api/health', headers, method, agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body), cache: res.headers['cache-control'] }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('detached UI reports verified status, hands out one bootstrap URL, and stops cleanly', async () => {
  const { launch, ...started } = run('start', '--port', '0', '--no-open', '--auth', '--allow-root', cwd)
  expect(started).toMatchObject({ running: true, host: '127.0.0.1', authDisabled: false, allowRoots: [cwd], log: join(state, 'ui.log') })
  expect(started.port).toBeGreaterThan(0)
  expect(started.urls).toEqual([`http://127.0.0.1:${started.port}/`])
  expect(launch).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=[\w-]+$/)
  expect((await fetch(started.urls[0])).status).toBe(200)
  expect((await fetch(new URL('/api/overview', launch))).status).toBe(401)
  expect(run('status')).toEqual(started)
  expect(run('start', '--no-open')).toEqual({ ...started, alreadyRunning: true })
  const saved = readFileSync(stateFile, 'utf8')
  expect(JSON.parse(saved)).toEqual({ ...Object.fromEntries(Object.entries(started).filter(([key]) => key !== 'running')), instanceId: expect.any(String) })
  expect(statSync(stateFile).mode & 0o777).toBe(0o600)
  expect(statSync(started.log).mode & 0o777).toBe(0o600)
  expect(saved).not.toMatch(/token|launch/)
  expect(readFileSync(started.log, 'utf8')).not.toMatch(/#token=/)
  expect(await health(started.port)).toEqual({ status: 200, cache: 'no-store', body: { ok: true, pid: started.pid, instanceId: JSON.parse(saved).instanceId } })
  expect((await health(started.port, { Host: `localhost:${started.port}` })).status).toBe(403)
  expect((await health(started.port, {}, 'POST')).status).toBe(405)
  const token = new URLSearchParams(new URL(launch).hash.slice(1)).get('token')
  const bootstrap = () => fetch(new URL('/api/auth/bootstrap', launch), {
    method: 'POST', headers: { Origin: new URL(launch).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  })
  expect((await bootstrap()).status).toBe(200)
  expect((await bootstrap()).status).toBe(401)
  expect(run('stop')).toEqual({ running: false, stopped: true, pid: started.pid })
  expect(() => process.kill(started.pid, 0)).toThrow(/ESRCH/)
  await expect(health(started.port)).rejects.toMatchObject({ code: 'ECONNREFUSED' })
  expect(existsSync(stateFile)).toBe(false)
  expect(run('status')).toEqual({ running: false })
  expect(run('stop')).toEqual({ running: false, stopped: false })
}, 15_000)

test('restart retains the active settings and applies only explicit overrides', async () => {
  const first = run('start', '--host', 'localhost', '--port', '0', '--no-open', '--no-auth', '--allow-root', cwd)
  expect((await health(first.port)).status).toBe(200)
  const second = run('restart', '--no-open')
  expect(second).toMatchObject({ running: true, host: 'localhost', port: first.port, authDisabled: true, allowRoots: [cwd] })
  expect(second.pid).not.toBe(first.pid)
  expect(() => process.kill(first.pid, 0)).toThrow(/ESRCH/)
  const newRoot = join(cwd, 'another-root')
  mkdirSync(newRoot)
  const third = run('restart', '--no-open', '--host', '127.0.0.1', '--port', '0', '--auth', '--allow-root', newRoot)
  expect(third).toMatchObject({ running: true, host: '127.0.0.1', authDisabled: false, allowRoots: [newRoot] })
  expect(third.pid).not.toBe(second.pid)
  expect(third.launch).toMatch(/#token=/)
  expect(run('status')).toMatchObject({ pid: third.pid, port: third.port })
}, 20_000)

test('stale state is removed and stop never signals an unrelated PID', async () => {
  const ui = spawn(process.execPath, [cli, 'ui', '--no-open', '--no-auth', '--port', '0'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = once(ui, 'close')
  try {
    const [output] = await once(ui.stdout, 'data') as [Buffer]
    const port = Number(/127\.0\.0\.1:(\d+)/.exec(output.toString())?.[1])
    expect(port).toBeGreaterThan(0)
    expect(existsSync(stateFile)).toBe(false)
    const stale = { instanceId: '03a41b79-2243-467e-95ed-cf131e81db08', pid: ui.pid, host: '127.0.0.1', port,
      authDisabled: true, allowRoots: [], urls: [`http://127.0.0.1:${port}/`], log: join(state, 'ui.log'), startedAt: new Date().toISOString() }
    for (const args of [['status'], ['stop']]) {
      writeFileSync(stateFile, JSON.stringify(stale), { mode: 0o600 })
      expect(run(...args)).toEqual(args[0] === 'stop' ? { running: false, stopped: false } : { running: false })
      expect(existsSync(stateFile)).toBe(false)
      expect((await health(port)).status).toBe(200)
    }
    const unrelated = spawn(process.execPath, ['-e', ''], { cwd, env })
    await once(unrelated, 'exit')
    writeFileSync(stateFile, JSON.stringify({ ...stale, pid: unrelated.pid }), { mode: 0o600 })
    expect(run('status')).toEqual({ running: false })
    expect(existsSync(stateFile)).toBe(false)
  } finally { ui.kill('SIGTERM'); await closed }
}, 15_000)

test('concurrent starts publish one managed process and an occupied port reports the startup error', async () => {
  const args = [cli, 'ui', 'start', '--port', '0', '--no-open']
  const results = await Promise.all([1, 2].map(async () => {
    const { stdout } = await exec(process.execPath, args, { cwd, env, timeout: 8000 })
    return JSON.parse(stdout)
  }))
  expect(results[0].pid).toBe(results[1].pid)
  expect(results.filter((result) => result.alreadyRunning)).toHaveLength(1)
  const { port } = run('status')
  const failed = spawnSync(process.execPath, [cli, 'ui', 'start', '--port', String(port), '--no-open'], {
    cwd, env: { ...env, GHOSTMEM_HOME: join(cwd, 'other-state') }, encoding: 'utf8', timeout: 8000,
  })
  expect(failed.status).toBe(1)
  expect(failed.stderr).toMatch(/GhostMem UI failed to start:.*\n.*EADDRINUSE/s)
  expect(run('status')).toMatchObject({ running: true, port })
}, 15_000)
