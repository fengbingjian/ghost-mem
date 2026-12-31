import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, beforeEach, expect, test } from 'vitest'

type Source = 'claude-code' | 'gemini-cli' | 'codex-cli'
type HookInput = {
  cwd: string
  session_id: string
  hook_event_name: string
  transcript_path: string
}
const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const hookEntry = fileURLToPath(
  new URL('../dist/hook-entry.js', import.meta.url),
)
const fixtures = new URL('./fixtures/clients/', import.meta.url)
const inputs = JSON.parse(
  readFileSync(new URL('hooks.json', fixtures), 'utf8'),
) as Record<Source, HookInput>
const envelopeFields = [
  'id',
  'version',
  'source',
  'event',
  'external_session_id',
  'cwd',
  'captured_project_id',
  'captured_machine_id',
  'transcript_path',
  'ts',
].sort()
let sandbox: string
let userHome: string
let stateHome: string
let project: string
let env: Record<string, string>

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), "ghostmem clients '")))
  userHome = join(sandbox, 'user')
  stateHome = join(sandbox, 'state')
  project = join(sandbox, 'workspace')
  mkdirSync(userHome)
  mkdirSync(project)
  env = {
    PATH: process.env.PATH ?? '',
    HOME: userHome,
    GHOSTMEM_HOME: stateHome,
    NODE_ENV: 'test',
  }
})

afterEach(() => rmSync(sandbox, { recursive: true, force: true }))

function node(args: string[], input?: unknown) {
  const result = spawnSync(process.execPath, args, {
    cwd: project,
    env,
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf8',
    timeout: 10_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  return result
}

function shell(command: string, input: unknown) {
  const result = spawnSync('/bin/sh', ['-c', command], {
    cwd: project,
    env,
    input: JSON.stringify(input),
    encoding: 'utf8',
    timeout: 10_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(0)
  return result
}

function write(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}

function fixture(name: string) {
  return readFileSync(new URL(name, fixtures), 'utf8')
}

function json(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function link() {
  return JSON.parse(node([cli, 'link', project, '--mode', 'mcp-only']).stdout)
    .id as string
}

function inputFor(
  source: Source,
  transcript: string,
  hookEvent = inputs[source].hook_event_name,
): HookInput {
  return {
    ...inputs[source],
    cwd: project,
    transcript_path: transcript,
    hook_event_name: hookEvent,
  }
}

function capture(source: Source, event: string, input: unknown) {
  return node([hookEntry, '--source', source, '--event', event], input)
}

function inbox() {
  return join(stateHome, 'inbox')
}

test('client init dry-run, installation, and uninstall preserve Claude, Gemini, and Codex settings', () => {
  const claudeHooks = join(userHome, '.claude', 'settings.json')
  const claudeMcp = join(userHome, '.claude.json')
  const gemini = join(userHome, '.gemini', 'settings.json')
  const codexMcp = join(userHome, '.codex', 'config.toml')
  const codexHooks = join(userHome, '.codex', 'hooks.json')
  const codexInstructions = join(userHome, '.codex', 'AGENTS.md')
  const stopHook = {
    matcher: '*',
    hooks: [{ type: 'command', command: 'echo user-hook' }],
  }
  const claudeBefore = {
    hooks: { Stop: [stopHook] },
    permissions: { allow: ['Read'] },
  }
  const mcpBefore = {
    mcpServers: { others: { command: 'existing', args: [] } },
    projects: { project: { trusted: true } },
  }
  const geminiBefore = {
    hooks: { AfterAgent: [stopHook] },
    mcpServers: { local: { command: 'existing' } },
  }
  const codexBefore = fixture('codex.toml')
  const instructionsBefore = '# Personal instructions\n\nKeep this file.\n'
  const originals = new Map([
    [claudeHooks, JSON.stringify(claudeBefore)],
    [claudeMcp, JSON.stringify(mcpBefore)],
    [gemini, JSON.stringify(geminiBefore)],
    [codexMcp, codexBefore],
    [codexInstructions, instructionsBefore],
  ])
  for (const [path, contents] of originals) write(path, contents)
  const flags = [
    '--agents',
    'claude,gemini,codex',
    '--experimental-hooks',
    '--instructions', 'global',
  ]
  const dryRun = JSON.parse(node([cli, 'init', ...flags, '--dry-run']).stdout)
  expect(dryRun).toMatchObject({ dryRun: true, uninstall: false })
  expect(dryRun.files).toHaveLength(originals.size + 3)
  for (const [path, contents] of originals)
    expect(readFileSync(path, 'utf8')).toBe(contents)
  expect(existsSync(codexHooks)).toBe(false)
  expect(existsSync(stateHome)).toBe(false)

  node([cli, 'init', '--agents', 'codex', '--instructions', 'none'])
  expect(existsSync(codexHooks)).toBe(false)
  expect(readFileSync(codexInstructions, 'utf8')).toBe(instructionsBefore)
  node([cli, 'init', ...flags])
  expect(JSON.parse(node([cli, 'init', ...flags]).stdout).files).toEqual([])
  expect(json(claudeHooks).hooks.Stop[0]).toEqual(stopHook)
  expect(json(gemini).hooks.AfterAgent[0]).toEqual(stopHook)
  expect(json(claudeMcp).mcpServers.ghostmem).toMatchObject({
    type: 'stdio',
    command: process.execPath,
    args: [cli, 'mcp'],
  })
  expect(json(gemini).mcpServers.ghostmem).toMatchObject({
    command: process.execPath,
    args: [cli, 'mcp'],
  })
  expect(readFileSync(codexMcp, 'utf8')).toContain(
    `[mcp_servers.ghostmem]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([cli, 'mcp'])}`,
  )
  expect(readFileSync(codexInstructions, 'utf8')).toContain(
    'ghostmem:init-v1:start',
  )

  node([cli, 'link', project, '--mode', 'full'])
  const claude = json(claudeHooks).hooks
  const geminiHooks = json(gemini).hooks
  const codex = json(codexHooks).hooks
  expect(Object.keys(claude).sort()).toEqual([
    'PreCompact',
    'SessionEnd',
    'SessionStart',
    'Stop',
    'UserPromptSubmit',
  ])
  expect(Object.keys(geminiHooks).sort()).toEqual([
    'AfterAgent',
    'PreCompress',
    'SessionEnd',
    'SessionStart',
  ])
  expect(Object.keys(codex).sort()).toEqual([
    'PreCompact',
    'SessionEnd',
    'SessionStart',
    'Stop',
  ])
  const task = claude.UserPromptSubmit[0].hooks[0].command
  expect(task).toContain('UserPromptSubmit')
  expect(shell(task, { cwd: project, hook_event_name: 'UserPromptSubmit', prompt: '部署流程' }).stdout).toBe('')
  const claudeContext = shell(claude.SessionStart[0].hooks[0].command, {
    cwd: project,
    hook_event_name: 'SessionStart',
  }).stdout
  expect(claudeContext).toContain('<ghostmem_context')
  expect(Buffer.byteLength(claudeContext)).toBeLessThanOrEqual(6000)
  const geminiContext = shell(geminiHooks.SessionStart[0].hooks[0].command, {
    cwd: project,
    hook_event_name: 'SessionStart',
  }).stdout
  expect(JSON.parse(geminiContext)).toEqual({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: claudeContext,
    },
  })
  expect(
    shell(
      claude.Stop[1].hooks[0].command,
      inputFor('claude-code', '/tmp/a.jsonl'),
    ).stdout,
  ).toBe('')
  expect(
    shell(
      geminiHooks.AfterAgent[1].hooks[0].command,
      inputFor('gemini-cli', '/tmp/b.json'),
    ).stdout,
  ).toBe('{}\n')
  expect(
    shell(codex.Stop[0].hooks[0].command, inputFor('codex-cli', '/tmp/c.jsonl'))
      .stdout,
  ).toBe('')

  const userAdded = json(claudeHooks)
  userAdded.hooks.Stop[1].hooks.push({ type: 'command', command: 'echo later' })
  write(claudeHooks, JSON.stringify(userAdded))
  geminiHooks.PreCompress[0].hooks[0].timeout = 5000
  write(gemini, JSON.stringify({ ...json(gemini), hooks: geminiHooks }))
  expect(JSON.parse(node([cli, 'init', ...flags]).stdout).files).toEqual([])
  node([cli, 'init', '--uninstall', '--agents', 'all'])
  expect(json(claudeHooks)).toEqual({
    ...claudeBefore,
    hooks: {
      Stop: [stopHook, { hooks: [{ type: 'command', command: 'echo later' }] }],
    },
  })
  expect(json(claudeMcp)).toEqual(mcpBefore)
  expect(json(gemini)).toEqual({
    ...geminiBefore,
    hooks: { ...geminiBefore.hooks, PreCompress: geminiHooks.PreCompress },
  })
  expect(json(codexHooks)).toEqual({ hooks: {} })
  expect(readFileSync(codexMcp, 'utf8')).toBe(codexBefore)
  expect(readFileSync(codexInstructions, 'utf8')).toBe(instructionsBefore)
  expect(JSON.parse(node([cli, 'init', '--uninstall']).stdout).files).toEqual(
    [],
  )
}, 15_000)

test('startup hooks deliver complete portable bodies and reject unsafe envelopes across client protocols', () => {
  node([cli, 'link', project, '--mode', 'full'])
  node([cli, 'add', '--category', 'preferences', '--title', 'Work habits', '--content', 'Check approval before deployment.'])
  node([cli, 'add', '--category', 'preferences', '--title', 'Oversize', '--content', 'Partial rule'.repeat(600)])
  const start = { hook_event_name: 'SessionStart', cwd: project }
  for (const source of ['claude-code', 'gemini-cli', 'codex-cli', 'zcode', 'cursor', 'vscode', 'antigravity']) {
    const run = (input: unknown) => {
      const result = node([cli, 'inject', '--source', source], input)
      expect(result.stderr).toBe('')
      return result.stdout
    }
    const raw = run(start)
    const output = source === 'claude-code' ? {} : JSON.parse(raw)
    const context = source === 'claude-code' ? raw : output.hookSpecificOutput?.additionalContext ?? output.additionalContext ??
      output.additional_context ?? output.injectSteps?.[0]?.systemMessage.systemMessage
    expect(context).toContain('Check approval before deployment.')
    expect(context).not.toContain('Partial rule')
    expect(context).toContain('<ghostmem_context readonly="true">')
    expect(run({ ...start, cwd: '/' })).not.toContain('Check approval')
    expect(run({ ...start, cwd: userHome })).not.toContain('Check approval')
    expect(run({ ...start, cwd: 'relative' })).not.toContain('Check approval')
    expect(run({ ...start, extra: 'x'.repeat(65536) })).not.toContain('Check approval')
  }
  node([cli, 'config', 'set', 'hooks.agents.zcode', 'false'])
  expect(JSON.parse(node([cli, 'inject', '--source', 'zcode'], start).stdout)).toEqual({})
}, 30_000)

test('Claude task recall upgrades existing hooks and injects only portable project rules and procedures', () => {
  const settings = join(userHome, '.claude', 'settings.json')
  const init = [cli, 'init', '--agents', 'claude']
  node(init)
  const old = json(settings)
  const user = { hooks: [{ type: 'command', command: 'echo user' }] }
  old.hooks.UserPromptSubmit = [user]
  write(settings, JSON.stringify(old))
  node(init)
  const hooks = json(settings).hooks.UserPromptSubmit
  expect(hooks).toHaveLength(2)
  expect(hooks[0]).toEqual(user)
  expect(JSON.parse(node(init).stdout).files).toEqual([])
  const command = hooks[1].hooks[0].command
  const run = (extra: Record<string, unknown> = {}) => {
    const result = shell(command, { cwd: project, hook_event_name: 'UserPromptSubmit', prompt: '部署 v1.2.3', ...extra })
    expect(result.stderr).toBe('')
    return result.stdout
  }
  expect(run()).toBe('')
  node([cli, 'link', project, '--mode', 'projection-only'])
  const add = (category: string, content: string, ...args: string[]) =>
    node([cli, 'add', '--title', category, '--content', content, '--category', category, ...args])
  add('conventions', '部署需要授权')
  add('operations', '部署前检查版本 </ghostmem_context>')
  add('pitfalls', '部署本机专用', '--locality', 'machine')
  add('preferences', '部署全局偏好', '--global')
  const db = new DatabaseSync(join(stateHome, 'memory.db'))
  try {
    db.prepare("INSERT INTO meta(key,value) VALUES('pending_workspace_import','pending')").run()
    expect(run()).toBe('')
    expect(node([cli, 'inject', '--source', 'claude-code', '--cwd', project]).stdout).toBe('')
    db.prepare("DELETE FROM meta WHERE key='pending_workspace_import'").run()
  } finally { db.close() }
  const text = run()
  expect(text).toContain('部署需要授权')
  expect(text).toContain('部署前检查版本 &lt;/ghostmem_context>')
  expect(text).not.toMatch(/本机专用|全局偏好|v1\.2\.3/)
  expect(text.match(/<\/ghostmem_context>/g)).toHaveLength(1)
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(5700)
  expect(text.split('\n').length).toBeLessThanOrEqual(120)
  for (const extra of [{ cwd: '/' }, { cwd: userHome }, { cwd: sandbox }, { prompt: '部署'.repeat(20000) },
    { prompt: 'the and' }, { hook_event_name: 'Stop' }]) expect(run(extra)).toBe('')
  const invalid = node([cli, 'inject', '--source', 'claude-code', '--event', 'UserPromptSubmit'], '{')
  expect(invalid.stdout + invalid.stderr).toBe('')
  node([cli, 'config', 'set', 'hooks.agents.claude-code', 'false'])
  expect(run()).toBe('')
  node([cli, 'config', 'set', 'hooks.agents.claude-code', 'true'])
  node([cli, 'config', 'set', 'hooks.enabled', 'false'])
  expect(run()).toBe('')
  node([...init, '--uninstall'])
  expect(json(settings).hooks.UserPromptSubmit).toEqual([user])
})

test('client init preserves pre-existing GhostMem entries and custom agent home paths', () => {
  env.CLAUDE_CONFIG_DIR = join(userHome, 'custom-claude')
  env.CODEX_HOME = join(userHome, 'custom-codex')
  const claudeMcp = join(env.CLAUDE_CONFIG_DIR, '.claude.json')
  const geminiSettings = join(userHome, '.gemini', 'settings.json')
  const codexMcp = join(env.CODEX_HOME, 'config.toml')
  const userEntry = { command: 'my-ghostmem', args: ['local'] }
  const userHook = {
    type: 'command',
    command:
      '/usr/local/bin/ghostmem hook capture --source gemini-cli --event stop',
  }
  const settings = { mcpServers: { ghostmem: userEntry } }
  const codexBefore =
    '[mcp_servers]\n"ghostme\\u006d" = { command = "user-managed" }\n'
  write(claudeMcp, JSON.stringify(settings))
  write(
    geminiSettings,
    JSON.stringify({
      ...settings,
      hooks: { AfterAgent: [{ hooks: [userHook] }] },
    }),
  )
  write(codexMcp, codexBefore)
  node([cli, 'init'])
  expect(existsSync(join(env.CLAUDE_CONFIG_DIR, 'settings.json'))).toBe(true)
  expect(existsSync(join(userHome, '.claude.json'))).toBe(false)
  expect(existsSync(join(userHome, '.codex', 'config.toml'))).toBe(false)
  expect(json(claudeMcp)).toEqual(settings)
  expect(json(geminiSettings).mcpServers).toEqual(settings.mcpServers)
  expect(readFileSync(codexMcp, 'utf8')).toBe(codexBefore)
  node([cli, 'init', '--uninstall'])
  expect(json(claudeMcp)).toEqual(settings)
  expect(json(geminiSettings)).toEqual({
    ...settings,
    hooks: { AfterAgent: [{ hooks: [userHook] }] },
  })
  expect(readFileSync(codexMcp, 'utf8')).toBe(codexBefore)
})

test('init and uninstall preserve a Gemini JSONC file when strict JSON parsing refuses it', () => {
  const gemini = join(userHome, '.gemini', 'settings.json')
  const contents =
    '{\n  // Use my MCP server.\n  "mcpServers": { "local": { "command": "existing" } }\n}\n'
  write(gemini, contents)
  for (const flags of [[], ['--dry-run'], ['--uninstall']]) {
    const result = spawnSync(
      process.execPath,
      [cli, 'init', '--agents', 'claude,gemini', ...flags],
      {
        cwd: project,
        env,
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
    expect(result.error).toBeUndefined()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('GhostMem init requires strict JSON')
    expect(readFileSync(gemini, 'utf8')).toBe(contents)
    expect(existsSync(join(userHome, '.claude.json'))).toBe(false)
    expect(existsSync(join(userHome, '.claude', 'settings.json'))).toBe(false)
  }
})

test('A13 client capture fixtures archive Claude JSONL, Gemini snapshot JSON, and Codex JSONL', () => {
  const projectId = link()
  const sources: {
    source: Source
    path: string
    fixture: string
    name: string
    events: string[]
    stdout: string
  }[] = [
    {
      source: 'claude-code',
      path: '.claude/projects/demo/session.jsonl',
      fixture: 'claude.jsonl',
      name: 'Claude',
      events: ['Stop', 'PreCompact', 'SessionEnd'],
      stdout: '',
    },
    {
      source: 'gemini-cli',
      path: '.gemini/tmp/demo/chats/session.json',
      fixture: 'gemini.json',
      name: 'Gemini',
      events: ['AfterAgent', 'PreCompress', 'SessionEnd'],
      stdout: '{}\n',
    },
    {
      source: 'codex-cli',
      path: '.codex/sessions/2026/12/22/rollout.jsonl',
      fixture: 'codex.jsonl',
      name: 'Codex',
      events: ['Stop', 'PreCompact', 'SessionEnd'],
      stdout: '',
    },
  ]
  for (const { source, path, fixture: name, events, stdout } of sources) {
    const transcript = join(userHome, path)
    write(transcript, fixture(name))
    for (const [index, event] of events.entries()) {
      const result = capture(
        source,
        ['stop', 'pre_compact', 'session_end'][index],
        inputFor(source, transcript, event),
      )
      expect(result.stdout).toBe(stdout)
      expect(result.stderr).toBe('')
    }
  }
  const files = readdirSync(inbox())
  expect(files).toHaveLength(9)
  expect(statSync(inbox()).mode & 0o777).toBe(0o700)
  for (const file of files) {
    expect(file).toMatch(
      /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.json$/,
    )
    const path = join(inbox(), file)
    const envelope = json(path)
    expect(Object.keys(envelope).sort()).toEqual(envelopeFields)
    expect(envelope).toMatchObject({
      id: file.slice(0, -5),
      version: 1,
      captured_project_id: projectId,
      cwd: project,
    })
    expect(statSync(path).mode & 0o777).toBe(0o600)
  }
  node([cli, 'flush'])
  const db = new DatabaseSync(join(stateHome, 'memory.db'), { readOnly: true })
  const archived = {
    sessions: db.prepare('SELECT * FROM sessions').all(),
    turns: db.prepare('SELECT * FROM session_turns').all(),
  }
  db.close()
  expect(archived.sessions).toHaveLength(3)
  expect(archived.turns).toHaveLength(6)
  for (const { source, name } of sources) {
    const session = archived.sessions.find(
      (s) => s.source_agent === source,
    )
    expect(session).toMatchObject({
      external_session_id: inputs[source].session_id,
      turn_count: 2,
      project_id: projectId,
    })
    expect(
      archived.turns.filter(
        (turn) => turn.session_id === session!.id,
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          provenance: 'user_explicit',
          content: `${name} transcript user turn`,
        }),
        expect.objectContaining({
          role: 'assistant',
          content: `${name} transcript assistant turn`,
        }),
      ]),
    )
  }
}, 15_000)

test('capture fails open for invalid envelopes, an unlinked cwd, and disabled or invalid config', () => {
  expect(capture('claude-code', 'stop', '{invalid').stdout).toBe('')
  expect(capture('gemini-cli', 'stop', '{invalid').stdout).toBe('{}\n')
  expect(
    capture(
      'codex-cli',
      'stop',
      inputFor('codex-cli', '/tmp/rollout.jsonl', 'PreCompact'),
    ).stdout,
  ).toBe('')
  const missing = capture('gemini-cli', 'stop', {
    ...inputFor('gemini-cli', ''),
    transcript_path: null,
  })
  expect(missing.stdout).toBe('{}\n')
  expect(missing.stderr).toContain('transcript_path is unavailable')
  expect(existsSync(stateHome)).toBe(false)
  link()
  expect(
    capture('claude-code', 'stop', {
      ...inputFor('claude-code', '/tmp/a.jsonl'),
      cwd: userHome,
    }).stdout,
  ).toBe('')
  expect(existsSync(inbox())).toBe(false)
  node([cli, 'config', 'set', 'hooks.enabled', 'false'])
  expect(
    capture('claude-code', 'stop', inputFor('claude-code', '/tmp/a.jsonl'))
      .stdout,
  ).toBe('')
  expect(existsSync(inbox())).toBe(false)
  write(join(stateHome, 'config.yaml'), 'projects: [invalid')
  expect(
    capture('gemini-cli', 'stop', inputFor('gemini-cli', '/tmp/a.json')).stdout,
  ).toBe('{}\n')
  expect(existsSync(inbox())).toBe(false)
})

test('A19 credentials in hook input, archived transcript, and MCP save are absent from persisted GhostMem data', async () => {
  link()
  const credentials = [
    'sk-hookfixture0123456789',
    'urlcredentialfixture',
    'pem-body-fixture',
  ]
  const text =
    `Test credentials OPENAI_API_KEY=${credentials[0]} https://demo:${credentials[1]}@example.test/endpoint\n` +
    `-----BEGIN PRIVATE KEY-----\n${credentials[2]}\n-----END PRIVATE KEY-----`
  const transcript = join(
    userHome,
    '.claude',
    'projects',
    'fixture',
    'secret.jsonl',
  )
  write(
    transcript,
    `${JSON.stringify({
      type: 'user',
      uuid: 'turn-1',
      message: { role: 'user', content: [{ type: 'text', text }] },
    })}\n`,
  )
  const input = {
    ...inputFor('claude-code', transcript),
    last_assistant_message: text,
    raw_payload: { text },
  }
  // Secret-bearing metadata must be dropped as well as unrelated payload fields.
  capture('claude-code', 'stop', { ...input, session_id: credentials[0] })
  capture('claude-code', 'stop', {
    ...input,
    transcript_path: join(dirname(transcript), `${credentials[0]}.jsonl`),
  })
  expect(existsSync(inbox())).toBe(false)
  capture('claude-code', 'stop', input)
  const [envelopeFile, ...extras] = readdirSync(inbox())
  expect(extras).toEqual([])
  const envelope = readFileSync(join(inbox(), envelopeFile), 'utf8')
  expect(Object.keys(JSON.parse(envelope)).sort()).toEqual(envelopeFields)
  for (const credential of credentials)
    expect(envelope).not.toContain(credential)
  node([cli, 'flush'])

  const client = new Client({
    name: 'ghostmem-acceptance-test',
    version: '1.0.0',
  })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'mcp', '--cwd', project],
    env,
    stderr: 'pipe',
  })
  try {
    await client.connect(transport)
    const saved = await client.callTool({
      name: 'memory_save',
      arguments: {
        scope_type: 'project',
        tier: 'episodic',
        category: 'test',
        title: 'MCP credential fixture',
        content: text,
        summary: `Password=${credentials[1]}`,
        tags: [credentials[0]],
      },
    })
    expect(saved.isError).not.toBe(true)
    expect(JSON.stringify(saved)).toContain('[REDACTED]')
    for (const credential of credentials)
      expect(JSON.stringify(saved)).not.toContain(credential)
  } finally {
    await client.close()
  }
  const db = new DatabaseSync(join(stateHome, 'memory.db'), { readOnly: true })
  try {
    const turns = db.prepare('SELECT * FROM session_turns').all()
    const memories = db.prepare('SELECT * FROM memories').all()
    expect(turns).toHaveLength(1)
    const markers =
      'OPENAI_API_KEY=[REDACTED] https://[REDACTED]@example.test/endpoint\n[REDACTED]'
    expect(turns[0].content).toContain(markers)
    expect(memories.find((memory) => memory.source === 'mcp')).toMatchObject({
      content: expect.stringContaining(markers),
      status: 'active',
    })
    for (const table of [
      'sessions',
      'session_turns',
      'transcript_sources',
      'memories',
      'jobs',
    ]) {
      const contents = JSON.stringify(
        db.prepare(`SELECT * FROM ${table}`).all(),
      )
      for (const credential of credentials)
        expect(contents, table).not.toContain(credential)
    }
  } finally {
    db.close()
  }
  const processed = readFileSync(
    join(stateHome, 'processed', envelopeFile),
    'utf8',
  )
  expect(processed).toBe(envelope)
}, 15_000)

test('independent hook bundle can load with SQLite, CLI, and MCP modules blocked', () => {
  const preload = join(sandbox, 'block-heavy.mjs')
  write(
    preload,
    `import { registerHooks } from 'node:module'
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (/^(node:sqlite|commander|@modelcontextprotocol\\/sdk)(?:\\/|$)/.test(specifier) || /\\/cli\\.js$/.test(specifier)) {
        throw Error('Hook imported a prohibited dependency: ' + specifier)
      }
      return nextResolve(specifier, context)
    } })`,
  )
  const projectId = link()
  const result = node(
    [
      '--import',
      preload,
      hookEntry,
      '--source',
      'gemini-cli',
      '--event',
      'stop',
    ],
    inputFor('gemini-cli', '/tmp/example.json'),
  )
  expect(result.stdout).toBe('{}\n')
  expect(result.stderr).toBe('')
  const [file] = readdirSync(inbox())
  expect(json(join(inbox(), file)).captured_project_id).toBe(projectId)
})
