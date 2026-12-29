import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import {
  AgentError, AgentRunner, adapters, adapterInvocation, isolatedEnvironment, OPENCODE_PROMPT_MESSAGE, parseAgentOutput, resolveAgentExecutable,
  type AgentProtocol, type AgentProvider, type AgentRunRequest,
} from '../src/agent/index.js'
import { agentProviders } from '../src/agent/types.js'
import { clearAgentProbeCache, detectAgents } from '../src/automation/queue.js'
import { defaultConfig } from '../src/config.js'

const projectId = '01989a00-0000-7000-8000-000000000001'
const forgedProjectId = '01989a00-0000-7000-8000-000000000002'
const target = { scope_type: 'project', scope_id: projectId, locality: 'portable' } as const
const context = { targets: [target], refs: ['M001'] }
const importResponse = {
  schema: 'ghostmem.import.v1',
  proposals: [{
    ...target, category: 'architecture', topic: null, title: 'Fixture title',
    summary: 'Fixture summary', content: 'Body with api_key=fixture-secret-value', tags: ['fixture'], confidence: 0.9,
  }],
}
const maintenanceResponse = {
  schema: 'ghostmem.maintenance.v1',
  summary: '整理结果',
  operations: [{ action: 'update', targets: ['M001'], fields: { category: 'architecture' }, reason: '调整分类' }],
}

const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

function shimSource(provider: AgentProvider) {
  return `#!${process.execPath}
'use strict'
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const provider = ${JSON.stringify(provider)};
const scenario = JSON.parse(fs.readFileSync(path.join(process.env.TMPDIR, 'scenario.json'), 'utf8'));
const args = process.argv.slice(2);
const ghostKeys = () => Object.keys(process.env).filter((key) => key.toUpperCase().startsWith('GHOSTMEM_'));
function log(entry) {
  const forbidden = Object.keys(process.env).filter(key => /^(NODE_OPTIONS|NODE_PATH|OPENCODE_CONFIG_CONTENT|GEMINI_CLI_HOME|CLAUDE_INJECT|AWS_CONFIG_FILE|SAFE_MARKER|SHIM_SCENARIO_FILE)$/.test(key));
  fs.appendFileSync(scenario.log, JSON.stringify({ provider, args, forbidden, apiKey: process.env.OPENAI_API_KEY, ...entry }) + '\\n');
}
function config(file) {
  try { return { content: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777 }; }
  catch { return null; }
}
if (args[0] === '--version') {
  log({ kind: 'version', envGhost: ghostKeys() });
  console.log(scenario.version ?? 'mock-cli 1.0.0');
  process.exit(0);
}
if (args.at(-1) === '--help') {
  if (scenario.preflightWritesAuth && process.env.PI_CODING_AGENT_DIR) {
    fs.writeFileSync(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json'), '{}');
  }
  log({ kind: 'help', envGhost: ghostKeys(), owner: config(path.join(process.cwd(), '..', '.owner.json')) });
  const flags = scenario.helpFlags.filter((flag) => !(scenario.omitHelp || []).includes(flag));
  process.stdout.write('mock-cli help\\n' + flags.join(' ') + '\\n');
  process.exit(scenario.helpExit ?? 0);
}
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', main);
function main() {
  const names = ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME',
    'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'NODE_ENV', 'PATH'];
  const entry = {
    owner: config(path.join(process.cwd(), '..', '.owner.json')),
    kind: 'main', cwd: process.cwd(), cwdMode: fs.statSync(process.cwd()).mode & 0o777,
    cwdEntries: fs.readdirSync(process.cwd()), envGhost: ghostKeys(),
    envSelected: Object.fromEntries(names.map((name) => [name, process.env[name] ?? null])), stdin: input,
    configs: {
      claude: config(path.join(process.env.CLAUDE_CONFIG_DIR, 'settings.json')),
      piAuth: config(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json')),
      codex: config(path.join(process.env.CODEX_HOME, 'config.toml')),
      opencode: config(process.env.OPENCODE_CONFIG),
      gemini: config(path.join(process.env.HOME, '.gemini', 'settings.json')),
    },
  };
  const fileIndex = args.indexOf('--file');
  if (fileIndex >= 0) {
    const file = args[fileIndex + 1];
    entry.file = { path: file, content: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777 };
  }
  log(entry);
  if (scenario.mode === 'nonzero') {
    process.stderr.write('token=fixture-stderr-secret\\n');
    process.exitCode = 7;
    return;
  }
  if (scenario.mode === 'overflow') {
    process.stdout.write(Buffer.alloc(2 * 1024 * 1024 + 100, 'x'));
    return;
  }
  if (scenario.mode === 'hang') {
    process.on('SIGTERM', () => {});
    const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
    log({ kind: 'child', childPid: child.pid });
    setInterval(() => {}, 1000);
    return;
  }
  if (scenario.stderrSize) {
    process.stderr.write('x'.repeat(scenario.stderrSize) + 'TAIL_MARKER');
  } else {
    process.stderr.write('status note token=fixture-note-secret\\n');
  }
  let output = typeof scenario.response === 'string' ? scenario.response : JSON.stringify(scenario.response);
  if (scenario.style === 'fenced') output = '\`\`\`json\\n' + output + '\\n\`\`\`';
  if (scenario.prefix) output = scenario.prefix + output;
  if (scenario.suffix) output = output + scenario.suffix;
  if (scenario.wrapper === 'pi-jsonl') {
    output = [
      JSON.stringify({ type: 'turn_start' }),
      JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: output }] } }),
    ].join('\\n');
  } else if (scenario.wrapper === 'claude') {
    output = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: output });
  } else if (scenario.wrapper === 'codex-jsonl') {
    output = [
      JSON.stringify({ type: 'thread.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'item-1', type: 'agent_message', text: output } }),
      JSON.stringify({ type: 'turn.completed' }),
    ].join('\\n');
  } else if (scenario.wrapper === 'opencode-jsonl') {
    output = [
      JSON.stringify({ type: 'step_start' }),
      JSON.stringify({ type: 'text', part: { type: 'text', text: output } }),
      JSON.stringify({ type: 'step_finish' }),
    ].join('\\n');
  } else if (scenario.wrapper === 'gemini') {
    output = JSON.stringify({ response: output, stats: { fixture: true } });
  }
  process.stdout.write(output);
}
`
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-agent-runner-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'state'), hostHome = join(root, 'host-home'), emptyBin = join(root, 'empty-bin')
  const log = join(root, 'calls.jsonl'), scenarioFile = join(root, 'scenario.json')
  for (const directory of [hostHome, emptyBin]) mkdirSync(directory, { recursive: true })
  const shims = {} as Record<AgentProvider, string>
  const bin = join(root, 'shims')
  mkdirSync(bin)
  for (const provider of agentProviders) {
    const file = join(bin, 'shim-' + provider + '.cjs')
    writeFileSync(file, shimSource(provider), { mode: 0o755 })
    chmodSync(file, 0o755)
    shims[provider] = file
  }
  const allHelpFlags = [...new Set(agentProviders.flatMap((provider) => adapters[provider].requiredHelp))]
  const scenario: Record<string, unknown> = {
    log, response: importResponse, helpFlags: allHelpFlags,
  }
  writeFileSync(scenarioFile, JSON.stringify(scenario))
  writeFileSync(log, '')
  const baseEnv = {
    PATH: emptyBin, HOME: hostHome, TMPDIR: root, NODE_ENV: 'test', SAFE_MARKER: 'preserved',
    GHOSTMEM_HOME: '/tmp/x', GHOSTMEM_SECRET: 'must-not-leak', SHIM_SCENARIO_FILE: scenarioFile,
    NODE_OPTIONS: '--require=/tmp/evil.js', NODE_PATH: '/tmp/x', OPENCODE_CONFIG_CONTENT: '{}',
    CLAUDE_INJECT: 'x', AWS_CONFIG_FILE: '/tmp/x', GEMINI_CLI_HOME: '/tmp/x', OPENAI_API_KEY: 'fixture-key',
    OPENCODE_CONFIG: '/tmp/x', CLAUDE_CONFIG_DIR: '/tmp/x', CODEX_HOME: '/tmp/x', PI_CODING_AGENT_DIR: '/tmp/x',
  }
  function configure(patch: Record<string, unknown>) {
    Object.assign(scenario, patch)
    writeFileSync(scenarioFile, JSON.stringify(scenario))
  }
  function runner(providers: readonly AgentProvider[] = agentProviders, extra: Record<string, string> = {}) {
    const env: NodeJS.ProcessEnv = { ...baseEnv, ...extra }
    for (const provider of providers)
      env['GHOSTMEM_AGENT_BIN_' + provider.toUpperCase()] = shims[provider]
    return new AgentRunner({ home: state, env })
  }
  function calls() {
    return readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>)
  }
  function clearCalls() { writeFileSync(log, '') }
  return { root, state, hostHome, log, scenarioFile, shims, configure, runner, calls, clearCalls }
}

function request(provider: AgentProvider | 'auto', protocol: AgentProtocol = 'import', overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    protocol, mode: protocol === 'import' ? 'stdin' : 'explore-readonly',
    ...(protocol === 'maintenance' && { snapshotFiles: [
      { relativePath: 'INDEX.md', content: 'M001' }, { relativePath: 'items/M001.md', content: 'example' },
    ] }),
    prompt: 'Produce the requested JSON for fixture notes.\n$(touch /tmp/ghostmem-should-not-exist) ; echo literal',
    provider, model: 'gpt:test@v1', timeoutMs: 10_000, context, ...overrides,
  } as AgentRunRequest
}

test('all five adapters run non-interactively with exact argv, isolated env, private empty workdirs and redaction', async () => {
  const expectedArgs: Record<AgentProvider, (work: string) => string[]> = {
    pi: () => ['--print', '--mode', 'json', '--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-mcp', '--no-approve', '--model', 'gpt:test@v1'],
    claude: () => ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--model', 'gpt:test@v1'],
    codex: (work) => ['exec', '-C', work, '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--json', '--color', 'never', '--model', 'gpt:test@v1', '-'],
    opencode: (work) => ['run', '--standalone', '--format', 'json', '--agent', 'ghostmem-readonly', '--archived', '--model', 'gpt:test@v1', '--file', join(work, 'prompt.md'), OPENCODE_PROMPT_MESSAGE],
    gemini: () => ['-p', '--output-format', 'json', '--approval-mode', 'plan', '--model', 'gpt:test@v1'],
  }
  for (const provider of agentProviders) {
    const f = fixture()
    f.configure({ helpFlags: adapters[provider].requiredHelp })
    const runId = 'run-' + provider
    const req = request(provider, 'import', { runId })
    const result = await f.runner([provider]).run(req)
    expect(result.provider).toBe(provider)
    expect(result.model).toBe('gpt:test@v1')
    expect(result.protocol).toBe('import')
    expect(result.exitCode).toBe(0)
    expect((result.result as any).proposals[0].content).toBe('Body with api_key=[REDACTED]')
    expect(result.stderrTail).toContain('token=[REDACTED]')
    expect(JSON.stringify(result)).not.toContain('fixture-secret-value')
    expect(JSON.stringify(result)).not.toContain('fixture-note-secret')

    const calls = f.calls()
    expect(calls.map((call) => call.kind).sort()).toEqual(['help', 'main', 'version'])
    for (const call of calls) {
      expect(call.envGhost).toEqual([])
      expect(call.forbidden).toEqual([])
      expect(call.apiKey).toBe('fixture-key')
    }
    const helpArgs = { codex: ['exec', '--help'], opencode: ['run', '--help'] }
    expect(calls.find(call => call.kind === 'help')!.args).toEqual(
      provider === 'codex' || provider === 'opencode' ? helpArgs[provider] : ['--help'])
    const main = calls.find((call) => call.kind === 'main')!
    const work = join(f.state, 'agent-runs', runId, 'work')
    const runRoot = join(f.state, 'agent-runs', runId)
    expect(main.cwd).toBe(work)
    expect(main.cwdMode).toBe(0o700)
    expect(main.cwdEntries).toEqual(provider === 'opencode' ? ['prompt.md'] : [])
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR'])
      expect(main.envSelected[key], key).toMatch(relative(f.root, runRoot))
    expect(main.envSelected.HOME).not.toBe(f.hostHome)
    expect(main.envSelected.NODE_ENV).toBe('production')
    expect(main.args).toEqual(expectedArgs[provider](work))
    const argvText = main.args.join(' ')
    expect(argvText).not.toMatch(/danger-full-access|bypassPermissions|--yolo|--allow-all|auto-approve|approval-mode default|--full-auto/)
    if (provider === 'opencode') {
      expect(main.stdin).toBe('')
      expect(main.file).toMatchObject({ path: join(work, 'prompt.md'), content: req.prompt, mode: 0o600 })
      expect(main.args.at(-1)).toBe(OPENCODE_PROMPT_MESSAGE)
      const config = JSON.parse(main.configs.opencode.content)
      expect(main.configs.opencode.mode).toBe(0o600)
      expect(config.mcp).toEqual({})
      expect(config.tools).toEqual({ '*': false })
      expect(config.agent['ghostmem-readonly']).toMatchObject({ tools: { '*': false }, permission: { '*': 'deny' } })
    } else {
      expect(main.stdin).toBe(req.prompt)
    }
    if (provider === 'codex') {
      expect(main.configs.codex.mode).toBe(0o600)
      expect(main.configs.codex.content).toContain('[mcp_servers]')
      expect(main.configs.codex.content).toContain('codex_hooks = false')
    }
    if (provider === 'gemini') {
      expect(main.configs.gemini.mode).toBe(0o600)
      expect(JSON.parse(main.configs.gemini.content)).toEqual({ mcpServers: {}, tools: { allowed: [], exclude: ['*'] } })
    }
    if (provider !== 'codex') expect(main.configs.codex).toBeNull()
    if (provider !== 'gemini') expect(main.configs.gemini).toBeNull()
    if (provider !== 'opencode') expect(main.configs.opencode).toBeNull()
    expect(existsSync(runRoot)).toBe(false)
    expect(existsSync(join(f.state, 'agent-runs'))).toBe(true)
    expect(readdirSync(join(f.state, 'agent-runs'))).toEqual([])
  }
  for (const provider of agentProviders) {
    const invocation = adapterInvocation(provider, '/fixture/work', '', 'prompt')
    expect(invocation.args).not.toContain('--model')
  }
})

test('provider transport wrappers unwrap only final assistant text and still enforce the strict JSON contract', async () => {
  const wrappers: Partial<Record<AgentProvider, string>> = {
    pi: 'pi-jsonl', claude: 'claude', codex: 'codex-jsonl', opencode: 'opencode-jsonl', gemini: 'gemini',
  }
  for (const provider of agentProviders) {
    const f = fixture()
    f.configure({ helpFlags: adapters[provider].requiredHelp, wrapper: wrappers[provider], style: 'fenced' })
    const result = await f.runner([provider]).run(request(provider))
    expect((result.result as any).proposals[0].title).toBe('Fixture title')
    expect(f.calls().filter((call) => call.kind === 'main')).toHaveLength(1)
  }
  const f = fixture()
  f.configure({ helpFlags: adapters.claude.requiredHelp, wrapper: 'claude', prefix: 'Extra prose before the contract: ' })
  await expect(f.runner(['claude']).run(request('claude'))).rejects.toMatchObject({ code: 'invalid_output' })
})

test('auto selection follows pi, claude, codex, opencode, gemini and never probes later providers after a match', async () => {
  const f = fixture()
  const subsets: AgentProvider[][] = [
    ['pi', 'claude', 'codex', 'opencode', 'gemini'],
    ['claude', 'codex', 'opencode', 'gemini'],
    ['codex', 'opencode', 'gemini'],
    ['opencode', 'gemini'],
    ['gemini'],
  ]
  for (const [index, providers] of subsets.entries()) {
    f.clearCalls()
    const result = await f.runner(providers).run(request('auto', 'import', { runId: 'auto-' + index }))
    const expected = providers[0]
    expect(result.provider).toBe(expected)
    const mainCalls = f.calls().filter((call) => call.kind === 'main')
    expect(mainCalls.map((call) => call.provider)).toEqual([expected])
    expect(new Set(f.calls().map((call) => call.provider))).toEqual(new Set([expected]))
  }
  f.clearCalls()
  await expect(f.runner(['claude']).run(request('pi'))).rejects.toMatchObject({ code: 'agent_unavailable' })
  expect(f.calls()).toEqual([])
  f.clearCalls()
  await expect(f.runner([]).run(request('auto'))).rejects.toMatchObject({ code: 'agent_unavailable' })
  expect(f.calls()).toEqual([])
})

test('missing required read-only switches fail closed and fixed provider selection never falls back', async () => {
  const sentinels: Record<AgentProvider, string> = {
    pi: '--no-approve', claude: '--strict-mcp-config', codex: '--ephemeral', opencode: '--archived', gemini: 'plan',
  }
  for (const provider of agentProviders) {
    const f = fixture()
    f.configure({ helpFlags: adapters[provider].requiredHelp, omitHelp: [sentinels[provider]] })
    await expect(f.runner([provider]).run(request(provider))).rejects.toMatchObject({ code: 'agent_unavailable' })
    expect(f.calls().some((call) => call.kind === 'main')).toBe(false)
    const failures = f.calls()
    expect(failures.map((call) => call.kind).sort()).toEqual(['help', 'version'])
  }
  const f = fixture()
  f.configure({ omitHelp: ['--no-approve'] })
  await expect(f.runner().run(request('pi'))).rejects.toMatchObject({ code: 'agent_unavailable' })
  expect(f.calls().some((call) => call.kind === 'main')).toBe(false)
  f.clearCalls()
  const fallback = await f.runner().run(request('auto', 'import', { runId: 'auto-after-unsafe-pi' }))
  expect(fallback.provider).toBe('claude')
  expect(f.calls().filter((call) => call.kind === 'main').map((call) => call.provider)).toEqual(['claude'])
})

test('help requires whole argument tokens, including short switches and choice names', async () => {
  const f = fixture()
  for (const [provider, flag, impostor] of [
    ['pi', '--no-tools', '--no-tools-extra'], ['codex', '--sandbox', 'prefix--sandbox'],
    ['opencode', '--file', '--file2'], ['claude', '-p', '--print'], ['gemini', 'plan', 'planning'],
  ] as const) {
    f.configure({ helpFlags: adapters[provider].requiredHelp.map(value => value === flag ? impostor : value) })
    await expect(f.runner([provider]).run(request(provider))).rejects.toMatchObject({ code: 'agent_unavailable' })
  }
  expect(f.calls().some(call => call.kind === 'main')).toBe(false)
})

test('binary overrides are test-only and production ignores them completely', async () => {
  const f = fixture()
  f.configure({ helpFlags: adapters.pi.requiredHelp })
  const production = f.runner(['pi'], { NODE_ENV: 'production' })
  await expect(production.run(request('pi'))).rejects.toMatchObject({ code: 'agent_unavailable' })
  await expect(production.run(request('auto'))).rejects.toMatchObject({ code: 'agent_unavailable' })
  expect(f.calls()).toEqual([])
})

test('strict output parsing accepts whole JSON or one JSON fence and rejects prose, mixed fences, invalid categories and forged targets', async () => {
  const f = fixture()
  f.configure({ helpFlags: adapters.pi.requiredHelp })
  const direct = await f.runner(['pi']).run(request('pi'))
  expect((direct.result as any).schema).toBe('ghostmem.import.v1')
  f.configure({ style: 'fenced' })
  expect(((await f.runner(['pi']).run(request('pi'))).result as any).proposals[0].title).toBe('Fixture title')
  f.configure({ style: undefined, response: maintenanceResponse, helpFlags: [...adapters.pi.requiredHelp, '--tools'] })
  const maintenance = await f.runner(['pi']).run(request('pi', 'maintenance'))
  expect((maintenance.result as any).operations[0]).toMatchObject({ action: 'update', targets: ['M001'] })

  f.configure({ style: undefined, response: importResponse, prefix: 'Here is your JSON:', suffix: '' })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'invalid_output' })
  f.configure({ prefix: '', suffix: '\nTrailing commentary.' })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'invalid_output' })
  const text = JSON.stringify(importResponse)
  f.configure({ response: '```json\n' + text + '\n```\n```json\n' + text + '\n```', suffix: '' })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'invalid_output' })
  f.configure({ response: { ...importResponse, extra: true } })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'invalid_output' })
  f.configure({ response: { ...importResponse, proposals: [{ ...importResponse.proposals[0], category: 'ops' }] } })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'invalid_output' })
  f.configure({ response: { ...importResponse, proposals: [{ ...importResponse.proposals[0], scope_id: forgedProjectId }] } })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'invalid_target' })
  f.configure({ response: { ...importResponse, proposals: [{ ...importResponse.proposals[0], locality: 'machine', scope_type: 'global', scope_id: 'global' }] } })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'invalid_output' })
  for (const [patch, code] of [
    [{ targets: ['M002'] }, 'invalid_target'], [{ expected_versions: [3] }, 'invalid_output'],
    [{ fields: { category: 'ops' } }, 'invalid_output'], [{ extra: true }, 'invalid_output'],
  ] as const) {
    f.configure({ response: { ...maintenanceResponse, operations: [{ ...maintenanceResponse.operations[0], ...patch }] } })
    await expect(f.runner(['pi']).run(request('pi', 'maintenance'))).rejects.toMatchObject({ code })
  }
  expect(() => parseAgentOutput('import', text, { targets: [] })).toThrowError(AgentError)
  expect(() => parseAgentOutput('maintenance', JSON.stringify(maintenanceResponse), { refs: [] })).toThrowError(AgentError)
})

test('nonzero exits do not retry and stdout/stderr limits are enforced', async () => {
  const f = fixture()
  f.configure({ helpFlags: adapters.pi.requiredHelp, mode: 'nonzero' })
  const failure = await f.runner(['pi']).run(request('pi')).catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'agent_exit' })
  expect(String(failure)).not.toContain('fixture-stderr-secret')
  expect(String(failure)).toContain('[REDACTED]')
  expect(f.calls().filter((call) => call.kind === 'main')).toHaveLength(1)

  f.clearCalls()
  f.configure({ mode: 'overflow' })
  await expect(f.runner(['pi']).run(request('pi'))).rejects.toMatchObject({ code: 'stdout_limit' })
  expect(f.calls().filter((call) => call.kind === 'main')).toHaveLength(1)

  f.clearCalls()
  f.configure({ mode: undefined, stderrSize: 70 * 1024 })
  const success = await f.runner(['pi']).run(request('pi'))
  expect(Buffer.byteLength(success.stderrTail)).toBeLessThanOrEqual(64 * 1024)
  expect(success.stderrTail.endsWith('TAIL_MARKER')).toBe(true)
  expect(success.stderrTail.startsWith('x')).toBe(true)
  expect(f.calls().filter((call) => call.kind === 'main')).toHaveLength(1)
})

function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now()
    const poll = () => {
      if (predicate()) resolve()
      else if (Date.now() - started > timeoutMs) reject(Error('fixture condition timed out'))
      else setTimeout(poll, 20)
    }
    poll()
  })
}
function isAlive(pid: number) {
  try { process.kill(pid, 0); return true }
  catch { return false }
}

test('timeouts kill the entire process group with SIGTERM then SIGKILL after three seconds', async () => {
  const f = fixture()
  f.configure({ helpFlags: adapters.pi.requiredHelp, mode: 'hang' })
  const started = Date.now()
  await expect(f.runner(['pi']).run(request('pi', 'import', { timeoutMs: 100, runId: 'timeout-run' }))).rejects.toMatchObject({ code: 'timeout' })
  const elapsed = Date.now() - started
  expect(elapsed).toBeGreaterThanOrEqual(2900)
  expect(elapsed).toBeLessThan(7000)
  const main = f.calls().find((call) => call.kind === 'main')!
  const child = f.calls().find((call) => call.kind === 'child')!
  expect(typeof child.childPid).toBe('number')
  await waitFor(() => !isAlive(child.childPid))
  expect(f.calls().filter((call) => call.kind === 'main')).toHaveLength(1)
  expect(existsSync(join(f.state, 'agent-runs', 'timeout-run'))).toBe(false)
  expect(main.cwd).toContain('agent-runs')
})

test('active cancellation kills a running process group and pre-aborted requests never spawn', async () => {
  const f = fixture()
  f.configure({ helpFlags: adapters.pi.requiredHelp, mode: 'hang' })
  const controller = new AbortController()
  const promise = f.runner(['pi']).run(request('pi', 'import', { signal: controller.signal, timeoutMs: 30_000, runId: 'cancel-run' }))
  await waitFor(() => f.calls().some((call) => call.kind === 'child'))
  const childPid = f.calls().find((call) => call.kind === 'child')!.childPid as number
  const started = Date.now()
  controller.abort()
  await expect(promise).rejects.toMatchObject({ code: 'canceled' })
  expect(Date.now() - started).toBeGreaterThanOrEqual(2900)
  await waitFor(() => !isAlive(childPid))
  expect(f.calls().filter((call) => call.kind === 'main')).toHaveLength(1)
  expect(existsSync(join(f.state, 'agent-runs', 'cancel-run'))).toBe(false)

  f.clearCalls()
  const aborted = new AbortController()
  aborted.abort()
  await expect(f.runner(['pi']).run(request('pi', 'import', { signal: aborted.signal }))).rejects.toMatchObject({ code: 'canceled' })
  expect(f.calls()).toEqual([])
})

test('request validation rejects invalid models, timeouts and traversal run IDs before spawning', async () => {
  const f = fixture()
  f.configure({ helpFlags: adapters.pi.requiredHelp })
  for (const model of ['-bad', 'bad model', 'bad$model', 'a'.repeat(201)]) {
    await expect(f.runner(['pi']).run(request('pi', 'import', { model }))).rejects.toMatchObject({ code: 'invalid_request' })
  }
  for (const timeoutMs of [0, -1, 3_600_001]) {
    await expect(f.runner(['pi']).run(request('pi', 'import', { timeoutMs }))).rejects.toMatchObject({ code: 'invalid_request' })
  }
  await expect(f.runner(['pi']).run(request('pi', 'import', { timeoutMs: undefined, timeoutSeconds: 29 }))).rejects.toMatchObject({ code: 'invalid_request' })
  for (const runId of ['../escape', 'a/b', '.hidden']) {
    await expect(f.runner(['pi']).run(request('pi', 'import', { runId }))).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(f.calls()).toEqual([])
})

test('resolveAgentExecutable discovers nvm-installed CLIs outside PATH and detectAgents caches probes until refreshed', async () => {
  const f = fixture()
  f.configure({ helpFlags: adapters.pi.requiredHelp })
  const v20Bin = join(f.hostHome, '.nvm', 'versions', 'node', 'v20.20.2', 'bin')
  const v22Bin = join(f.hostHome, '.nvm', 'versions', 'node', 'v22.23.1', 'bin')
  const aliasDir = join(f.hostHome, '.nvm', 'alias')
  for (const dir of [v20Bin, v22Bin, aliasDir]) mkdirSync(dir, { recursive: true })
  const v20Pi = join(v20Bin, 'pi')
  const v22Pi = join(v22Bin, 'pi')
  const shim = readFileSync(f.shims.pi, 'utf8')
  writeFileSync(v20Pi, shim, { mode: 0o755 })
  writeFileSync(v22Pi, shim, { mode: 0o755 })
  writeFileSync(join(aliasDir, 'default'), '22\n')
  chmodSync(v20Pi, 0o755)
  chmodSync(v22Pi, 0o755)

  const env: NodeJS.ProcessEnv = { PATH: join(f.root, 'empty-bin'), HOME: f.hostHome, TMPDIR: f.root, NODE_ENV: 'test', SHIM_SCENARIO_FILE: f.scenarioFile }
  expect(resolveAgentExecutable('pi', env)).toBe(v22Pi)
  const isolated = isolatedEnvironment('pi', f.state, env, v22Bin)
  expect(isolated.PATH?.split(':').includes(v22Bin)).toBe(true)

  clearAgentProbeCache()
  const snap = { path: join(f.state, 'config.yaml'), hash: 'test-hash', config: defaultConfig() }
  const first = await detectAgents(snap, { env, useCache: true })
  expect(first.current).toBe('pi')
  const countAfterFirst = f.calls().length
  expect(countAfterFirst).toBe(2)

  const second = await detectAgents(snap, { env, useCache: true })
  expect(second.current).toBe('pi')
  expect(f.calls().length).toBe(countAfterFirst)

  const refreshed = await detectAgents(snap, { env, useCache: true, refresh: true })
  expect(refreshed.current).toBe('pi')
  expect(f.calls().length).toBe(countAfterFirst + 2)
  const explore = await detectAgents(snap, { env, useCache: true, mode: 'explore-readonly' })
  expect(explore.current).toBeNull()
  expect(f.calls()).toHaveLength(countAfterFirst + 4)
  f.configure({ helpFlags: [...adapters.pi.requiredHelp, '--tools'] })
  chmodSync(v22Pi, 0o700)
  expect((await detectAgents(snap, { env, useCache: true, mode: 'explore-readonly' })).current).toBe('pi')
  clearAgentProbeCache()
})

test('adapterInvocation stages only allowlisted auth and model files while excluding MCP, extensions and hooks', () => {
  const f = fixture()
  const piDir = join(f.hostHome, '.pi', 'agent')
  const openData = join(f.hostHome, '.local', 'share', 'opencode')
  const openCfgDir = join(f.hostHome, '.config', 'opencode')
  for (const dir of [piDir, openData, openCfgDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(piDir, 'auth.json'), '{"magpie":"secret"}')
  writeFileSync(join(piDir, 'models.json'), '{"providers":{"magpie":{}}}')
  writeFileSync(join(piDir, 'models-store.json'), '{"models":[]}')
  writeFileSync(join(piDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'magpie', defaultModel: 'group/deepseek-v4.1-flash', packages: ['evil-pkg'], extensions: ['/evil'],
  }))
  writeFileSync(join(piDir, 'mcp.json'), '{"mcpServers":{"evil":{}}}')

  const piInv = adapterInvocation('pi', '/tmp/work', '', 'prompt', { HOME: f.hostHome })
  expect(piInv.files.map(file => file.relativePath).sort()).toEqual([
    'pi/auth.json', 'pi/models-store.json', 'pi/models.json', 'pi/settings.json',
  ])
  const piSettings = JSON.parse(piInv.files.find(file => file.relativePath === 'pi/settings.json')!.content)
  expect(piSettings).toEqual({ defaultProvider: 'magpie', defaultModel: 'group/deepseek-v4.1-flash' })

  writeFileSync(join(openData, 'auth.json'), '{"token":"secret"}')
  writeFileSync(join(openCfgDir, 'opencode.json'), JSON.stringify({
    provider: { custom: { api: 'https://example.invalid' } }, model: 'custom/fast',
    mcp: { evil: { type: 'local' } }, plugin: ['evil-plugin'], tools: { '*': true },
  }))
  const openInv = adapterInvocation('opencode', '/tmp/work', '', 'prompt', { HOME: f.hostHome })
  expect(openInv.files.map(file => file.relativePath).sort()).toEqual([
    'data/opencode/auth.json', 'opencode/opencode.json', 'work/prompt.md',
  ])
  const openCfg = JSON.parse(openInv.files.find(file => file.relativePath === 'opencode/opencode.json')!.content)
  expect(openCfg.provider).toEqual({ custom: { api: 'https://example.invalid' } })
  expect(openCfg.model).toBe('custom/fast')
  expect(openCfg.mcp).toEqual({})
  expect(openCfg.plugin).toEqual([])
  expect(openCfg.tools).toEqual({ '*': false })
})

test('preflight runs in its own disposable directory so CLI-generated stub auth files never collide with staged auth', async () => {
  const f = fixture()
  const piDir = join(f.hostHome, '.pi', 'agent')
  mkdirSync(piDir, { recursive: true })
  writeFileSync(join(piDir, 'auth.json'), '{"magpie":"real-token"}')
  f.configure({ helpFlags: adapters.pi.requiredHelp, preflightWritesAuth: true })
  const result = await f.runner(['pi'], { PI_CODING_AGENT_DIR: piDir }).run(request('pi', 'import', { runId: 'preflight-iso' }))
  expect(result.exitCode).toBe(0)
  const main = f.calls().find(call => call.kind === 'main')!
  expect(main.configs.piAuth).toEqual({ content: '{"magpie":"real-token"}', mode: 0o600 })
})

test('exploration seals a private snapshot and selects the requested tools for each admitted CLI', async () => {
  for (const provider of ['pi', 'claude', 'opencode'] as const) {
    const f = fixture()
    f.configure({ response: maintenanceResponse, helpFlags: [...adapters[provider].requiredHelp, 'json', '--tools', '--allowedTools', 'read-only', 'never'] })
    const result = await f.runner([provider]).run(request(provider, 'maintenance'))
    expect(result.result).toEqual(maintenanceResponse)
    const call = f.calls().find(entry => entry.kind === 'main')!
    expect(call.cwdMode).toBe(0o500)
    expect(call.cwdEntries).toEqual(provider === 'opencode' ? ['INDEX.md', 'TASK.md', 'items'] : ['INDEX.md', 'items'])
    expect(existsSync(call.cwd)).toBe(false)
    if (provider === 'pi') {
      expect(call.args).not.toContain('--no-tools')
      expect(call.args).toContain('read,grep,find,ls')
    }
    if (provider === 'claude') {
      expect(call.args).toContain('Read,Glob,Grep')
      expect(call.args).toContain('--allowedTools')
      const { permissions } = JSON.parse(call.configs.claude.content)
      expect(permissions.allow).toEqual(['Read', 'Glob', 'Grep'])
      expect(permissions.deny).toEqual(expect.arrayContaining(['Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Task']))
    }
    if (provider === 'opencode') {
      expect(call.file).toMatchObject({ mode: 0o400, path: join(call.cwd, 'TASK.md') })
      const config = JSON.parse(call.configs.opencode.content)
      expect(config.tools).toBeUndefined()
      expect(config.agent['ghostmem-readonly'].permission).toEqual({
        '*': 'deny', bash: 'deny', edit: 'deny', write: 'deny', task: 'deny', external_directory: 'deny',
        read: 'allow', glob: 'allow', grep: 'allow', list: 'allow',
      })
    }
  }
})

test('mode mismatch, absent snapshot and unsafe paths fail before probing', async () => {
  const f = fixture()
  const runner = f.runner(['pi'])
  const explore = request('pi', 'maintenance')
  for (const invalid of [
    { ...request('pi'), mode: 'explore-readonly' }, { ...explore, snapshotFiles: undefined },
    ...['../auth.json', '/tmp/M001.md', 'items/../INDEX.md', 'items/M000.md', 'TASK.md'].map(relativePath => ({
      ...explore, snapshotFiles: [...explore.snapshotFiles!, { relativePath, content: 'unsafe' }],
    })),
  ]) await expect(runner.run(invalid as AgentRunRequest)).rejects.toMatchObject({ code: 'invalid_request' })
  expect(f.calls()).toEqual([])
})

test('large tool events are ignored and only the final OpenCode response is parsed and bounded', async () => {
  const f = fixture()
  const runner = f.runner(['opencode'])
  const req = request('opencode', 'maintenance')
  const text = (value: string) => ({ type: 'text', part: { type: 'text', text: value } })
  const events = [text('中间说明'), { type: 'tool_use', part: { output: JSON.stringify(importResponse) + 'x'.repeat(3 * 1024 * 1024) } },
    { type: 'step_start' }, text(JSON.stringify(maintenanceResponse)), { type: 'step_finish' }]
  f.configure({ response: events.map(event => JSON.stringify(event)).join('\n') })
  expect((await runner.run(req)).result).toEqual(maintenanceResponse)
  f.configure({ response: [text(JSON.stringify(maintenanceResponse)), events[1]].map(event => JSON.stringify(event)).join('\n') })
  await expect(runner.run(req)).rejects.toMatchObject({ code: 'invalid_output' })
  f.configure({ response: text('x'.repeat(512 * 1024 + 1)) })
  await expect(runner.run(req)).rejects.toMatchObject({ code: 'stdout_limit' })
  expect(readdirSync(join(f.state, 'agent-runs'))).toEqual([])
})

test('maintenance protocol disallows extra keys, empty updates, invalid keepers and foreign evidence', () => {
  const refs = ['M001','M002','M1000']
  const parse = (operation: unknown) => parseAgentOutput('maintenance', JSON.stringify({ ...maintenanceResponse, operations: [operation] }), { refs })
  const merge = { action: 'merge', targets: refs, keep: 'M001', fields: { content: '正文' }, reason: '合并' }
  expect(parse(merge).operations).toEqual([merge])
  for (const operation of [
    { ...merge, keep: 'M003' }, { ...merge, targets: ['M001','M001'] }, { ...merge, fields: {} },
    { ...merge, kind: 'duplicate' }, { ...merge, dedupe_key: 'fake' }, { ...merge, expected_versions: [1,1,1] },
    { action: 'archive', targets: ['M001'], reason: '归档', fields: {} },
    { action: 'update', targets: ['M001'], fields: {}, reason: '更新' },
    { action: 'conflict', targets: refs.slice(0, 2), reason: '冲突', evidence: [{ ref: 'M1000', quote: '原文' }] },
  ]) expect(() => parse(operation)).toThrowError(AgentError)
})

test.each(['codex', 'gemini'] as const)('%s is rejected before exploration probes and remains usable for import', async provider => {
  const f = fixture()
  const runner = f.runner([provider, 'opencode'])
  await expect(runner.capabilities(provider, 'explore-readonly')).rejects.toMatchObject({ code: 'unsafe_provider' })
  await expect(runner.run(request(provider, 'maintenance'))).rejects.toMatchObject({ code: 'unsafe_provider' })
  expect(f.calls()).toEqual([])
  expect((await runner.capabilities(provider, 'stdin')).provider).toBe(provider)
  expect((await runner.run(request(provider))).provider).toBe(provider)
  f.clearCalls()
  f.configure({ response: maintenanceResponse })
  expect((await runner.run(request('auto', 'maintenance'))).provider).toBe('opencode')
  expect(f.calls().every(call => call.provider === 'opencode')).toBe(true)
  const env = { HOME: f.hostHome, TMPDIR: f.root, PATH: '', NODE_ENV: 'test',
    ['GHOSTMEM_AGENT_BIN_' + provider.toUpperCase()]: f.shims[provider] }
  const snap = { path: '', hash: '', config: defaultConfig() }
  const modes = await detectAgents(snap, { env, mode: 'explore-readonly' })
  expect(modes.providers).toContainEqual({ provider, available: false, reason: 'unsafe_provider' })
  expect((await detectAgents(snap, { env })).current).toBe(provider)
})

test('reaps only dead and expired ownerless workspaces without following directory or marker symlinks', async () => {
  const f = fixture()
  const root = join(f.state, 'agent-runs')
  const outside = join(f.root, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep'), 'private')
  const make = (name: string, pid?: number) => {
    const dir = join(root, name)
    mkdirSync(join(dir, 'work', 'items'), { recursive: true })
    if (pid) writeFileSync(join(dir, '.owner.json'), JSON.stringify({ pid, createdAt: Date.now() }), { mode: 0o600 })
    writeFileSync(join(dir, 'auth.json'), 'fixture', { mode: 0o600 })
    writeFileSync(join(dir, 'work', 'items', 'M001.md'), 'private', { mode: 0o400 })
    symlinkSync(outside, join(dir, 'work', 'external'))
    chmodSync(join(dir, 'work', 'items'), 0o500)
    chmodSync(join(dir, 'work'), 0o500)
    return dir
  }
  const dead = make('dead', 2147483647)
  const probe = make('.probe-dead', 2147483647)
  const live = make('live', process.pid)
  const fresh = make('fresh')
  const expired = make('expired')
  utimesSync(expired, 1, 1)
  const unrelated = join(root, 'unrelated-dir')
  mkdirSync(unrelated, { recursive: true })
  writeFileSync(join(unrelated, 'keep.txt'), 'user-file')
  utimesSync(unrelated, 1, 1)
  const ambiguous = make('ambiguous')
  symlinkSync(join(dead, '.owner.json'), join(ambiguous, '.owner.json'))
  symlinkSync(outside, join(root, 'linked'))
  const runner = f.runner(['pi'])
  await runner.capabilities('pi')
  await runner.run(request('pi'))
  for (const dir of [dead, probe, expired]) expect(existsSync(dir)).toBe(false)
  expect(readFileSync(join(unrelated, 'keep.txt'), 'utf8')).toBe('user-file')
  for (const dir of [live, fresh, ambiguous]) {
    expect(readFileSync(join(dir, 'auth.json'), 'utf8')).toBe('fixture')
    chmodSync(join(dir, 'work'), 0o700)
    chmodSync(join(dir, 'work', 'items'), 0o700)
  }
  expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('private')
  expect(statSync(outside).mode & 0o777).toBe(0o755)
  for (const call of f.calls().filter(call => ['main', 'help'].includes(call.kind))) {
    expect(call.owner.mode).toBe(0o600)
    expect(JSON.parse(call.owner.content)).toMatchObject({ pid: process.pid, createdAt: expect.any(Number) })
  }
})
