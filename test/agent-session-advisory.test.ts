import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { afterEach, expect, test, vi } from 'vitest'
import { detectAgents } from '../src/automation/queue.js'
import { defaultConfig } from '../src/config.js'
import { AgentRunner, extractFinalText, parseAgentOutput, type AgentProvider } from '../src/agent/index.js'
import { macSandbox, requiredHelp, supportsMode } from '../src/agent/adapters.js'

let root: string
afterEach(() => rmSync(root, { recursive: true, force: true }))

function fixture(provider: AgentProvider) {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-advisory-')))
  const home = join(root, 'state'), repo = join(root, 'repo'), dir = join(home, 'agent-sessions', 'advisory', 'test')
  mkdirSync(home)
  mkdirSync(repo, { mode: 0o755 })
  writeFileSync(join(repo, 'code.ts'), 'export const port = 80\n', { mode: 0o444 })
  for (const name of ['.pi/agent/auth.json', '.claude/.credentials.json', '.local/share/opencode/auth.json']) {
    const file = join(root, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '{"api_key":"test-only"}')
  }
  const env = { HOME: root, NODE_ENV: 'test', PATH: dirname(process.execPath) + ':/usr/bin:/bin',
    ['GHOSTMEM_AGENT_BIN_' + provider.toUpperCase()]: resolve('test/fixtures/advisory-agent.mjs') }
  const runner = new AgentRunner({ home, env })
  const request = { provider, mode: 'advisory-readonly', protocol: 'advisory', repoDir: repo, session: { dir }, model: 'test/model', prompt: 'test' } as const
  const calls = () => readFileSync(join(root, 'advisory.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  return { home, repo, dir, runner, request, calls, env }
}

const providers = (['pi', 'claude', 'opencode'] as const).filter(provider => supportsMode(provider, 'advisory-readonly'))
test.each(providers)('%s restores only native history into a new temporary environment', async provider => {
  const f = fixture(provider)
  const mode = statSync(f.repo).mode
  const first = await f.runner.run(f.request)
  const session = { dir: f.dir, id: first.nativeSessionId, resume: true }
  const next = await f.runner.run({ ...f.request, session })
  expect(next.nativeSessionId).toBe(first.nativeSessionId)
  expect(next.result.summary).toBe('Checked 1 token=[REDACTED]')
  const [a, b] = f.calls()
  expect([a.previous, b.previous]).toEqual([0, 1])
  for (const call of [a, b]) {
    expect(call.repo).toBe(f.repo)
    expect(call.authMode).toBe(0o600)
    expect(call.tmp).toBe(join(dirname(call.home), 'tmp'))
    expect(existsSync(call.home)).toBe(false)
    expect(call.args).not.toContain('--no-session')
    expect(call.args).not.toContain('--no-session-persistence')
  }
  expect(a.home).not.toBe(b.home)
  if (provider === 'pi') {
    expect(a.args).toEqual(expect.arrayContaining(['--session-dir', '--session-id', first.nativeSessionId, 'read,grep,find,ls']))
    expect(b.args).toContain(first.nativeSessionId)
  } else if (provider === 'claude') {
    expect(a.args).toEqual(expect.arrayContaining(['--session-id', 'Read,Glob,Grep', '--allowedTools', 'Read', 'Glob', 'Grep']))
    expect(b.args).toContain('--resume')
    expect(b.args).not.toContain('--session-id')
  } else {
    expect(a.args).not.toContain('--session')
    expect(b.args).toEqual(expect.arrayContaining(['--session', first.nativeSessionId, '--archived']))
    expect(a.args).toContain(join(dirname(a.home), 'prompt', 'TASK.md'))
  }
  const file = provider === 'opencode' ? 'opencode.db' : first.nativeSessionId + '.jsonl'
  expect(readdirSync(f.dir)).toEqual([file])
  expect(statSync(join(f.dir, file)).mode & 0o777).toBe(0o600)
  expect(readdirSync(join(f.home, 'agent-runs'))).toEqual([])
  expect(readdirSync(f.repo)).toEqual(['code.ts'])
  expect(statSync(f.repo).mode).toBe(mode)
  expect(statSync(join(f.repo, 'code.ts')).mode & 0o777).toBe(0o444)
  expect(readFileSync(join(f.repo, 'code.ts'), 'utf8')).toBe('export const port = 80\n')
  rmSync(join(f.dir, file))
  await expect(f.runner.run({ ...f.request, session })).rejects.toMatchObject({ code: 'invalid_session' })
  expect(f.calls()).toHaveLength(2)
})

test.each(providers)('%s checks advisory-specific capabilities and model support', async provider => {
  const f = fixture(provider)
  const flags = requiredHelp(provider, 'advisory-readonly')
  expect(flags).not.toContain('--no-session')
  expect(flags).not.toContain('--no-session-persistence')
  for (const flag of [provider === 'pi' ? '--session-dir' : provider === 'claude' ? '--resume' : '--session', '--model']) {
    writeFileSync(join(f.home, 'omit'), flag)
    await expect(f.runner.run(f.request)).rejects.toMatchObject({ code: 'agent_unavailable' })
  }
  expect(existsSync(join(root, 'advisory.log'))).toBe(false)
})

test.each(['codex', 'gemini'] as const)('%s rejects advisory mode before execution', async provider => {
  const f = fixture(provider)
  await expect(f.runner.run(f.request)).rejects.toMatchObject({ code: 'unsafe_provider' })
})

test('rejects unsafe workspace overlap before creating or deleting directories', async () => {
  const f = fixture('claude')
  for (const repoDir of [root, f.home, join(f.repo, 'code.ts'), join(root, 'missing')]) {
    await expect(f.runner.run({ ...f.request, repoDir })).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(existsSync(join(f.home, 'agent-runs'))).toBe(false)
})

test.runIf(providers.includes('pi'))('corrupted history and mismatched transport identities cannot silently create another session', async () => {
  const f = fixture('pi')
  const first = await f.runner.run(f.request)
  const session = { dir: f.dir, id: first.nativeSessionId, resume: true }
  const path = join(f.dir, first.nativeSessionId + '.jsonl')
  const history = readFileSync(path, 'utf8')
  writeFileSync(join(root, 'advisory.log.bad-id'), '')
  await expect(f.runner.run({ ...f.request, session })).rejects.toMatchObject({ code: 'invalid_session' })
  expect(readFileSync(path, 'utf8')).toBe(history)
  writeFileSync(path, '{}')
  await expect(f.runner.run({ ...f.request, session })).rejects.toMatchObject({ code: 'invalid_session' })
  expect(f.calls()).toHaveLength(2)
  expect(readdirSync(join(f.home, 'agent-runs'))).toEqual([])
})

test.each(['credential', 'account', 'env_secret', 'unknown_storage', 'auth'])('OpenCode refuses populated %s', async table => {
  const f = fixture('opencode')
  writeFileSync(join(f.home, 'extra.sql'), 'CREATE TABLE ' + table + '(data TEXT); INSERT INTO ' + table + " VALUES ('fixture')")
  await expect(f.runner.run(f.request)).rejects.toMatchObject({ code: 'invalid_session' })
  expect(readdirSync(f.dir)).toEqual([])
  expect(readdirSync(join(f.home, 'agent-runs'))).toEqual([])
})

test('OpenCode rejects an unknown user_version', async () => {
  const f = fixture('opencode')
  writeFileSync(join(f.home, 'extra.sql'), 'PRAGMA user_version=99')
  await expect(f.runner.run(f.request)).rejects.toMatchObject({ code: 'invalid_session' })
})

test.each(providers.filter(provider => provider !== 'opencode'))('%s validates every JSONL record and nested credential keys', async provider => {
  const f = fixture(provider)
  const first = await f.runner.run(f.request)
  const path = join(f.dir, first.nativeSessionId + '.jsonl')
  const original = readFileSync(path, 'utf8')
  const session = { dir: f.dir, id: first.nativeSessionId, resume: true }
  const records = ['[]', 'malformed', JSON.stringify({ sessionId: 'wrong' }), JSON.stringify({ cwd: root }),
    ...['apiKey', 'accessToken', 'refreshToken', 'oauthAccount', 'credentials'].map(key => JSON.stringify({ nested: [{ [key]: 'test' }] }))]
  for (const record of records) {
    writeFileSync(path, original + record + '\n')
    await expect(f.runner.run({ ...f.request, session })).rejects.toMatchObject({ code: 'invalid_session' })
  }
  writeFileSync(path, provider === 'claude' ? '{"type":"assistant"}\n' : original + '{"type":"message"}\n')
  await expect(f.runner.run({ ...f.request, session })).rejects.toMatchObject({ code: 'invalid_session' })
  expect(f.calls()).toHaveLength(1)
})

test.each(['agent-sessions', 'agent-sessions/advisory', 'agent-sessions/advisory/test', 'agent-sessions/advisory/test/native'])('rechecks %s after dispatch before writing history', async part => {
  const f = fixture('claude')
  const path = join(f.home, part)
  const dir = join(f.dir, 'native')
  const before = statSync(f.repo)
  await expect(f.runner.run({ ...f.request, session: { dir }, beforeSessionSave() {
    renameSync(path, path + '.original')
    symlinkSync(f.repo, path)
  } })).rejects.toMatchObject({ code: 'invalid_session' })
  expect(readdirSync(f.repo)).toEqual(['code.ts'])
  expect(statSync(f.repo).mtimeMs).toBe(before.mtimeMs)
  expect(readdirSync(join(f.home, 'agent-runs'))).toEqual([])
})

test.each(['linux', 'darwin'] as const)('Pi fails closed on %s without repository protection, including auto detection', async platform => {
  const f = fixture('pi')
  const env: NodeJS.ProcessEnv = { ...f.env, GHOSTMEM_HOME: f.home, GHOSTMEM_AGENT_BIN_CLAUDE: resolve('test/fixtures/advisory-agent.mjs') }
  const runner = new AgentRunner({ env, platform })
  const original = fs.accessSync
  const access = vi.spyOn(fs, 'accessSync').mockImplementation((path, mode) => {
    if (path === macSandbox) throw Error('sandbox unavailable')
    return original(path, mode)
  })
  syncBuiltinESMExports()
  try {
    expect(supportsMode('pi', 'advisory-readonly', platform)).toBe(false)
    await expect(runner.capabilities('pi', 'advisory-readonly')).rejects.toMatchObject({ code: 'unsafe_provider' })
    await expect(runner.run(f.request)).rejects.toMatchObject({ code: 'unsafe_provider' })
    expect(existsSync(join(f.home, 'agent-runs'))).toBe(false)
    const snap = { path: '', hash: '', config: defaultConfig() }
    const agents = await detectAgents(snap, { env, platform, mode: 'advisory-readonly' })
    expect(agents.providers).toContainEqual({ provider: 'pi', available: false, reason: 'unsafe_provider' })
    expect(agents.current).toBe('claude')
    expect((await runner.run({ ...f.request, provider: 'auto' })).provider).toBe('claude')
    expect(f.calls().map(call => call.provider)).toEqual(['claude'])
    const legacy = join(root, 'legacy-pi')
    const help = requiredHelp('pi', 'stdin').join(' ') + ' --tools'
    writeFileSync(legacy, [
      '#!/usr/bin/env node',
      "if (process.argv.includes('--help')) console.log(" + JSON.stringify(help) + ')',
      "else if (process.argv.includes('--version')) console.log('1.0')",
      "else if (process.argv.includes('--no-tools')) console.log(JSON.stringify({schema:'ghostmem.import.v1',proposals:[]}))",
      "else console.log(JSON.stringify({schema:'ghostmem.maintenance.v1',summary:'ok',operations:[]}))",
    ].join('\n'), { mode: 0o700 })
    env.GHOSTMEM_AGENT_BIN_PI = legacy
    for (const mode of ['stdin', 'explore-readonly'] as const) {
      expect(supportsMode('pi', mode, platform)).toBe(true)
      expect((await runner.capabilities('pi', mode)).provider).toBe('pi')
      expect((await detectAgents(snap, { env, platform, mode })).current).toBe('pi')
    }
    expect((await runner.run({ provider: 'pi', mode: 'stdin', protocol: 'import', prompt: 'test' })).provider).toBe('pi')
    expect((await runner.run({ provider: 'pi', mode: 'explore-readonly', protocol: 'maintenance', prompt: 'test',
      snapshotFiles: [{ relativePath: 'INDEX.md', content: 'index' }, { relativePath: 'items/M001.md', content: 'memory' }] })).provider).toBe('pi')
  } finally {
    access.mockRestore()
    syncBuiltinESMExports()
  }
})

test('independent probe refuses to clean a replacement agent-runs ancestor', async () => {
  const f = fixture('claude')
  const runs = join(f.home, 'agent-runs')
  const external = join(root, 'external')
  const pending = f.runner.capabilities('claude', 'advisory-readonly')
  const name = readdirSync(runs)[0]
  const fake = join(external, name)
  mkdirSync(fake, { recursive: true, mode: 0o700 })
  const marker = join(fake, 'preserve.txt')
  // The replacement has the exact probe name so a cleanup without ancestor checks would remove it.
  writeFileSync(marker, 'untouched')
  fs.chmodSync(fake, 0o500)
  const before = statSync(fake)
  renameSync(runs, runs + '.old')
  symlinkSync(external, runs)
  try {
    await expect(pending).rejects.toMatchObject({ code: 'invalid_session' })
    expect(readFileSync(marker, 'utf8')).toBe('untouched')
    expect(statSync(fake).mode).toBe(before.mode)
    expect(statSync(fake).mtimeMs).toBe(before.mtimeMs)
    expect(readdirSync(fake)).toEqual(['preserve.txt'])
  } finally { fs.chmodSync(fake, 0o700) }
})

test('session metadata is accepted only from trusted transport events', () => {
  const metadata: { nativeSessionId?: string } = {}
  const raw = JSON.stringify({ schema: 'ghostmem.advisory.v1', sessionID: 'ses_fake' })
  expect(extractFinalText('opencode', raw, metadata)).toBe(raw)
  expect(metadata.nativeSessionId).toBeUndefined()
  expect(() => parseAgentOutput('advisory', raw)).toThrow()
  const event = (sessionID: string) => JSON.stringify({ type: 'text', sessionID, part: { type: 'text', text: raw } })
  expect(() => extractFinalText('opencode', [event('ses_first'), event('ses_second')].join('\n'), metadata)).toThrow()
})
