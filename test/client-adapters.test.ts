import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { detectClients, inspectClients } from '../src/init.js'

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const legacy = ['claude-code', 'gemini-cli', 'codex-cli']
const extra = [
  { id: 'opencode', alias: 'opencode', key: 'mcp' },
  { id: 'pi', alias: 'pi', key: 'mcpServers' },
  { id: 'zcode', alias: 'zcode', key: 'mcp' },
  { id: 'antigravity', alias: 'agy', key: 'mcpServers' },
  { id: 'cursor', alias: 'cursor', key: 'mcpServers' },
  { id: 'vscode', alias: 'vscode', key: 'servers' },
  { id: 'claude-desktop', alias: 'claude-desktop', key: 'mcpServers' },
] as const
const ids = [...legacy, ...extra.map(({ id }) => id), 'deepseek-harness']
type ExtraClient = (typeof extra)[number]['id']

const opencodeBinary = [
  ...(process.env.OPENCODE_BIN ? [process.env.OPENCODE_BIN] : []),
  join(homedir(), '.opencode', 'bin', 'opencode'),
  ...(process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((directory) =>
      resolve(
        directory,
        process.platform === 'win32' ? 'opencode.exe' : 'opencode',
      ),
    ),
].find((file) => {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
})

let sandbox: string
let userHome: string
let project: string
let env: NodeJS.ProcessEnv
let argv: string[]

beforeEach(() => {
  sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-client-adapters-')))
  userHome = join(sandbox, 'home')
  project = join(sandbox, 'project')
  env = {
    HOME: userHome,
    USERPROFILE: userHome,
    PATH: [
      join(sandbox, 'bin'),
      dirname(process.execPath),
      '/usr/bin',
      '/bin',
    ].join(delimiter),
    TMPDIR: join(sandbox, 'tmp'),
    XDG_CONFIG_HOME: join(sandbox, 'xdg-config'),
    XDG_DATA_HOME: join(sandbox, 'xdg-data'),
    XDG_CACHE_HOME: join(sandbox, 'xdg-cache'),
    XDG_STATE_HOME: join(sandbox, 'xdg-state'),
    GHOSTMEM_HOME: join(sandbox, 'ghostmem'),
    NODE_ENV: 'test',
  }
  mkdirSync(userHome)
  mkdirSync(project)
  mkdirSync(env.TMPDIR!)
  for (const key of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_CONFIG', 'PI_CODING_AGENT_DIR', 'ZCODE_HOME', 'DSH_HOME', 'GHOSTMEM_DSH_PROFILE', 'COPILOT_HOME'])
    vi.stubEnv(key, undefined)
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  argv = process.argv
  process.argv = [process.execPath, cli]
})

afterEach(() => {
  process.argv = argv
  vi.unstubAllEnvs()
  rmSync(sandbox, { recursive: true, force: true })
})

function write(path: string, contents: string, mode?: number) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents, { mode })
}

function json(path: string) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function init(flags: string[] = [], status = 0) {
  const result = spawnSync(process.execPath, [cli, 'init', ...flags], {
    cwd: project,
    env,
    encoding: 'utf8',
    timeout: 10_000,
  })
  expect(result.error).toBeUndefined()
  expect(result.status, result.stderr).toBe(status)
  return result
}

function legacyPaths() {
  return [
    join(userHome, '.claude', 'settings.json'),
    join(userHome, '.claude.json'),
    join(userHome, '.gemini', 'settings.json'),
    join(userHome, '.codex', 'config.toml'),
  ]
}

function extraPaths(platform = process.platform): Record<ExtraClient, string> {
  const desktop =
    platform === 'darwin'
      ? join(userHome, 'Library', 'Application Support')
      : env.XDG_CONFIG_HOME!
  return {
    opencode: join(env.XDG_CONFIG_HOME!, 'opencode', 'opencode.json'),
    pi: join(userHome, '.pi', 'agent', 'mcp.json'),
    zcode: join(userHome, '.zcode', 'cli', 'config.json'),
    antigravity: join(userHome, '.gemini', 'config', 'mcp_config.json'),
    cursor: join(userHome, '.cursor', 'mcp.json'),
    vscode: join(desktop, 'Code', 'User', 'mcp.json'),
    'claude-desktop': join(desktop, 'Claude', 'claude_desktop_config.json'),
  }
}

function hookPaths(id: ExtraClient, path = extraPaths()[id]) {
  const directory = dirname(path)
  if (id === 'opencode') return [join(directory, 'plugins', 'ghostmem.js')]
  if (id === 'pi') return [join(directory, 'extensions', 'ghostmem.js')]
  if (id === 'antigravity') return ['plugin.json', 'hooks.json'].map(name => join(directory, 'plugins', 'ghostmem', name))
  if (id === 'cursor') return [join(directory, 'hooks.json')]
  return []
}

function expectedEntry(id: string, command = process.execPath) {
  const args = [realpathSync(cli), 'mcp']
  const env = {
    GHOSTMEM_INIT_OWNER: createHash('sha256')
      .update(JSON.stringify([command, args]))
      .digest('hex'),
  }
  if (id === 'opencode') {
    return {
      type: 'local',
      command: [command, ...args],
      enabled: true,
      environment: env,
    }
  }
  return {
    ...(id === 'vscode' || id === 'claude-code' || id === 'zcode' ? { type: 'stdio' } : {}),
    command,
    args,
    env,
  }
}

test('A45 previews all eleven with explicit MCP-only instructions and retains the three-client default', () => {
  const defaults = legacyPaths()
  const dsh = join(userHome, '.dsh', 'profiles', 'web')
  const additions = [...extra.flatMap(({ id }) => [...hookPaths(id), extraPaths()[id]]), join(dsh, 'cordis.patch.yml'), join(dsh, 'ghostmem.mjs')]
  const paths = [...defaults, ...additions]
  write(join(userHome, '.opencode', 'bin', 'opencode'), '#!/bin/sh\n', 0o700)
  write(join(userHome, '.local', 'bin', 'agy'), '#!/bin/sh\n', 0o700)
  write(join(sandbox, 'bin', 'cursor'), '#!/bin/sh\n', 0o700)
  mkdirSync(dirname(extraPaths()['claude-desktop']), { recursive: true })

  const before = detectClients()
  expect(before.map(({ id }) => id)).toEqual(ids)
  expect(
    before.every(
      ({ mcpInstalled, hooksInstalled }) => !mcpInstalled && !hooksInstalled,
    ),
  ).toBe(true)
  for (const id of ['opencode', 'antigravity', 'cursor']) {
    expect(before.find((agent) => agent.id === id)).toMatchObject({
      detected: true,
      binaryFound: true,
      configDirExists: false,
    })
  }
  expect(before.find(({ id }) => id === 'claude-desktop')).toMatchObject({
    detected: true,
    configDirExists: true,
  })

  expect(
    JSON.parse(init(['--agents', 'all', '--instructions', 'none', '--dry-run']).stdout).files,
  ).toEqual(paths)
  expect(inspectClients({ agents: 'all', instructions: 'none' })).toEqual(
    paths.map((path) => ({
      path,
      changed: true,
      bytes: expect.any(Number),
    })),
  )
  expect(paths.some((path) => existsSync(path))).toBe(false)
  expect(existsSync(env.GHOSTMEM_HOME!)).toBe(false)

  expect(JSON.parse(init(['--instructions', 'none']).stdout).files).toEqual(defaults)
  expect(additions.some((path) => existsSync(path))).toBe(false)
  expect(JSON.parse(init(['--agents', 'all', '--instructions', 'none']).stdout).files).toEqual(additions)
  expect(paths.every((path) => existsSync(path))).toBe(true)
  expect(inspectClients({ agents: 'all', instructions: 'none' })).toEqual([])

  const clients = detectClients()
  for (const agent of clients) {
    expect(agent).toMatchObject({
      detected: true,
      configDirExists: true,
      mcpInstalled: true,
      supportsHooks: agent.id !== 'claude-desktop',
      hooksInstalled: !['codex-cli', 'claude-desktop', 'vscode'].includes(agent.id),
    })
  }
  for (const [index, alias] of [
    'claude',
    'gemini',
    'codex',
    ...extra.map(({ id }) => id),
  ].entries()) {
    expect(clients[index].installCommand).toBe(
      `ghostmem init --agents ${alias}`,
    )
  }
  expect(clients[0].mcpSnippet).toEqual({
    mcpServers: { ghostmem: expectedEntry('claude-code') },
  })
  expect(clients[1].mcpSnippet).toEqual({
    mcpServers: { ghostmem: expectedEntry('gemini-cli') },
  })
  const codexBody = `[mcp_servers.ghostmem]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([realpathSync(cli), 'mcp'])}\n`
  expect(clients[2].mcpSnippet).toEqual({ toml: codexBody })
  expect(readFileSync(defaults[3], 'utf8')).toContain(codexBody)
  for (const { id } of extra) {
    const settings = json(extraPaths()[id])
    if (id === 'zcode') delete settings.hooks
    expect(clients.find((agent) => agent.id === id)?.mcpSnippet).toEqual(settings)
  }

  expect(
    JSON.parse(init(['--agents', 'all', '--uninstall']).stdout).files,
  ).toEqual(paths)
  expect(
    detectClients().every(
      ({ mcpInstalled, hooksInstalled }) => !mcpInstalled && !hooksInstalled,
    ),
  ).toBe(true)
  expect(
    JSON.parse(init(['--agents', 'all', '--uninstall']).stdout).files,
  ).toEqual([])
}, 30_000)

test('VS Code only installs the shared Copilot hook when explicitly requested', () => {
  const hook = join(userHome, '.copilot', 'hooks', 'ghostmem.json')
  const flags = ['--agents', 'vscode', '--instructions', 'none']
  init(flags)
  expect(existsSync(hook)).toBe(false)
  init([...flags, '--uninstall'])
  expect(existsSync(hook)).toBe(false)
  init(flags)
  expect(JSON.parse(init([...flags, '--copilot-hooks']).stdout).files).toEqual([hook])
  expect(json(hook).hooks.sessionStart[0].command).toContain('inject')
  expect(JSON.parse(init([...flags, '--copilot-hooks']).stdout).files).toEqual([])
  init([...flags, '--uninstall'])
  expect(existsSync(hook)).toBe(false)
})

test.each(['desktop', 'web'])('DeepSeek Harness %s keeps user YAML and rolls back the plugin together with its patch', profile => {
  env.DSH_HOME = join(sandbox, 'dsh')
  env.GHOSTMEM_DSH_PROFILE = profile
  const directory = join(env.DSH_HOME, 'profiles', profile)
  const patch = join(directory, 'cordis.patch.yml')
  const plugin = join(directory, 'ghostmem.mjs')
  const original = '# Keep this comment\n- id: user-config\n  disabled: true # a user choice\n'
  write(patch, original)
  const flags = ['--agents', 'dsh', '--instructions', 'none']
  const result = JSON.parse(init(flags).stdout)
  expect(result.files).toEqual([patch, plugin])
  expect(readFileSync(patch, 'utf8').startsWith(original)).toBe(true)
  expect(spawnSync(process.execPath, ['--check', plugin]).status).toBe(0)
  expect(readFileSync(plugin, 'utf8')).toContain('timeout: 5000')
  // DSH reformats the patch on save.
  const formatted = readFileSync(patch, 'utf8').replace('# <<< GhostMem <<<', '\n# <<< GhostMem <<<')
  write(patch, formatted)
  vi.stubEnv('DSH_HOME', env.DSH_HOME)
  vi.stubEnv('GHOSTMEM_DSH_PROFILE', profile)
  expect(detectClients().find(agent => agent.id === 'deepseek-harness')).toMatchObject({ mcpInstalled: true, hooksInstalled: true })
  expect(JSON.parse(init(flags).stdout).files).toEqual([])
  expect(readFileSync(patch, 'utf8')).toBe(formatted)
  env.GHOSTMEM_DSH_PROFILE = profile === 'web' ? 'desktop' : 'web'
  init(['--rollback', result.backupId])
  expect(existsSync(plugin)).toBe(false)
  expect(readFileSync(patch, 'utf8')).toBe(original)
  env.GHOSTMEM_DSH_PROFILE = profile
  init(flags)
  const modified = readFileSync(plugin, 'utf8') + '// user edit\n'
  write(plugin, modified)
  expect(JSON.parse(init([...flags, '--uninstall']).stdout).files).toEqual([])
  expect(readFileSync(plugin, 'utf8')).toBe(modified)
  expect(readFileSync(patch, 'utf8')).toContain('ghostmem-runtime')
})

test('DeepSeek Harness mounts MCP once per main agent and releases a cancelled mount', () => {
  const directory = join(userHome, '.dsh', 'profiles', 'web')
  init(['--agents', 'dsh', '--instructions', 'none'])
  for (const name of ['dsh-llm', 'dsh-mcp-client']) {
    const module = join(directory, 'node_modules', '@deepseek-ai', name)
    write(join(module, 'package.json'), JSON.stringify({ type: 'module', exports: './index.js' }))
    write(join(module, 'index.js'), 'export const createUserMessage = message => message')
  }
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { apply } from './ghostmem.mjs'
    const handlers = {}
    apply({ on(name, fn) { handlers[name] = fn } })
    const mounts = []
    const controller = new AbortController()
    const create = (cwd, origin = 'user') => ({
      session: { id: cwd, header: { cwd, origin } }, status: 'idle',
      ctx: { plugin(_, options) {
        const fiber = { options, disposed: false, await() {}, dispose() { this.disposed = true } }
        mounts.push(fiber)
        return fiber
      } },
      inject() { throw Error('Unexpected injection into an unbound project') },
    })
    const agent = create(process.argv[1])
    const start = input => handlers['agent/created'](input)
    await start({ agent, source: 'startup' })
    await start({ agent, source: 'startup' })
    await start({ agent: create('/'), source: 'startup' })
    await start({ agent: create(process.env.HOME), source: 'startup' })
    await start({ agent: create('relative'), source: 'startup' })
    await start({ agent: create(process.argv[1], 'subagent'), source: 'startup' })
    await start({ agent: create(process.argv[1]) })
    assert.equal(mounts.length, 1)
    assert.deepEqual(mounts[0].options.args.slice(-2), ['--cwd', process.argv[1]])
    const cancelled = create(process.argv[1])
    const mount = cancelled.ctx.plugin
    cancelled.ctx.plugin = (...args) => {
      const fiber = mount(...args)
      fiber.await = () => controller.abort()
      return fiber
    }
    await start({ agent: cancelled, source: 'startup', signal: controller.signal })
    assert.equal(mounts[1].disposed, true)
    assert.equal(mounts[0].disposed, false)
    await handlers.dispose()
    assert.equal(mounts[0].disposed, true)
  `, project], { cwd: directory, env, encoding: 'utf8', timeout: 10_000 })
  expect(result.status, result.stderr).toBe(0)
})

test('ZCode preserves user hooks and disabled state in the same transaction as MCP', () => {
  const path = extraPaths().zcode
  const user = { matcher: 'startup', hooks: [{ type: 'process', command: 'user-hook', args: [] }] }
  const original = { hooks: { enabled: false, events: { SessionStart: [user] } }, mcp: { servers: {} } }
  write(path, JSON.stringify(original))
  const flags = ['--agents', 'zcode', '--instructions', 'none']
  expect(JSON.parse(init(flags).stdout).files).toEqual([path])
  const settings = json(path)
  expect(settings.hooks.enabled).toBe(false)
  expect(settings.hooks.events.SessionStart[0]).toEqual(user)
  expect(settings.hooks.events.SessionStart[1]).not.toHaveProperty('matcher')
  expect(settings.mcp.servers.ghostmem).toEqual(expectedEntry('zcode'))
  expect(JSON.parse(init(flags).stdout).files).toEqual([])
  init([...flags, '--uninstall'])
  expect(json(path)).toEqual(original)
  delete (original.hooks as { enabled?: boolean }).enabled
  write(path, JSON.stringify(original))
  init(flags)
  expect(json(path).hooks).not.toHaveProperty('enabled')
  const changed = json(path)
  changed.hooks.events.SessionStart[1].matcher = 'resume'
  write(path, JSON.stringify(changed))
  expect(JSON.parse(init(flags).stdout).files).toEqual([])
  init([...flags, '--uninstall'])
  expect(json(path).hooks.events.SessionStart[0]).toEqual(user)
})

test.each(extra)(
  'A45 $id installs its MCP format and preserves user-managed settings',
  ({ id, alias, key }) => {
    const path = extraPaths()[id]
    const flags = [
      '--agents',
      alias,
      '--experimental-hooks',
      '--instructions', 'none',
    ]
    const original =
      id === 'zcode'
        ? {
            unrelated: { keep: true },
            plugins: { enabledPlugins: { demo: true } },
            mcp: { servers: { existing: { type: 'stdio', command: 'my-server', args: [] } } },
          }
        : {
            unrelated: { keep: true },
            [key]: { existing: { command: 'my-server' } },
          }
    const withGhostMem = (entry: unknown) =>
      id === 'zcode'
        ? {
            ...original,
            mcp: {
              ...(original.mcp as Record<string, unknown>),
              servers: {
                ...((original.mcp as { servers: Record<string, unknown> }).servers),
                ghostmem: entry,
              },
            },
          }
        : {
            ...original,
            [key]: { ...(original[key as keyof typeof original] as Record<string, unknown>), ghostmem: entry },
          }
    const server = expectedEntry(id)
    const installed = withGhostMem(server)
    const files = [...hookPaths(id), path]
    if (id === 'zcode') Object.assign(installed, { hooks: { enabled: true, events: { SessionStart: [{ hooks: [expect.objectContaining({ type: 'process', command: process.execPath })] }] } } })
    write(path, JSON.stringify(original))
    expect(JSON.parse(init(flags).stdout).files).toEqual(files)
    expect(json(path)).toEqual(installed)
    expect(JSON.parse(init(flags).stdout).files).toEqual([])

    const oldEntry = expectedEntry(id, join(sandbox, 'old-install', 'node'))
    write(path, JSON.stringify(withGhostMem(oldEntry)))
    expect(JSON.parse(init(flags).stdout).files).toEqual([path])
    expect(json(path)).toEqual(installed)
    expect(JSON.parse(init([...flags, '--uninstall']).stdout).files).toEqual(files)
    expect(json(path)).toEqual(original)

    const custom =
      id === 'opencode'
        ? { type: 'local', command: ['my-server'] }
        : { command: 'my-server', args: [] }
    const edited =
      id === 'opencode'
        ? { ...server, enabled: false }
        : { ...server, args: ['user-changed'] }
    for (const entry of [custom, edited]) {
      const contents = JSON.stringify(withGhostMem(entry))
      write(path, contents)
      expect(init(flags).stderr).toContain(
        'preserved an existing user-managed MCP entry',
      )
      expect(JSON.parse(init([...flags, '--uninstall']).stdout).files).toEqual(id === 'zcode' ? [path] : hookPaths(id))
      expect(json(path)).toEqual(JSON.parse(contents))
    }
  },
  30_000,
)

test.each(extra)(
  'A45 $id refuses JSONC and leaves the file untouched during inspection',
  ({ id, key }) => {
    const path = extraPaths()[id]
    const contents = `{\n  // User configuration\n  "${key}": {},\n}\n`
    write(path, contents)
    expect(
      inspectClients({ agents: 'all' }).map((change) => change.path),
    ).not.toContain(path)
    for (const flags of [[], ['--dry-run'], ['--uninstall']]) {
      expect(init(['--agents', `claude,${id}`, ...flags], 1).stderr).toContain(
        `Invalid JSON in ${path}. GhostMem init requires strict JSON.`,
      )
      expect(legacyPaths().some((file) => existsSync(file))).toBe(false)
      expect(readFileSync(path, 'utf8')).toBe(contents)
    }
  },
  30_000,
)

test('A45 OpenCode honors OPENCODE_CONFIG and falls back to the home config directory', () => {
  const flags = ['--agents', 'opencode', '--instructions', 'none']
  const path = join(sandbox, 'custom', 'opencode.json')
  env.OPENCODE_CONFIG = path
  vi.stubEnv('OPENCODE_CONFIG', path)
  expect(inspectClients({ agents: 'opencode', instructions: 'none' }).map(item => item.path)).toEqual([...hookPaths('opencode', path), path])
  expect(JSON.parse(init(flags).stdout).files).toEqual([...hookPaths('opencode', path), path])
  expect(json(path)).toEqual({ mcp: { ghostmem: expectedEntry('opencode') } })
  expect(
    detectClients().find(({ id }) => id === 'opencode')?.mcpInstalled,
  ).toBe(true)
  expect(existsSync(extraPaths().opencode)).toBe(false)
  expect(JSON.parse(init([...flags, '--uninstall']).stdout).files).toEqual([...hookPaths('opencode', path), path])
  delete env.OPENCODE_CONFIG
  delete env.XDG_CONFIG_HOME
  vi.stubEnv('OPENCODE_CONFIG', undefined)
  vi.stubEnv('XDG_CONFIG_HOME', undefined)
  const fallback = join(userHome, '.config', 'opencode', 'opencode.json')
  expect(JSON.parse(init(flags).stdout).files).toEqual([...hookPaths('opencode', fallback), fallback])
  expect(
    detectClients().find(({ id }) => id === 'opencode')?.mcpInstalled,
  ).toBe(true)
})

test.each(['darwin', 'linux'] as const)(
  'A45 desktop inspection uses the %s user config paths',
  (platform) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...original, value: platform })
    try {
      const paths = extraPaths(platform)
      expect(
        inspectClients({ agents: 'vscode,claude-desktop', instructions: 'none' }).map(
          ({ path }) => path,
        ),
      ).toEqual([...hookPaths('vscode'), paths.vscode, paths['claude-desktop']])
    } finally {
      Object.defineProperty(process, 'platform', original)
    }
  },
)

test.skipIf(!opencodeBinary)(
  'A46 real OpenCode connects to GhostMem in a clean environment',
  async () => {
    init(['--agents', 'opencode'])
    const openCodeOptions = {
      cwd: project,
      env: {
        ...env,
        OPENCODE_DISABLE_AUTOUPDATE: 'true',
        OPENCODE_DISABLE_MODELS_FETCH: 'true',
        OPENCODE_SERVER_PASSWORD: randomUUID(),
      },
    }
    const openCode = (args: string[]) => {
      const result = spawnSync(opencodeBinary!, args, {
        ...openCodeOptions,
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(result.error).toBeUndefined()
      expect(result.status, result.stderr).toBe(0)
      return stripVTControlCharacters(result.stdout).trim()
    }
    const connected = /\bghostmem\s+connected\b/i
    const list = ['mcp', 'list']
    let output: string
    if (!openCode([...list, '--help']).includes('--standalone')) {
      output = openCode(list)
    } else {
      const server = spawn(
        opencodeBinary!,
        ['serve', '--hostname', '127.0.0.1', '--port', '0'],
        {
          ...openCodeOptions,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 30_000,
        },
      )
      const closed = new Promise<void>((resolve) =>
        server.once('close', () => resolve()),
      )
      let diagnostics = ''
      server.on('error', (error) => {
        diagnostics += error.message
      })
      server.stderr.on('data', (data: Buffer) => {
        diagnostics += data.toString()
      })
      try {
        let url: string | undefined
        for await (const line of createInterface({ input: server.stdout })) {
          url = line.match(
            /\bserver listening on (http:\/\/127\.0\.0\.1:\d+)\b/,
          )?.[1]
          if (url) break
        }
        expect(url, diagnostics).toBeDefined()
        const args = [...list, '--server', url!]
        // The first request starts the workspace; MCP connections settle asynchronously.
        const deadline = Date.now() + 10_000
        output = openCode(args)
        while (!connected.test(output) && Date.now() < deadline) {
          await delay(200)
          output = openCode(args)
        }
      } finally {
        server.kill()
        await closed
      }
    }
    console.info(`OpenCode mcp list output:\n${output}`)
    expect(output).toMatch(connected)
  },
  45_000,
)
