import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, vi } from 'vitest'

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
  vi.unstubAllEnvs()
})

export async function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-maintenance-')))
  const home = join(root, 'state'), project = join(root, 'repo'), log = join(root, 'prompt.log')
  mkdirSync(project)
  const env = { HOME: root, GHOSTMEM_HOME: home, GHOSTMEM_MACHINE_ID: 'one', NODE_ENV: 'test',
    PATH: dirname(process.execPath) + ':/usr/bin:/bin', GHOSTMEM_AGENT_BIN_PI: resolve('test/fixtures/maintenance-agent.mjs'), TMPDIR: root }
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  vi.resetModules()
  const { bootstrap, openDB, transaction } = await import('../../src/db.js')
  const { linkDetailed, updateConfig, group, createTemplate } = await import('../../src/projects.js')
  const { snapshot } = await import('../../src/config.js')
  const { saveCoreInTx, updateMemoryInTx } = await import('../../src/memory.js')
  const { scheduleTick, expandScopes } = await import('../../src/automation/schedule.js')
  const { work } = await import('../../src/automation/executor.js')
  const { maintenanceApi } = await import('../../src/maintenance/api.js')
  const { proposals, resolve: apply } = await import('../../src/maintenance/review.js')
  bootstrap()
  const db = openDB()
  cleanup = () => { db.close(); rmSync(root, { recursive: true, force: true }) }
  linkDetailed(db, project, {})
  const projectId = snapshot().config.projects[0].id
  const save = (title: string, content = title, extra: Record<string, unknown> = {}) => transaction(db, () =>
    saveCoreInTx(db, { snap: snapshot() }, { tier: 'core', scope_type: 'project', scope_id: projectId, category: 'overview', title, content, ...extra }))
  const cli = resolve('dist/cli.js')
  const run = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env, cwd: root, encoding: 'utf8' })
  const tick = (manual = true) => scheduleTick(db, manual)!
  const execute = () => work(true, new AbortController().signal)
  const api = (path: string, body?: unknown) => {
    const [route, query] = path.split('?')
    return maintenanceApi(db, '/api/maintenance/' + route, body ? 'POST' : 'GET', body ?? {}, new URLSearchParams(query))
  }
  const detail = (id: string) => db.prepare('SELECT * FROM automation_runs WHERE id=?').get(id)!
  const scan = async () => {
    const id = tick()
    await execute()
    return detail(id)
  }
  const prompts = () => readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { db, root, home, project, projectId, log, env, cli, run, save, tick, execute, scan, detail, prompts,
    api, snapshot, updateConfig, group, createTemplate, expandScopes, transaction, updateMemoryInTx,
    proposals: (kind?: string) => proposals(db, kind), apply: (body: unknown, id?: string) => apply(db, body, id) }
}
