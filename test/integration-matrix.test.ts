import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { parse } from 'yaml'
import { hash } from '../src/util.js'

const cli = resolve('dist/cli.js')
const realCli = realpathSync(cli)
const hookEntry = resolve('dist/hook-entry.js')
const marker = '<!-- ghostmem:init-v1:start -->'
const excludeMarker = '# >>> GhostMem Agents Instructions >>>'
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Json = any
type HttpResult = {
  status: number
  headers: http.IncomingHttpHeaders
  body: string
  json: Json
  cookie?: string
}

function write(path: string, data: string | Buffer, mode?: number) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { mode })
}
const text = (path: string) => readFileSync(path, 'utf8')

function httpCall(
  port: number,
  method: string,
  path: string,
  options: {
    headers?: Record<string, string>
    body?: string
    host?: string
  } = {},
): Promise<HttpResult> {
  return new Promise((done, reject) => {
    const headers: Record<string, string> = { ...(options.headers ?? {}) }
    if (!Object.keys(headers).some((key) => key.toLowerCase() === 'host'))
      headers.Host = options.host ?? `127.0.0.1:${port}`
    const body = options.body === undefined ? undefined : Buffer.from(options.body)
    if (body !== undefined) headers['Content-Length'] = String(body.length)
    const req = http.request(
      { hostname: '127.0.0.1', port, method, path, headers },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let json: Json
          try {
            json = JSON.parse(raw)
          } catch {
            json = undefined
          }
          const setCookie = res.headers['set-cookie']?.[0]
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw,
            json,
            cookie: setCookie?.split(';')[0],
          })
        })
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-matrix-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const state = join(root, 'ghostmem-home')
  const bin = join(root, 'bin')
  const tmp = join(root, 'tmp')
  for (const dir of [home, state, bin, tmp]) mkdirSync(dir, { recursive: true })
  for (const name of [
    'claude',
    'gemini',
    'codex',
    'opencode',
    'pi',
    'zcode',
    'agy',
    'cursor',
    'code',
    'claude-desktop',
  ]) {
    const path = join(bin, name)
    write(path, '#!/bin/sh\nexit 0\n', 0o755)
    chmodSync(path, 0o755)
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    OPENCODE_CONFIG: join(home, '.config', 'opencode', 'opencode.json'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    ZCODE_HOME: join(home, '.zcode'),
    GHOSTMEM_HOME: state,
    PATH: [bin, process.env.PATH ?? ''].join(process.platform === 'win32' ? ';' : ':'),
    NODE_ENV: 'test',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
  }
  for (const key of [
    'GHOSTMEM_MACHINE_ID',
    'GHOSTMEM_CWD',
    'GHOSTMEM_PROJECT',
    'GHOSTMEM_FAULT',
    'GHOSTMEM_PAUSE',
  ])
    delete env[key]

  function run(
    args: string[],
    options: { cwd?: string; env?: Record<string, string>; status?: number } = {},
  ) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: options.cwd ?? root,
      env: { ...env, ...options.env },
      encoding: 'utf8',
      timeout: 20_000,
    })
    expect(result.status, `${args.join(' ')}\n${result.stderr}`).toBe(
      options.status ?? 0,
    )
    return result
  }
  const json = <T = Json>(
    args: string[],
    options: { cwd?: string; env?: Record<string, string> } = {},
  ): T => JSON.parse(run(args, options).stdout) as T
  function git(args: string[], cwd = root) {
    const result = spawnSync('git', args, {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 8000,
    })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  function repo(path: string, trackedAgents?: string) {
    mkdirSync(path, { recursive: true })
    git(['init', '-b', 'main', '--quiet'], path)
    if (trackedAgents !== undefined) write(join(path, 'AGENTS.md'), trackedAgents)
    git(['add', '-A'], path)
    const tree = git(['write-tree'], path).trim()
    const head = git(
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit-tree', tree, '-m', 'fixture'],
      path,
    ).trim()
    git(['update-ref', 'refs/heads/main', head], path)
  }
  const configPath = join(state, 'config.yaml')
  return { root, home, state, bin, env, run, json, git, repo, configPath }
}

type Fixture = ReturnType<typeof fixture>

async function startUi(
  f: Fixture,
  options: { useAuth?: boolean; args?: string[] } = {},
) {
  const useAuth = options.useAuth ?? true
  const child = spawn(
    process.execPath,
    [cli, 'ui', '--port', '0', '--no-open', '--allow-root', f.root, ...(options.args ?? [])],
    { cwd: f.root, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null)
      await new Promise<void>((done) => {
        child.once('close', () => done())
        child.kill('SIGTERM')
      })
  })
  const info = await new Promise<{ port: number; token?: string }>((done, reject) => {
    let out = ''
    let err = ''
    const timer = setTimeout(() => reject(Error(`UI launch timeout: ${err}`)), 10_000)
    child.stderr.on('data', (data) => {
      err += data
    })
    child.stdout.on('data', (data) => {
      out += data
      const match =
        /GhostMem UI: http:\/\/127\.0\.0\.1:(\d+)\/(?:#token=([^\s]+))?/.exec(out)
      if (match) {
        clearTimeout(timer)
        done({ port: Number(match[1]), token: match[2] })
      }
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(Error(`UI exited ${code}: ${err}`))
    })
  })
  const port = info.port
  const origin = `http://127.0.0.1:${port}`
  let authHeaders: Record<string, string> = {}
  if (useAuth) {
    expect(info.token, 'expected token in authenticated UI launch URL').toBeTruthy()
    const boot = await httpCall(port, 'POST', '/api/auth/bootstrap', {
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: info.token }),
    })
    expect(boot.status, boot.body).toBe(200)
    authHeaders = {
      Cookie: boot.cookie!,
      'X-GhostMem-Session': boot.json.sessionProof,
      'X-GhostMem-CSRF': boot.json.csrfToken,
    }
  } else {
    expect(info.token ?? '').toBe('')
  }
  function api(
    path: string,
    body?: unknown,
    override: Record<string, string> = {},
    method = body === undefined ? 'GET' : 'POST',
  ) {
    const mutation = method !== 'GET'
    return httpCall(port, method, path, {
      headers: {
        ...(mutation ? { Origin: origin, 'Content-Type': 'application/json' } : {}),
        ...authHeaders,
        ...override,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  }
  function raw(
    path: string,
    options: {
      method?: string
      headers?: Record<string, string>
      body?: string
      host?: string
    } = {},
  ) {
    return httpCall(port, options.method ?? 'GET', path, options)
  }
  return { child, port, token: info.token, origin, api, raw }
}

const clientIds = [
  'claude-code',
  'gemini-cli',
  'codex-cli',
  'opencode',
  'pi',
  'zcode',
  'antigravity',
  'cursor',
  'vscode',
  'claude-desktop',
] as const
type ClientId = (typeof clientIds)[number]

type McpFormat = 'claude' | 'mcp-servers' | 'opencode' | 'vscode' | 'zcode'
type ClientLayout = {
  name: string
  mcpPath: string
  format: 'json' | 'toml'
  mcpFormat?: McpFormat
  mcpKey?: string
  hooksPath?: string
  instructionPath?: string
  supportsHooks: boolean
}

function clientLayouts(env: NodeJS.ProcessEnv, home: string): Record<ClientId, ClientLayout> {
  const xdg = env.XDG_CONFIG_HOME!
  const desktop =
    process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support')
      : xdg
  const claudeDir = env.CLAUDE_CONFIG_DIR!
  const geminiDir = join(home, '.gemini')
  const codexDir = env.CODEX_HOME!
  const opencodeConfig = env.OPENCODE_CONFIG!
  const piDir = env.PI_CODING_AGENT_DIR!
  const zcodeDir = env.ZCODE_HOME!
  const cursorDir = join(home, '.cursor')
  const vscodeDir = join(desktop, 'Code', 'User')
  const claudeDesktopDir = join(desktop, 'Claude')
  return {
    'claude-code': {
      name: 'Claude Code',
      mcpPath: join(claudeDir, '.claude.json'),
      format: 'json',
      mcpFormat: 'claude',
      mcpKey: 'mcpServers',
      hooksPath: join(claudeDir, 'settings.json'),
      instructionPath: join(claudeDir, 'CLAUDE.md'),
      supportsHooks: true,
    },
    'gemini-cli': {
      name: 'Gemini CLI',
      mcpPath: join(geminiDir, 'settings.json'),
      format: 'json',
      mcpFormat: 'mcp-servers',
      mcpKey: 'mcpServers',
      hooksPath: join(geminiDir, 'settings.json'),
      instructionPath: join(geminiDir, 'GEMINI.md'),
      supportsHooks: true,
    },
    'codex-cli': {
      name: 'Codex CLI',
      mcpPath: join(codexDir, 'config.toml'),
      format: 'toml',
      hooksPath: join(codexDir, 'hooks.json'),
      instructionPath: join(codexDir, 'AGENTS.md'),
      supportsHooks: true,
    },
    opencode: {
      name: 'OpenCode',
      mcpPath: opencodeConfig,
      format: 'json',
      mcpFormat: 'opencode',
      mcpKey: 'mcp',
      instructionPath: join(dirname(opencodeConfig), 'AGENTS.md'),
      hooksPath: join(dirname(opencodeConfig), 'plugins', 'ghostmem.js'),
      supportsHooks: true,
    },
    pi: {
      name: 'Pi',
      mcpPath: join(piDir, 'mcp.json'),
      format: 'json',
      mcpFormat: 'mcp-servers',
      mcpKey: 'mcpServers',
      instructionPath: join(piDir, 'AGENTS.md'),
      hooksPath: join(piDir, 'extensions', 'ghostmem.js'),
      supportsHooks: true,
    },
    zcode: {
      name: 'ZCode',
      mcpPath: join(zcodeDir, 'cli', 'config.json'),
      format: 'json',
      mcpFormat: 'zcode',
      mcpKey: 'mcp',
      instructionPath: join(zcodeDir, 'AGENTS.md'),
      hooksPath: join(zcodeDir, 'cli', 'config.json'),
      supportsHooks: true,
    },
    antigravity: {
      name: 'Antigravity',
      mcpPath: join(geminiDir, 'config', 'mcp_config.json'),
      format: 'json',
      mcpFormat: 'mcp-servers',
      mcpKey: 'mcpServers',
      instructionPath: join(geminiDir, 'GEMINI.md'),
      hooksPath: join(geminiDir, 'config', 'plugins', 'ghostmem', 'hooks.json'),
      supportsHooks: true,
    },
    cursor: {
      name: 'Cursor',
      mcpPath: join(cursorDir, 'mcp.json'),
      format: 'json',
      mcpFormat: 'mcp-servers',
      mcpKey: 'mcpServers',
      hooksPath: join(cursorDir, 'hooks.json'),
      supportsHooks: true,
    },
    vscode: {
      name: 'VS Code',
      mcpPath: join(vscodeDir, 'mcp.json'),
      format: 'json',
      mcpFormat: 'vscode',
      mcpKey: 'servers',
      instructionPath: join(vscodeDir, 'prompts', 'ghostmem.instructions.md'),
      supportsHooks: false,
    },
    'claude-desktop': {
      name: 'Claude Desktop',
      mcpPath: join(claudeDesktopDir, 'claude_desktop_config.json'),
      format: 'json',
      mcpFormat: 'mcp-servers',
      mcpKey: 'mcpServers',
      supportsHooks: false,
    },
  }
}

function expectedMcpEntry(format: McpFormat, command = process.execPath) {
  const args = [realCli, 'mcp']
  const env = {
    GHOSTMEM_INIT_OWNER: hash(JSON.stringify([command, args])),
  }
  if (format === 'opencode')
    return {
      type: 'local',
      command: [command, ...args],
      enabled: true,
      environment: env,
    }
  return {
    ...(format === 'claude' || format === 'vscode' || format === 'zcode' ? { type: 'stdio' } : {}),
    command,
    args,
    env,
  }
}

test(
  'Matrix 1: global mode installs, reports, and uninstalls all 10 clients while preserving user data',
  async () => {
    const f = fixture()
    const layouts = clientLayouts(f.env, f.home)
    const linked = join(f.root, 'linked-repo')
    f.repo(linked)
    f.json(['link', linked, '--mode', 'full'])
    const ui = await startUi(f)

    const sharedGeminiPath = layouts['gemini-cli'].instructionPath!
    const sharedGeminiOriginal = Buffer.from(
      '# Personal Gemini guidance\r\nKeep this shared text verbatim.\r\n',
    )
    const seeds: Record<
      ClientId,
      { config: boolean; hooks: boolean; instruction: boolean }
    > = {
      'claude-code': { config: true, hooks: true, instruction: true },
      'gemini-cli': { config: true, hooks: true, instruction: true },
      'codex-cli': { config: true, hooks: true, instruction: true },
      opencode: { config: false, hooks: false, instruction: false },
      pi: { config: true, hooks: false, instruction: false },
      zcode: { config: true, hooks: false, instruction: true },
      antigravity: { config: true, hooks: false, instruction: true },
      cursor: { config: true, hooks: false, instruction: false },
      vscode: { config: true, hooks: false, instruction: true },
      'claude-desktop': { config: false, hooks: false, instruction: false },
    }

    for (const id of clientIds) {
      const layout = layouts[id]
      const seed = seeds[id]
      let originalConfigBytes: Buffer | undefined
      let originalConfigObj: Json
      let originalHooksBytes: Buffer | undefined
      let originalInstructionBytes: Buffer | undefined

      // ---- Pre-seed realistic user configuration/markdown for this client ----
      if (id === 'codex-cli') {
        if (seed.config) {
          originalConfigBytes = Buffer.from(
            '# User Codex settings\nmodel = "user-model"\n\n[mcp_servers.existing]\ncommand = "echo"\nargs = ["existing"]\n',
          )
          write(layout.mcpPath, originalConfigBytes)
        }
        if (seed.hooks) {
          const hooksDoc = {
            customHookSetting: true,
            hooks: {
              Stop: [{ hooks: [{ type: 'command', command: 'echo user-codex-stop' }] }],
            },
          }
          originalHooksBytes = Buffer.from(`${JSON.stringify(hooksDoc, null, 2)}\n`)
          write(layout.hooksPath!, originalHooksBytes)
        }
      } else if (layout.format === 'json') {
        const key = layout.mcpKey!
        if (seed.config) {
          const existing =
            id === 'opencode'
              ? { type: 'local', command: ['echo', 'existing'], enabled: true }
              : { command: 'echo', args: ['existing'] }
          const doc: Json =
            id === 'zcode'
              ? {
                  customKey: `${id}-keep`,
                  theme: 'user-theme',
                  mcp: { servers: { existing } },
                }
              : {
                  customKey: `${id}-keep`,
                  theme: 'user-theme',
                  [key]: { existing },
                }
          if (seed.hooks && layout.hooksPath === layout.mcpPath) {
            doc.hooks = {
              SessionStart: [
                { hooks: [{ type: 'command', command: 'echo user-gemini-start' }] },
              ],
            }
          }
          originalConfigObj = structuredClone(doc)
          originalConfigBytes = Buffer.from(`${JSON.stringify(doc, null, 2)}\n`)
          write(layout.mcpPath, originalConfigBytes)
        }
        if (seed.hooks && layout.hooksPath !== layout.mcpPath) {
          const hooksDoc = {
            customHookSetting: true,
            hooks: {
              Stop: [{ hooks: [{ type: 'command', command: 'echo user-claude-stop' }] }],
            },
          }
          originalHooksBytes = Buffer.from(`${JSON.stringify(hooksDoc, null, 2)}\n`)
          write(layout.hooksPath!, originalHooksBytes)
        }
      }
      if (layout.instructionPath) {
        if (seed.instruction) {
          if (id === 'vscode') {
            originalInstructionBytes = Buffer.from(
              '---\napplyTo: "docs/**"\n---\n\n# Personal VS Code guidance\n\nKeep this text verbatim.\n',
            )
          } else if (id === 'gemini-cli' || id === 'antigravity') {
            originalInstructionBytes = sharedGeminiOriginal
          } else {
            originalInstructionBytes = Buffer.from(
              `# Personal ${layout.name} guidance\r\nKeep this text verbatim.\r\n`,
            )
          }
          write(layout.instructionPath, originalInstructionBytes)
        } else {
          rmSync(layout.instructionPath, { force: true })
        }
      }

      // ---- Install ON via Web UI with default global instruction mode ----
      const install = await ui.api(`/api/clients/${id}/install`, {})
      expect(install.status, install.body).toBe(200)
      expect(install.json).toMatchObject({
        committed: true,
        backupId: expect.any(String),
      })
      const expectedModified = new Set<string>([layout.mcpPath])
      if (layout.hooksPath && layout.hooksPath !== layout.mcpPath)
        expectedModified.add(layout.hooksPath)
      if (id === 'antigravity') expectedModified.add(join(dirname(layout.hooksPath!), 'plugin.json'))
      if (layout.instructionPath) expectedModified.add(layout.instructionPath)
      expect(new Set(install.json.modifiedFiles)).toEqual(expectedModified)
      if (!layout.instructionPath)
        expect((install.json.warnings ?? []).join(' ')).toContain(
          `${layout.name} uses the built-in MCP wake-up guidance`,
        )

      // Exact MCP format and preservation of existing user keys/servers.
      if (layout.format === 'toml') {
        const toml = text(layout.mcpPath)
        expect(toml.startsWith(originalConfigBytes!.toString('utf8'))).toBe(true)
        expect(toml).toContain(
          `[mcp_servers.ghostmem]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([realCli, 'mcp'])}\n`,
        )
      } else {
        const doc = JSON.parse(text(layout.mcpPath))
        const servers = id === 'zcode' ? doc.mcp.servers : doc[layout.mcpKey!]
        expect(servers.ghostmem).toEqual(
          expectedMcpEntry(layout.mcpFormat!),
        )
        if (seed.config) {
          expect(doc.customKey).toBe(`${id}-keep`)
          expect(doc.theme).toBe('user-theme')
          const originalServers =
            id === 'zcode' ? originalConfigObj.mcp.servers : originalConfigObj[layout.mcpKey!]
          expect(servers.existing).toEqual(originalServers.existing)
        }
      }

      if (id === 'opencode' || id === 'pi') {
        expect(text(layout.hooksPath!)).toContain('ghostmem:init-v1:')
      } else if (id === 'zcode') {
        expect(JSON.parse(text(layout.mcpPath)).hooks.events.SessionStart[0].hooks[0]).toMatchObject({ type: 'process', command: process.execPath })
      } else if (id === 'antigravity' || id === 'cursor') {
        const doc = JSON.parse(text(layout.hooksPath!))
        const hook = id === 'antigravity' ? doc.ghostmem.SessionStart[0] : doc.hooks.sessionStart[0]
        expect(hook.command).toContain('inject')
        expect(hook.command).toContain(id)
      } else if (layout.supportsHooks) {
        const hooksDoc = JSON.parse(text(layout.hooksPath!))
        const hooks = hooksDoc.hooks
        expect(hooks, `${id} should have hooks`).toBeTruthy()
        const expectedEvents =
          id === 'claude-code'
            ? ['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'SessionEnd']
            : id === 'gemini-cli'
              ? ['SessionStart', 'AfterAgent', 'PreCompress', 'SessionEnd']
              : ['SessionStart', 'Stop', 'PreCompact', 'SessionEnd']
        for (const event of expectedEvents) {
          const groups = hooks[event]
          expect(Array.isArray(groups), `${id} missing hooks.${event}`).toBe(true)
          const commands = groups.flatMap((group: Json) =>
            Array.isArray(group.hooks)
              ? group.hooks.map((hook: Json) => String(hook.command))
              : [],
          )
          const owned = commands.filter((command: string) =>
            command.includes('ghostmem:init-v1:'),
          )
          expect(owned, `${id} missing owned hook for ${event}`).toHaveLength(1)
          if (event === 'SessionStart' || event === 'UserPromptSubmit') {
            expect(owned[0]).toContain('inject')
            expect(owned[0]).toContain(id)
          } else {
            expect(owned[0]).toContain('hook-entry.js')
            expect(owned[0]).toContain(`--event' '${event}'`)
          }
        }
        expect(JSON.stringify(hooks)).toContain(id)
      } else {
        expect(text(layout.mcpPath)).not.toContain('ghostmem:init-v1:')
        expect(text(layout.mcpPath)).not.toContain('hook-entry.js')
      }

      // Global instruction block written for all 7 clients with a path.
      if (layout.instructionPath) {
        expect(existsSync(layout.instructionPath)).toBe(true)
        const bytes = readFileSync(layout.instructionPath)
        const content = bytes.toString('utf8')
        expect(content).toContain(marker)
        expect(content).toContain('.memory/index.md')
        expect(content).toContain('by task keywords and read the relevant entries in full')
        expect(content).not.toMatch(/(?:overview|architecture|conventions|operations|contracts|pitfalls|preferences)\.md/)
        expect(content).toContain('memory_update')
        if (originalInstructionBytes)
          expect(bytes.subarray(0, originalInstructionBytes.length).equals(originalInstructionBytes)).toBe(true)
      }
      expect(existsSync(join(linked, 'AGENTS.md'))).toBe(false)

      // GET /api/clients reports accurate status and backup count.
      const listed = await ui.api('/api/clients')
      expect(listed.status).toBe(200)
      const report = listed.json.agents.find((agent: Json) => agent.id === id)
      expect(report).toMatchObject({
        id,
        detected: true,
        mcpInstalled: true,
        hooksInstalled: layout.supportsHooks,
        globalInstructionsInstalled: Boolean(layout.instructionPath),
        backupsCount: 1,
      })
      expect(report.globalInstructionsPath).toBe(layout.instructionPath)
      expect(listed.json.backups.find((backup: Json) => backup.id === install.json.backupId))
        .toMatchObject({ agentId: id, action: 'install' })

      // ---- Uninstall OFF via Web UI ----
      const uninstall = await ui.api(`/api/clients/${id}/uninstall`, {})
      expect(uninstall.status, uninstall.body).toBe(200)
      expect(uninstall.json).toMatchObject({
        committed: true,
        backupId: expect.any(String),
      })

      // MCP/Hooks cleanly removed, preserving user keys byte-for-byte where pre-seeded.
      if (layout.format === 'toml') {
        expect(text(layout.mcpPath)).not.toContain('[mcp_servers.ghostmem]')
        if (originalConfigBytes)
          expect(readFileSync(layout.mcpPath).equals(originalConfigBytes)).toBe(true)
      } else {
        const doc = JSON.parse(text(layout.mcpPath))
        const servers = id === 'zcode' ? doc.mcp?.servers : doc[layout.mcpKey!]
        expect(servers?.ghostmem).toBeUndefined()
        expect(text(layout.mcpPath)).not.toContain('GHOSTMEM_INIT_OWNER')
        if (seed.config) {
          expect(doc.customKey).toBe(`${id}-keep`)
          expect(doc.theme).toBe('user-theme')
          const originalServers =
            id === 'zcode' ? originalConfigObj.mcp.servers : originalConfigObj[layout.mcpKey!]
          expect(servers.existing).toEqual(originalServers.existing)
          if (layout.hooksPath !== layout.mcpPath)
            expect(readFileSync(layout.mcpPath).equals(originalConfigBytes!)).toBe(true)
        }
      }
      if (id === 'opencode' || id === 'pi' || id === 'antigravity') {
        expect(existsSync(layout.hooksPath!)).toBe(false)
      } else if (layout.supportsHooks) {
        const hooksFile = text(layout.hooksPath!)
        expect(hooksFile).not.toContain('ghostmem:init-v1:')
        expect(hooksFile).not.toContain('hook-entry.js')
        const hooksDoc = JSON.parse(hooksFile)
        expect(JSON.stringify(hooksDoc.hooks ?? {})).not.toContain('ghostmem')
        if (originalHooksBytes)
          expect(readFileSync(layout.hooksPath!).equals(originalHooksBytes)).toBe(true)
      }
      if (layout.instructionPath) {
        if (originalInstructionBytes) {
          expect(
            readFileSync(layout.instructionPath).equals(originalInstructionBytes),
            `${id} instruction file must restore user bytes`,
          ).toBe(true)
        } else {
          expect(existsSync(layout.instructionPath)).toBe(false)
        }
      }
      if (seed.config && layout.hooksPath === layout.mcpPath && originalConfigBytes)
        expect(readFileSync(layout.mcpPath).equals(originalConfigBytes)).toBe(true)
      expect(existsSync(join(linked, 'AGENTS.md'))).toBe(false)

      const listedAfter = await ui.api('/api/clients')
      const reportAfter = listedAfter.json.agents.find(
        (agent: Json) => agent.id === id,
      )
      expect(reportAfter).toMatchObject({
        mcpInstalled: false,
        hooksInstalled: false,
        globalInstructionsInstalled: false,
        backupsCount: 2,
      })
      expect(
        listedAfter.json.backups.find(
          (backup: Json) => backup.id === uninstall.json.backupId,
        ),
      ).toMatchObject({ agentId: id, action: 'uninstall' })
    }

    // Shared file is still owned by the public fixture original state.
    expect(readFileSync(sharedGeminiPath).equals(sharedGeminiOriginal)).toBe(true)
  },
  60_000,
)

test(
  'Matrix 1: shared GEMINI.md survives until both gemini-cli and antigravity are disconnected',
  async () => {
    const f = fixture()
    const repoPath = join(f.root, 'shared-gemini-repo')
    f.repo(repoPath)
    f.json(['link', repoPath, '--mode', 'full'])
    const geminiPath = join(f.home, '.gemini', 'GEMINI.md')
    expect(existsSync(geminiPath)).toBe(false)
    const ui = await startUi(f)

    expect((await ui.api('/api/clients/gemini-cli/install', {})).status).toBe(200)
    expect((await ui.api('/api/clients/antigravity/install', {})).status).toBe(200)
    expect(existsSync(geminiPath)).toBe(true)
    const bytes = readFileSync(geminiPath)
    expect(bytes.toString('utf8')).toContain(marker)
    const before = statSync(geminiPath, { bigint: true })

    const removedGemini = await ui.api('/api/clients/gemini-cli/uninstall', {})
    expect(removedGemini.status, removedGemini.body).toBe(200)
    expect(removedGemini.json.warnings.join(' ')).toContain('Antigravity')
    expect(removedGemini.json.modifiedFiles).not.toContain(geminiPath)
    expect(readFileSync(geminiPath).equals(bytes)).toBe(true)
    expect(statSync(geminiPath, { bigint: true }).mtimeNs).toBe(before.mtimeNs)
    const state = await ui.api('/api/clients')
    expect(state.json.agents.find((agent: Json) => agent.id === 'antigravity'))
      .toMatchObject({ mcpInstalled: true, globalInstructionsInstalled: true })
    expect(state.json.agents.find((agent: Json) => agent.id === 'gemini-cli'))
      .toMatchObject({ mcpInstalled: false })

    const removedAntigravity = await ui.api('/api/clients/antigravity/uninstall', {})
    expect(removedAntigravity.status, removedAntigravity.body).toBe(200)
    expect(removedAntigravity.json.modifiedFiles).toContain(geminiPath)
    expect(existsSync(geminiPath)).toBe(false)
    expect(existsSync(join(repoPath, 'AGENTS.md'))).toBe(false)
  },
  30_000,
)

test(
  'Matrix 2: project mode across git modes, tracked/new AGENTS.md, dynamic preference sync, and mode switches',
  async () => {
    const f = fixture()
    const repoFull = join(f.root, 'repo-full')
    const repoProjOnly = join(f.root, 'repo-proj-only')
    const repoMcpOnly = join(f.root, 'repo-mcp-only')
    const originalTracked = Buffer.from(
      '# Existing project guidance\r\n\r\nKeep these bytes verbatim.\r\n',
    )
    f.repo(repoFull)
    f.repo(repoProjOnly, originalTracked.toString('utf8'))
    f.repo(repoMcpOnly)

    const project = f.json(['link', repoFull, '--mode', 'full'])
    f.json(['link', repoProjOnly, '--project', project.id, '--mode', 'projection-only'])
    f.json(['link', repoMcpOnly, '--project', project.id, '--mode', 'mcp-only'])
    const group = f.json(['group', 'create', 'Shared Preferences', '--slug', 'shared-preferences'])
    f.json(['group', 'add', group.id, '--project', project.id])
    f.json(['add', '--project', project.id, '--title', 'Project preference alpha', '--content', 'Project local preference body.', '--category', 'preferences'])
    f.json(['add', '--global', '--title', 'Global preference beta', '--content', 'Global preference body.', '--category', 'preferences'])
    f.json(['add', '--group', group.id, '--title', 'Group preference gamma', '--content', 'Group preference body.', '--category', 'preferences'])
    f.json(['add', '--project', project.id, '--title', 'Machine preference secret', '--content', 'Machine local secret body.', '--category', 'preferences', '--locality', 'machine'])

    const layout = clientLayouts(f.env, f.home)
    const ui = await startUi(f)
    for (const id of clientIds)
      expect((await ui.api(`/api/clients/${id}/install`, {})).status).toBe(200)
    const globalPaths = [
      ...new Set(
        clientIds
          .map((id) => layout[id].instructionPath)
          .filter((path): path is string => Boolean(path)),
      ),
    ]
    for (const path of globalPaths) {
      expect(existsSync(path)).toBe(true)
      expect(text(path)).toContain(marker)
    }

    const beforeSwitch = await ui.api('/api/clients')
    expect(beforeSwitch.json.instructionMode).toBe('global')
    const switched = await ui.api('/api/clients/mode', {
      mode: 'project',
      expectedConfigHash: beforeSwitch.json.configHash,
    })
    expect(switched.status, switched.body).toBe(200)
    expect(switched.json).toMatchObject({
      committed: true,
      instructionMode: 'project',
      backupId: expect.any(String),
    })
    expect(parse(text(f.configPath)).integration.instruction_mode).toBe('project')

    // Connected agents lose their global instruction blocks.
    for (const path of globalPaths) {
      expect(!existsSync(path) || !text(path).includes(marker)).toBe(true)
    }

    // repo-full: new AGENTS.md with shared guidance and project identity, ignored by Git.
    const fullAgents = join(repoFull, 'AGENTS.md')
    expect(existsSync(fullAgents)).toBe(true)
    const fullText = text(fullAgents)
    expect(fullText).toContain('.memory/index.md')
    for (const category of [
      'overview.md',
      'architecture.md',
      'conventions.md',
      'contracts.md',
      'pitfalls.md',
      'preferences.md',
    ])
      expect(fullText).not.toContain(category)
    expect(fullText).toMatch(/Current project: [^\n]+\nGroups: /)
    expect(fullText).not.toMatch(/Project preference alpha|Global preference beta|Group preference gamma|Machine preference secret|Machine local secret body/)
    const fullExclude = join(repoFull, '.git', 'info', 'exclude')
    expect(text(fullExclude)).toContain(excludeMarker)
    expect(text(fullExclude)).toContain('/AGENTS.md')
    expect(f.git(['status', '--porcelain'], repoFull)).toBe('')

    // repo-proj-only: tracked AGENTS.md preserved verbatim + block appended, not ignored.
    const projAgents = join(repoProjOnly, 'AGENTS.md')
    const projBytes = readFileSync(projAgents)
    expect(projBytes.subarray(0, originalTracked.length).equals(originalTracked)).toBe(true)
    const projText = projBytes.toString('utf8')
    expect(projText).toContain(marker)
    expect(projText).toMatch(/Current project: [^\n]+\nGroups: /)
    expect(projText).not.toMatch(/Project preference alpha|Global preference beta|Group preference gamma|Machine preference secret/)
    const projExclude = join(repoProjOnly, '.git', 'info', 'exclude')
    expect(text(projExclude)).not.toContain(excludeMarker)
    expect(text(projExclude)).not.toContain('/AGENTS.md')
    expect(f.git(['ls-files', '--', 'AGENTS.md'], repoProjOnly).trim()).toBe('AGENTS.md')
    expect(f.git(['status', '--porcelain'], repoProjOnly)).toContain(' M AGENTS.md')

    // repo-mcp-only: no AGENTS.md and no projected files at all.
    expect(existsSync(join(repoMcpOnly, 'AGENTS.md'))).toBe(false)
    expect(existsSync(join(repoMcpOnly, '.memory'))).toBe(false)
    expect(readdirSync(repoMcpOnly).sort()).toEqual(['.git'])

    // Dynamic stability: unchanged preferences must not rewrite AGENTS.md.
    const stable = statSync(fullAgents, { bigint: true })
    const stableBytes = readFileSync(fullAgents)
    f.run(['sync'], { cwd: repoFull })
    expect(readFileSync(fullAgents).equals(stableBytes)).toBe(true)
    expect(statSync(fullAgents, { bigint: true }).mtimeNs).toBe(stable.mtimeNs)
    expect(statSync(fullAgents, { bigint: true }).ino).toBe(stable.ino)

    // Preference changes affect the index only.
    const added = f.json([
      'add',
      '--project',
      project.id,
      '--title',
      'Auto synced preference delta',
      '--content',
      'Auto synced preference body.',
      '--category',
      'preferences',
    ])
    f.run(['update', added.id, '--project', project.id, '--summary', 'Auto synced preference updated summary'])
    f.run(['sync'], { cwd: repoFull })
    for (const path of [fullAgents, projAgents]) {
      const updated = text(path)
      expect(updated).not.toContain('Auto synced preference updated summary')
      expect(updated).not.toContain('Machine preference secret')
    }
    const updatedProjBytes = readFileSync(projAgents)
    expect(updatedProjBytes.subarray(0, originalTracked.length).equals(originalTracked)).toBe(true)

    // Switch back to global mode.
    const projectState = await ui.api('/api/clients')
    expect(projectState.json.instructionMode).toBe('project')
    const back = await ui.api('/api/clients/mode', {
      mode: 'global',
      expectedConfigHash: projectState.json.configHash,
    })
    expect(back.status, back.body).toBe(200)
    expect(back.json.instructionMode).toBe('global')
    expect(parse(text(f.configPath)).integration.instruction_mode).toBe('global')

    expect(existsSync(fullAgents)).toBe(false)
    expect(text(fullExclude)).not.toContain(excludeMarker)
    expect(text(fullExclude)).not.toContain('/AGENTS.md')
    expect(f.git(['status', '--porcelain'], repoFull)).toBe('')
    expect(readFileSync(projAgents).equals(originalTracked)).toBe(true)
    expect(text(projExclude)).not.toContain(excludeMarker)
    expect(f.git(['status', '--porcelain'], repoProjOnly)).toBe('')
    expect(readdirSync(repoMcpOnly).sort()).toEqual(['.git'])
    for (const path of globalPaths) {
      expect(existsSync(path), `global instruction should be restored: ${path}`).toBe(true)
      expect(text(path)).toContain(marker)
    }
    const restored = await ui.api('/api/clients')
    for (const id of clientIds.filter((id) => layout[id].instructionPath)) {
      expect(
        restored.json.agents.find((agent: Json) => agent.id === id),
        `client ${id} should report global instructions restored`,
      ).toMatchObject({ mcpInstalled: true, globalInstructionsInstalled: true })
    }
  },
  60_000,
)

test(
  'Matrix 3: hooks master switch and per-agent toggles control inject/capture without breaking projection/search',
  async () => {
    const f = fixture()
    const repo = join(f.root, 'hooks-repo')
    f.repo(repo)
    const project = f.json(['link', repo, '--mode', 'full'])
    const anchor = f.json([
      'add',
      '--project',
      project.id,
      '--title',
      'Hook matrix anchor',
      '--content',
      'Hook matrix anchor body.',
      '--category',
      'overview',
    ])
    expect(f.json(['config', 'get', 'hooks.enabled'])).toBe(true)

    const inbox = join(f.state, 'inbox')
    const inboxCount = () =>
      existsSync(inbox)
        ? readdirSync(inbox).filter((name) => name.endsWith('.json')).length
        : 0
    const allEnvelopes = (): Json[] =>
      existsSync(inbox)
        ? readdirSync(inbox)
            .filter((name) => name.endsWith('.json'))
            .map((name) => JSON.parse(text(join(inbox, name))))
        : []
    function inject(source: 'claude-code' | 'gemini-cli' | 'codex-cli') {
      const result = f.run(['inject', '--cwd', repo, '--source', source], { cwd: repo })
      if (source === 'gemini-cli' || source === 'codex-cli') {
        const output = JSON.parse(result.stdout)
        const context = output?.hookSpecificOutput?.additionalContext
        return {
          enabled: typeof context === 'string' && context.includes('Hook matrix anchor'),
          output: result.stdout,
        }
      }
      return {
        enabled: result.stdout.includes('Hook matrix anchor'),
        output: result.stdout,
      }
    }
    function capture(
      source: 'claude-code' | 'gemini-cli' | 'codex-cli',
      sessionId: string,
      expectWritten: boolean,
    ) {
      const event = source === 'gemini-cli' ? 'AfterAgent' : 'Stop'
      const transcript = join(f.root, 'transcripts', `${sessionId}.jsonl`)
      write(transcript, '{"type":"user","message":{"role":"user","content":"hook matrix"}}\n')
      const before = inboxCount()
      const result = spawnSync(
        process.execPath,
        [hookEntry, '--source', source, '--event', event],
        {
          cwd: repo,
          env: f.env,
          input: JSON.stringify({
            hook_event_name: event,
            session_id: sessionId,
            cwd: repo,
            transcript_path: transcript,
          }),
          encoding: 'utf8',
          timeout: 15_000,
        },
      )
      expect(result.status, result.stderr).toBe(0)
      if (expectWritten) {
        expect(inboxCount()).toBe(before + 1)
        const envelope = allEnvelopes().find(
          (item) => item.external_session_id === sessionId,
        )
        expect(envelope).toMatchObject({
          version: 1,
          source,
          event: 'stop',
          external_session_id: sessionId,
          cwd: repo,
          captured_project_id: project.id,
          transcript_path: transcript,
        })
      } else {
        expect(inboxCount()).toBe(before)
        expect(
          allEnvelopes().some((item) => item.external_session_id === sessionId),
        ).toBe(false)
      }
    }

    // Master ON + all 3 agents ON.
    for (const source of ['claude-code', 'gemini-cli', 'codex-cli'] as const) {
      expect(inject(source).enabled, `${source} should inject`).toBe(true)
      capture(source, `all-on-${source}`, true)
    }

    // Master ON + claude-code per-agent OFF.
    f.run(['config', 'set', 'hooks.agents.claude-code', 'false'])
    expect(inject('claude-code').enabled).toBe(false)
    expect(inject('claude-code').output.trim()).toBe('')
    capture('claude-code', 'claude-disabled-inject-capture', false)
    for (const source of ['gemini-cli', 'codex-cli'] as const) {
      expect(inject(source).enabled, `${source} should still inject`).toBe(true)
      capture(source, `others-on-${source}`, true)
    }

    // Master OFF: all 3 skip inject and capture; projections and search still work.
    f.run(['config', 'set', 'hooks.enabled', 'false'])
    for (const source of ['claude-code', 'gemini-cli', 'codex-cli'] as const) {
      const result = inject(source)
      expect(result.enabled, `${source} should not inject`).toBe(false)
      if (source === 'gemini-cli' || source === 'codex-cli') expect(JSON.parse(result.output)).toEqual({})
      else expect(result.output.trim()).toBe('')
      capture(source, `master-off-${source}`, false)
    }
    f.json([
      'add',
      '--project',
      project.id,
      '--title',
      'Projection while hooks off',
      '--content',
      'Projection body while hooks disabled.',
      '--category',
      'overview',
    ])
    const index = text(join(repo, '.memory', 'index.md'))
    expect(index).toContain('Hook matrix anchor')
    expect(index).toContain('Projection while hooks off')
    expect(existsSync(join(repo, '.memory', 'project', 'overview.md'))).toBe(false)
    const searched = f.json<{ id: string; title: string }[]>(
      ['search', 'Hook matrix anchor'],
      { cwd: repo },
    )
    expect(searched.some((memory) => memory.id === anchor.id)).toBe(true)

    // Master back ON: gemini/codex resume, claude stays disabled.
    f.run(['config', 'set', 'hooks.enabled', 'true'])
    for (const source of ['gemini-cli', 'codex-cli'] as const) {
      expect(inject(source).enabled, `${source} should resume immediately`).toBe(true)
      capture(source, `master-on-${source}`, true)
    }
    expect(inject('claude-code').enabled).toBe(false)
    capture('claude-code', 'claude-still-disabled', false)

    // Re-enable claude-code per-agent switch.
    f.run(['config', 'set', 'hooks.agents.claude-code', 'true'])
    expect(inject('claude-code').enabled).toBe(true)
    capture('claude-code', 'claude-reenabled', true)
  },
  45_000,
)

test.each([true, false])(
  'Matrix 4: backup and rollback for single-agent install and mode switch with ui.auth=%s',
  async (authEnabled) => {
    const f = fixture()
    const repoPath = join(f.root, 'rollback-repo')
    f.repo(repoPath)
    f.json(['link', repoPath, '--mode', 'full'])
    if (!authEnabled) f.run(['config', 'set', 'ui.auth', 'false'])
    const ui = await startUi(f, { useAuth: authEnabled })
    if (!authEnabled) {
      const session = await ui.api('/api/session')
      expect(session.status).toBe(200)
      expect(session.json.authDisabled).toBe(true)
      expect((await ui.raw('/api/clients', { host: 'evil.test' })).status).toBe(403)
      const badOrigin = await ui.raw('/api/clients/rollback', {
        method: 'POST',
        headers: { Origin: 'https://evil.test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ backupId: '00000000-0000-7000-8000-000000000001' }),
      })
      expect(badOrigin.status).toBe(403)
    } else {
      expect((await ui.raw('/api/clients')).status).toBe(401)
      expect(
        (
          await ui.raw('/api/clients/rollback', {
            method: 'POST',
            headers: { Origin: ui.origin, 'Content-Type': 'application/json' },
            body: JSON.stringify({ backupId: '00000000-0000-7000-8000-000000000001' }),
          })
        ).status,
      ).toBe(401)
      expect(
        (
          await ui.api(
            '/api/clients/rollback',
            { backupId: '00000000-0000-7000-8000-000000000001' },
            { 'X-GhostMem-CSRF': '' },
          )
        ).status,
      ).toBe(403)
    }

    // ---- Single-agent rollback: pre-existing files restored byte-for-byte, new files deleted ----
    const layout = clientLayouts(f.env, f.home)
    const claude = layout['claude-code']
    const claudeMcp = claude.mcpPath
    const claudeHooks = claude.hooksPath!
    const claudeInstruction = claude.instructionPath!
    const originalMcp = Buffer.from(
      '{\n  "custom": true,\n  "mcpServers": {\n    "existing": {\n      "command": "echo",\n      "args": [\n        "hi"\n      ]\n    }\n  }\n}\n',
    )
    const originalInstruction = Buffer.from('# My Claude notes\r\nKeep verbatim.\r\n')
    write(claudeMcp, originalMcp)
    write(claudeInstruction, originalInstruction)
    rmSync(claudeHooks, { force: true })
    const installed = await ui.api('/api/clients/claude-code/install', {})
    expect(installed.status, installed.body).toBe(200)
    expect(installed.json.backupId).toEqual(expect.any(String))
    expect(new Set(installed.json.modifiedFiles)).toEqual(
      new Set([claudeHooks, claudeMcp, claudeInstruction]),
    )
    expect(existsSync(claudeHooks)).toBe(true)
    const rolled = await ui.api('/api/clients/rollback', {
      backupId: installed.json.backupId,
    })
    expect(rolled.status, rolled.body).toBe(200)
    expect(rolled.json).toMatchObject({ committed: true })
    expect(new Set(rolled.json.restoredFiles)).toEqual(
      new Set(installed.json.modifiedFiles),
    )
    expect(readFileSync(claudeMcp).equals(originalMcp)).toBe(true)
    expect(readFileSync(claudeInstruction).equals(originalInstruction)).toBe(true)
    expect(existsSync(claudeHooks)).toBe(false)

    const opencode = layout.opencode
    rmSync(opencode.mcpPath, { force: true })
    rmSync(opencode.instructionPath!, { force: true })
    const installedOpencode = await ui.api('/api/clients/opencode/install', {})
    expect(installedOpencode.status, installedOpencode.body).toBe(200)
    expect(new Set(installedOpencode.json.modifiedFiles)).toEqual(
      new Set([opencode.mcpPath, opencode.hooksPath!, opencode.instructionPath!]),
    )
    expect(existsSync(opencode.mcpPath)).toBe(true)
    expect(existsSync(opencode.instructionPath!)).toBe(true)
    const rolledOpencode = await ui.api('/api/clients/rollback', {
      backupId: installedOpencode.json.backupId,
    })
    expect(rolledOpencode.status, rolledOpencode.body).toBe(200)
    expect(existsSync(opencode.mcpPath)).toBe(false)
    expect(existsSync(opencode.instructionPath!)).toBe(false)

    // ---- Mode-switch rollback: global -> project -> rollback ----
    expect((await ui.api('/api/clients/claude-code/install', {})).status).toBe(200)
    expect((await ui.api('/api/clients/opencode/install', {})).status).toBe(200)
    const globalClaudePath = claudeInstruction
    const globalOpencodePath = opencode.instructionPath!
    expect(text(globalClaudePath)).toContain(marker)
    expect(text(globalOpencodePath)).toContain(marker)
    const globalClaudeBytes = readFileSync(globalClaudePath)
    const globalOpencodeBytes = readFileSync(globalOpencodePath)
    const configBefore = readFileSync(f.configPath)
    const excludePath = join(repoPath, '.git', 'info', 'exclude')
    const excludeBefore = readFileSync(excludePath)

    const state = await ui.api('/api/clients')
    expect(state.json.instructionMode).toBe('global')
    const switched = await ui.api('/api/clients/mode', {
      mode: 'project',
      expectedConfigHash: state.json.configHash,
    })
    expect(switched.status, switched.body).toBe(200)
    expect(switched.json).toMatchObject({
      committed: true,
      instructionMode: 'project',
      backupId: expect.any(String),
    })
    expect(parse(text(f.configPath)).integration.instruction_mode).toBe('project')
    const repoAgents = join(repoPath, 'AGENTS.md')
    expect(existsSync(repoAgents)).toBe(true)
    expect(text(repoAgents)).toContain(marker)
    expect(text(excludePath)).toContain(excludeMarker)
    expect(readFileSync(globalClaudePath).equals(originalInstruction)).toBe(true)
    expect(existsSync(globalOpencodePath)).toBe(false)

    const rollbackMode = await ui.api('/api/clients/rollback', {
      backupId: switched.json.backupId,
    })
    expect(rollbackMode.status, rollbackMode.body).toBe(200)
    expect(rollbackMode.json).toMatchObject({
      committed: true,
      instructionMode: 'global',
      configHash: state.json.configHash,
    })
    expect(readFileSync(f.configPath).equals(configBefore)).toBe(true)
    expect(parse(text(f.configPath)).integration.instruction_mode).toBe('global')
    expect(readFileSync(globalClaudePath).equals(globalClaudeBytes)).toBe(true)
    expect(readFileSync(globalOpencodePath).equals(globalOpencodeBytes)).toBe(true)
    expect(existsSync(repoAgents)).toBe(false)
    expect(readFileSync(excludePath).equals(excludeBefore)).toBe(true)
    expect(f.git(['status', '--porcelain'], repoPath)).toBe('')
  },
  60_000,
)
