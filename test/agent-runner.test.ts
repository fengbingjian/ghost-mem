import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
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
const memoryId = '01989a00-0000-7000-8000-000000000003'
const forgedMemoryId = '01989a00-0000-7000-8000-000000000004'
const target = { scope_type: 'project', scope_id: projectId, locality: 'portable' } as const
const context = { targets: [target], memories: [{ id: memoryId, version: 2 }] }
const importResponse = {
  schema: 'ghostmem.import.v1',
  proposals: [{
    ...target, category: 'architecture', topic: null, title: 'Fixture title',
    summary: 'Fixture summary', content: 'Body with api_key=fixture-secret-value', tags: ['fixture'], confidence: 0.9,
  }],
}
const maintenanceResponse = {
  schema: 'ghostmem.maintenance.v1',
  proposals: [{
    kind: 'taxonomy', action: 'reclassify', dedupe_key: 'fixture-key', target_ids: [memoryId],
    expected_versions: [2], payload: { category: 'architecture' }, rationale: 'Fixture rationale',
  }],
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
  log({ kind: 'help', envGhost: ghostKeys() });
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
    kind: 'main', cwd: process.cwd(), cwdMode: fs.statSync(process.cwd()).mode & 0o777,
    cwdEntries: fs.readdirSync(process.cwd()), envGhost: ghostKeys(),
    envSelected: Object.fromEntries(names.map((name) => [name, process.env[name] ?? null])), stdin: input,
    configs: {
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
    protocol, prompt: 'Produce the requested JSON for fixture notes.\n$(touch /tmp/ghostmem-should-not-exist) ; echo literal',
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
  f.configure({ style: undefined, response: maintenanceResponse })
  const maintenance = await f.runner(['pi']).run(request('pi', 'maintenance'))
  expect((maintenance.result as any).proposals[0]).toMatchObject({ kind: 'taxonomy', action: 'reclassify' })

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
  f.configure({ response: { ...maintenanceResponse, proposals: [{ ...maintenanceResponse.proposals[0], target_ids: [forgedMemoryId] }] } })
  await expect(f.runner(['pi']).run(request('pi', 'maintenance'))).rejects.toMatchObject({ code: 'invalid_target' })
  f.configure({ response: { ...maintenanceResponse, proposals: [{ ...maintenanceResponse.proposals[0], expected_versions: [3] }] } })
  await expect(f.runner(['pi']).run(request('pi', 'maintenance'))).rejects.toMatchObject({ code: 'invalid_target' })
  f.configure({ response: { ...maintenanceResponse, proposals: [{ ...maintenanceResponse.proposals[0], payload: { category: 'ops' } }] } })
  await expect(f.runner(['pi']).run(request('pi', 'maintenance'))).rejects.toMatchObject({ code: 'invalid_output' })
  f.configure({ response: { ...maintenanceResponse, proposals: [{ ...maintenanceResponse.proposals[0], payload: { category: 'architecture' }, extra: true }] } })
  await expect(f.runner(['pi']).run(request('pi', 'maintenance'))).rejects.toMatchObject({ code: 'invalid_output' })
  expect(() => parseAgentOutput('import', text, { targets: [] })).toThrowError(AgentError)
  expect(() => parseAgentOutput('maintenance', JSON.stringify(maintenanceResponse), { memories: [] })).toThrowError(AgentError)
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
