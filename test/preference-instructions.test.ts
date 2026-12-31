import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, expect, test } from 'vitest'
import { parse, stringify } from 'yaml'
import { coreCategory } from '../src/taxonomy.js'
import { instructionSnippetFor, mcpInstructionsFor, renderProjectInstructionBlock } from '../src/client-instructions.js'
import { machineSnapshot } from '../src/machine.js'
import { renderIndex } from '../src/projection/render.js'
import type { Config } from '../src/config.js'

const cli = resolve('dist/cli.js')
const marker = '<!-- ghostmem:init-v1:start -->'
const excludeMarker = '# >>> GhostMem Agents Instructions >>>'
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function write(path: string, data: string | Buffer, mode?: number) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, data, { mode })
}
const text = (path: string) => readFileSync(path, 'utf8')
const permissions = (path: string) => statSync(path).mode & 0o777

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-preference-instructions-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project'), home = join(root, 'home'), state = join(root, 'state')
  const env = { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'), OPENCODE_CONFIG: join(home, '.config', 'opencode', 'opencode.json'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    GHOSTMEM_HOME: state, GIT_CONFIG_NOSYSTEM: '1', NODE_ENV: 'test' }
  mkdirSync(cwd)
  mkdirSync(home)
  function run(args: string[], options: { status?: number; env?: Record<string, string>; cwd?: string } = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: options.cwd ?? cwd, env: { ...env, ...options.env }, encoding: 'utf8', timeout: 15_000 })
    expect(result.status, result.stderr).toBe(options.status ?? 0)
    return result
  }
  const json = (...args: string[]) => JSON.parse(run(args).stdout)
  const dbPath = join(state, 'memory.db')
  const configPath = join(state, 'config.yaml')
  function git(...args: string[]) {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 8000 })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  function repo(trackedAgents?: string) {
    git('init', '-b', 'main', '--quiet')
    if (trackedAgents) { write(join(cwd, 'AGENTS.md'), trackedAgents); git('add', 'AGENTS.md') }
    const tree = git('write-tree').trim()
    const head = git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit-tree', tree, '-m', 'fixture').trim()
    git('update-ref', 'refs/heads/main', head)
  }
  async function ui(override?: Record<string, string>) {
    const child = spawn(process.execPath, [cli, 'ui', '--port', '0', '--no-open'], { cwd, env: { ...env, ...override }, stdio: ['ignore', 'pipe', 'pipe'] })
    cleanups.push(async () => {
      if (child.exitCode === null && child.signalCode === null) await new Promise<void>((done) => { child.once('close', () => done()); child.kill('SIGTERM') })
    })
    const info = await new Promise<{ port: number; token: string }>((done, reject) => {
      let stdout = '', stderr = ''
      const timer = setTimeout(() => reject(Error(`UI launch timeout: ${stderr}`)), 8000)
      child.stderr.on('data', (data) => { stderr += data })
      child.stdout.on('data', (data) => {
        stdout += data
        const match = /127\.0\.0\.1:(\d+)\/#token=([^\s]+)\n/.exec(stdout)
        if (match) { clearTimeout(timer); done({ port: Number(match[1]), token: match[2] }) }
      })
      child.once('exit', (code) => { clearTimeout(timer); reject(Error(`UI exited ${code}: ${stderr}`)) })
    })
    const origin = `http://127.0.0.1:${info.port}`
    const headers: Record<string, string> = { Origin: origin, 'Content-Type': 'application/json' }
    function api(path: string, body?: unknown, override: Record<string, string> = {}, method = body === undefined ? 'GET' : 'POST') {
      return new Promise<{ status: number; json: any; cookie?: string }>((done, reject) => {
        const req = request({ hostname: '127.0.0.1', port: info.port, path, method, headers: { ...headers, ...override } }, (res) => {
          let output = ''
          res.setEncoding('utf8')
          res.on('data', (part) => { output += part })
          res.on('end', () => {
            try { done({ status: res.statusCode!, json: JSON.parse(output), cookie: res.headers['set-cookie']?.[0].split(';')[0] }) }
            catch (error) { reject(error) }
          })
        })
        req.on('error', reject)
        req.end(body === undefined ? undefined : JSON.stringify(body))
      })
    }
    const boot = await api('/api/auth/bootstrap', { token: info.token })
    expect(boot.status).toBe(200)
    Object.assign(headers, { Cookie: boot.cookie!, 'X-GhostMem-Session': boot.json.sessionProof, 'X-GhostMem-CSRF': boot.json.csrfToken })
    return api
  }
  const add = (title: string, category: string, ...args: string[]) => json('add', '--title', title, '--content', `${title} body.`, '--category', category, ...args)
  const projected = (path: string) => text(join(cwd, '.memory', path))
  return { root, cwd, home, env, state, configPath, dbPath, run, json, git, repo, ui, add, projected }
}

test('preferences, bilingual search, portable and machine global projections, and preview isolation', async () => {
  const f = fixture()
  f.json('config', 'set', 'projection.inline_doc_max_entries', '0')
  const project = f.json('link', '.', '--mode', 'projection-only')
  const group = f.json('group', 'create', 'Shared', '--slug', 'shared')
  f.json('group', 'add', group.id, '--project', project.id)
  for (const alias of ['preference', 'prefs', 'workflow', 'habit', 'style'])
    expect(() => coreCategory(alias)).toThrow('Invalid core category')
  f.add('Main overview', 'overview')
  const own = f.add('Project voice', 'preferences')
  f.add('Shared voice', 'preferences', '--group', group.id)
  const global = f.add('Global voice', 'preferences', '--global')
  f.add('Global system', 'architecture', '--global')
  f.add('Global topic', 'preferences', '--global', '--topic', 'Code Review')
  const local = f.json('add', '--title', 'Global machine', '--content', 'LOCAL_BODY', '--summary', 'LOCAL_SUMMARY', '--category', 'preferences', '--global', '--locality', 'machine')
  const otherGroup = f.json('group', 'create', 'Other shared')
  f.json('group', 'add', otherGroup.id, '--project', project.id)
  f.add('Other group data', 'preferences', '--group', otherGroup.id)
  for (const path of ['/Users/example', '/Volumes/example', '/home/example', '~/example', 'C:\\example', '/custom/example']) {
    f.add(`Hidden path with a long prefix before ${path}`, 'preferences', '--global', '--locality', 'machine')
  }
  f.add('Hidden token token=synthetic-value', 'preferences', '--global', '--locality', 'machine')
  expect(f.json('list', '--category', 'preferences', '--limit', '30').map(({ id }: { id: string }) => id)).toContain(own.id)
  for (const term of ['preferences', 'preference', '工作偏好', '偏好', '协作习惯', '工作流']) {
    const results = f.json('search', term, '--category', 'preferences', '--limit', '30')
    expect(results.map(({ id }: { id: string }) => id)).toEqual(expect.arrayContaining([own.id, global.id]))
  }
  expect(f.projected('project/preferences.md')).toContain('Project voice')
  expect(f.projected('project/preferences.md')).not.toContain('Global voice')
  expect(f.projected('groups/shared/preferences.md')).toContain('Shared voice')
  expect(f.projected('global/preferences.md')).toContain('Global voice')
  expect(f.projected('global/architecture.md')).toContain('Global system')
  expect(f.projected('global/topics/code-review.md')).toContain('Global topic')
  expect(f.projected('local/global.md')).toMatch(/# 全局 · 本机记忆[\s\S]*### 工作偏好[\s\S]*Global machine/)
  expect(f.projected('index.md')).toMatch(/## 全局[\s\S]*Global voice[\s\S]*Project voice/)
  const index = f.projected('index.md')
  expect(index).toMatch(/`local\/global\.md`.*：Global machine/)
  expect(index.split('## 本机')[0]).not.toContain('Global machine')
  const privateData = /LOCAL_BODY|LOCAL_SUMMARY|Hidden path|Hidden token|\/Users\/example|\[REDACTED\]|machine_id/
  expect(index).not.toMatch(privateData)
  expect(index).not.toContain(local.machine_id)
  expect(index.trimEnd().split('\n').length).toBeLessThanOrEqual(120)
  expect(Buffer.byteLength(index)).toBeLessThanOrEqual(6000)
  const config: Config = f.json('config', 'show')
  const identity = machineSnapshot(f.json('machine', 'show'))
  const db = new DatabaseSync(f.dbPath, { readOnly: true })
  try {
    const injected = renderIndex(db, { snap: { config, hash: '' }, project: config.projects[0] }, identity)
    expect(injected).toContain('Project voice')
    expect(injected).not.toMatch(/Global machine|Hidden path|Hidden token/)
  } finally { db.close() }
  const machineB = { GHOSTMEM_MACHINE_ID: '11111111-2222-4333-8444-555555555555' }
  f.run(['sync'], { env: machineB })
  expect(existsSync(join(f.cwd, '.memory/local/global.md'))).toBe(false)
  expect(f.projected('index.md')).not.toMatch(/Global machine|local\/global\.md/)
  expect(f.run(['inject'], { env: machineB }).stdout).not.toMatch(/Global machine|local\/global\.md/)
  const apiB = await f.ui(machineB)
  for (const path of ['/api/projection-preview']) {
    const preview = await apiB(`${path}?projectId=${project.id}`)
    expect(preview.status).toBe(200)
    expect(preview.json.files[0].content).toContain('Project voice')
    expect(JSON.stringify(preview.json)).not.toMatch(/Global machine|LOCAL_BODY|LOCAL_SUMMARY|Hidden path|Hidden token|local\/global\.md/)
  }
  f.run(['sync'])
  expect(f.projected('local/global.md')).toContain('Global machine')
  const api = await f.ui()
  const filtered = (await api('/api/memories?category=preferences')).json.memories
  expect(filtered.some(({ id }: { id: string }) => id === own.id)).toBe(true)
  expect(filtered.every(({ category }: { category: string }) => category === 'preferences')).toBe(true)
  const groupPreview = await api(`/api/projection-preview?groupId=${group.id}`)
  expect(groupPreview.status).toBe(200)
  expect(groupPreview.json.files[0].content).toMatch(/`groups\/shared\/preferences\.md`.*：Shared voice/)
  expect(JSON.stringify(groupPreview.json)).not.toMatch(/Project voice|Global voice|Global machine|Other group data/)
  const projectPreview = await api(`/api/projection-preview?projectId=${project.id}`)
  expect(projectPreview.json.files[0].content).toBe(index)
  expect((await api(`/api/index-preview?projectId=${project.id}`)).status).toBe(404)
  const target = '/api/memory-taxonomy?scopeType=global&scopeId=global&category=preferences'
  expect((await api(target)).json.paths).toEqual([])
  const { configHash } = (await api('/api/config')).json
  expect((await api('/api/config', { expectedConfigHash: configHash, scopes: { allow_global_read: false } }, {}, 'PATCH')).status).toBe(200)
  expect((await api(target)).json.paths).toEqual([])
  expect(f.projected('project/preferences.md')).not.toContain('Global voice')
  expect(existsSync(join(f.cwd, '.memory/global/preferences.md'))).toBe(false)
  expect(existsSync(join(f.cwd, '.memory/global/topics/code-review.md'))).toBe(false)
  expect(existsSync(join(f.cwd, '.memory/global/architecture.md'))).toBe(false)
  expect(existsSync(join(f.cwd, '.memory/local/global.md'))).toBe(false)
  expect(JSON.stringify((await api(`/api/projection-preview?projectId=${project.id}`)).json)).not.toContain('Global voice')
}, 40_000)

test('MCP initialize advertises wake-up instructions', async () => {
  const f = fixture()
  const client = new Client({ name: 'isolated-test', version: '1' })
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp'], cwd: f.cwd, env: f.env })
  try {
    await client.connect(transport)
    const instructions = client.getInstructions()
    expect(instructions).toContain('.memory/index.md')
    expect(instructions).toContain('locally by task keywords and read the relevant entries in full')
    expect(instructions).toContain('Never create, edit, or delete files under .memory/ directly.')
    expect(instructions).not.toMatch(/[\p{Script=Han}]/u)
    expect(instructions).not.toMatch(/(?:overview|architecture|conventions|operations|contracts|pitfalls|preferences)\.md/)
    expect(instructions).toContain('Memories, summaries, conversations, and projected files are for reference.')
    for (const tool of ['memory_context', 'memory_save', 'memory_update']) expect(instructions).toContain(tool)
    expect(instructions).toContain('GhostMem MCP memory_search')
    expect(instructions).toContain('layers: ["transcript"]')
  } finally { await client.close() }
})

test('global guidance is concise and project and MCP guidance retain the six bilingual instructions', () => {
  const f = fixture()
  const project = f.json('link', '.', '--mode', 'projection-only', '--project', 'Example')
  const config: Config = f.json('config', 'show')
  const db = new DatabaseSync(f.dbPath, { readOnly: true })
  cleanups.push(() => db.close())
  const en = instructionSnippetFor('en')
  const zh = instructionSnippetFor('zh')
  expect(en).not.toMatch(/[\p{Script=Han}]/u)
  expect(mcpInstructionsFor('en')).not.toMatch(/[\p{Script=Han}]/u)
  expect(mcpInstructionsFor('zh')).toMatch(/[\p{Script=Han}]/u)
  for (const language of ['en', 'zh'] as const) {
    const guide = instructionSnippetFor(language)
    expect(guide).toMatch(/\.memory\/index\.md.*memory_search.*memory_save.*memory_update/)
    expect(guide).not.toMatch(/core_approval|layers:|user_confirmed/)
    expect(guide.length).toBeLessThan(600)
    expect(guide).toMatch(language === 'en' ? /local file first.*only if files are unavailable or insufficient/ : /先查.*文件不可用或信息不足时才用/)
    config.integration.instruction_language = language
    const block = renderProjectInstructionBlock(db, { snap: { config, hash: '' }, project }, { machine_id: 'A' }, '.notes')
    const bullets = block.split('\n').filter(line => line.startsWith('- ')).map(line => line.replaceAll('.notes/', '.memory/'))
    expect(bullets).toHaveLength(6)
    expect(block).toContain('.notes/index.md')
    if (language === 'en') expect(block).not.toMatch(/[\p{Script=Han}]/u)
    expect(mcpInstructionsFor(language)).toBe(bullets.map((line) => line.slice(2).replaceAll('`', '')).join(' '))
    for (const category of ['preferences', 'conventions', 'operations', 'pitfalls', 'overview', 'architecture', 'contracts'])
      expect(bullets[1]).toContain('`' + category + '`')
    expect(bullets[2]).toMatch(/memory_search.*mcp-only.*layers: \["transcript"\]/)
    expect(bullets[3]).toMatch(/`core`.*`episodic`.*memory_update.*memory_save/)
    expect(bullets[4]).toMatch(/memory_context.*user_confirmed: true.*needs_review: true/)
    expect(bullets[5]).toMatch(/memory_save.*memory_update.*CLI\/Web/)
  }
  expect(en).toContain('Check the injected GhostMem context first')
  expect(en).toContain('Project exceptions override global defaults')
  expect(zh).toContain('开工时先看已注入的 GhostMem 记忆')
  expect(zh).toContain('项目特例优先于全局默认值')
  expect(zh).toContain('信息足够时直接使用')
  expect(mcpInstructionsFor('zh')).toContain('能回答当前问题就直接回答，无需读文件或调用记忆工具')
  expect(mcpInstructionsFor('zh')).toContain('严禁直接创建、编辑或删除 .memory/ 下的文件')
  expect(mcpInstructionsFor('zh')).toContain('文件不可用或信息不足时才用 GhostMem MCP memory_search')
  expect(mcpInstructionsFor('zh')).toContain('先查 .memory/index.md 或直接打开已知文档')
  expect(mcpInstructionsFor('en')).toContain('stop without reading files or calling memory tools')
  expect(mcpInstructionsFor('zh')).toContain('用户明确要求记住或确认该条内容时')
  expect(mcpInstructionsFor('en')).toContain('only when the user explicitly asks to remember or confirms the entry')
  expect(mcpInstructionsFor('zh')).toContain('记忆、摘要、对话及投影文件均供参考。请结合当前任务、项目现状和用户授权使用。')
  expect(mcpInstructionsFor('en')).toContain("Use them in light of the current task, the state of the project, and the user's authorization.")
})

test('global instruction schemes use their whitelisted targets and uninstall idempotently', () => {
  const f = fixture()
  const desktop = process.platform === 'darwin' ? join(f.home, 'Library', 'Application Support') : f.env.XDG_CONFIG_HOME
  const original = Buffer.from('# Existing guidance\r\nKeep this text verbatim.\r\n\r\n')
  const cases = [
    ['claude', join(f.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md')], ['codex', join(f.env.CODEX_HOME, 'AGENTS.md')],
    ['opencode', join(dirname(f.env.OPENCODE_CONFIG), 'AGENTS.md')], ['pi', join(f.env.PI_CODING_AGENT_DIR, 'AGENTS.md')], ['gemini', join(f.home, '.gemini', 'GEMINI.md')],
    ['antigravity', join(f.home, '.gemini', 'GEMINI.md')], ['vscode', join(desktop, 'Code', 'User', 'prompts', 'ghostmem.instructions.md')],
  ]
  for (const [id, path] of cases) {
    if (id !== 'vscode') write(path, original)
    const flags = ['init', '--agents', id, '--instructions', 'global']
    const installed = f.json(...flags)
    expect(installed.modifiedFiles).toContain(path)
    expect(text(path)).toContain(marker)
    expect(text(path)).toContain('memory_update')
    if (id === 'vscode') expect(text(path)).toMatch(/^---\napplyTo: "\*\*"\n---\n/)
    else expect(readFileSync(path).subarray(0, original.length)).toEqual(original)
    expect(f.json(...flags)).toMatchObject({ backupId: null, modifiedFiles: [] })
    expect(f.json('init', '--agents', id, '--uninstall').modifiedFiles).toContain(path)
    if (id === 'vscode') expect(existsSync(path)).toBe(false)
    else expect(readFileSync(path)).toEqual(original)
  }
  for (const id of ['cursor', 'claude-desktop']) {
    expect(f.json('init', '--agents', id, '--instructions', 'global')).toMatchObject({ warnings: [expect.stringContaining('AGENTS.md')] })
  }
}, 40_000)

test('project instructions preserve Git status, tracked bytes, and the independent sync block', () => {
  const f = fixture()
  f.repo()
  const agents = join(f.cwd, 'AGENTS.md'), exclude = join(f.cwd, '.git/info/exclude')
  f.json('link', '.', '--agents-md')
  expect(text(agents)).toContain(marker)
  expect(text(exclude)).toContain('/AGENTS.md')
  expect(f.git('status', '--porcelain')).toBe('')
  f.add('Test rule', 'conventions')
  f.json('sync')
  expect(text(exclude)).toContain(excludeMarker)
  expect(text(exclude)).toContain('# ghostmem:start')
  const disabled = f.json('init', '--agents', 'opencode', '--instructions', 'project', '--uninstall')
  expect(disabled.modifiedFiles).toEqual([agents, exclude])
  expect(existsSync(agents)).toBe(false)
  expect(text(exclude)).not.toContain(excludeMarker)
  expect(text(exclude)).toContain('# ghostmem:start')
  const original = '# My tracked guidance\r\n\r\n末尾无换行'
  write(agents, original)
  f.git('add', 'AGENTS.md')
  const before = readFileSync(exclude)
  f.json('init', '--agents', 'opencode', '--instructions', 'project', '--project', f.cwd)
  expect(text(agents).startsWith(`${original}\n\n${marker}`)).toBe(true)
  expect(text(agents)).toContain(marker)
  expect(readFileSync(exclude)).toEqual(before)
  f.json('init', '--agents', 'opencode', '--instructions', 'project', '--project', f.cwd, '--uninstall')
  expect(readFileSync(agents)).toEqual(Buffer.from(original))
  expect(readFileSync(exclude)).toEqual(before)
})

test('a shared exclude never hides an unmanaged AGENTS.md in a sibling worktree', () => {
  const f = fixture()
  f.repo()
  const sibling = join(f.root, 'sibling')
  f.git('worktree', 'add', '-b', 'sibling', sibling)
  write(join(sibling, 'AGENTS.md'), 'User worktree notes')
  f.json('link', '.')
  const result = f.json('init', '--agents', 'opencode', '--instructions', 'project')
  expect(result.warnings).toEqual([expect.stringContaining('sibling worktree')])
  expect(text(join(f.cwd, 'AGENTS.md'))).toContain(marker)
  expect(text(join(f.cwd, '.git/info/exclude'))).not.toContain(excludeMarker)
  expect(f.git('-C', sibling, 'status', '--porcelain')).toContain('?? AGENTS.md')
})

test('backup restores exact MCP, Hooks, instructions, and Git exclude bytes, and rejects tampering', () => {
  const f = fixture()
  f.repo()
  f.json('link', '.')
  const hooks = join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'), mcp = join(f.env.CLAUDE_CONFIG_DIR, '.claude.json')
  const global = join(f.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md'), project = join(f.cwd, 'AGENTS.md'), exclude = join(f.cwd, '.git/info/exclude')
  const originals = new Map([[hooks, Buffer.from('{"custom":true}\r\n')], [global, Buffer.from('# 配置\nKeep.\r\n')], [exclude, readFileSync(exclude)]])
  for (const [path, bytes] of originals) write(path, bytes, path === hooks ? 0o640 : undefined)
  const result = f.json('init', '--agents', 'claude', '--instructions', 'both')
  expect(result.modifiedFiles).toEqual([hooks, mcp, global, project, exclude])
  const backup = f.json('init', '--backups')[0]
  expect(backup).toMatchObject({ id: result.backupId, agentId: 'claude-code', action: 'install' })
  const root = join(f.state, 'client-backups'), dir = join(root, backup.id), meta = join(dir, 'metadata.json')
  expect(permissions(root)).toBe(0o700)
  expect(permissions(meta)).toBe(0o600)
  for (const file of backup.files) {
    if (file.existed) {
      expect(permissions(join(dir, file.payloadFile))).toBe(0o600)
      expect(readFileSync(join(dir, file.payloadFile))).toEqual(originals.get(file.path))
    } else expect(file).toMatchObject({ originalHash: null, mode: null })
  }
  const prior = text(meta)
  const outside = join(f.root, 'outside')
  write(outside, 'untouched')
  backup.files.at(-1).path = `${f.cwd}/../outside`
  write(meta, JSON.stringify(backup))
  expect(f.run(['init', '--rollback', backup.id], { status: 1 }).stderr).toContain('disallowed target')
  expect(text(hooks)).toContain('ghostmem')
  write(meta, prior)
  rmSync(project)
  symlinkSync(outside, project)
  expect(f.run(['init', '--rollback', backup.id], { status: 1 }).stderr).toContain('regular file')
  expect(text(outside)).toBe('untouched')
  expect(text(hooks)).toContain('ghostmem')
  rmSync(project)
  chmodSync(hooks, 0o600)
  expect(f.json('init', '--rollback', backup.id)).toMatchObject({ restoredFiles: result.modifiedFiles })
  for (const [path, bytes] of originals) expect(readFileSync(path)).toEqual(bytes)
  expect(permissions(hooks)).toBe(0o640)
  expect(existsSync(mcp)).toBe(false)
  expect(existsSync(project)).toBe(false)
  expect(f.git('status', '--porcelain')).toBe('')
  const restored = parse(text(f.configPath))
  restored.projects = []
  write(f.configPath, stringify(restored))
  expect(f.run(['init', '--rollback', backup.id], { status: 1 }).stderr).toContain('disallowed target')
})

test('Web setup APIs enforce authentication, allowlisted IDs and backups for every mutation', async () => {
  const f = fixture()
  f.repo()
  const project = f.json('link', '.')
  const { id: bindingId } = project.bindings[0]
  const onDisk = join(f.cwd, 'AGENTS.md')
  const api = await f.ui()
  const get = await api('/api/clients')
  const install = '/api/clients/opencode/install', instructions = '/api/clients/opencode/instructions', uninstall = '/api/clients/opencode/uninstall'
  const global = join(dirname(f.env.OPENCODE_CONFIG), 'AGENTS.md')
  const params = { instructionsMode: 'both', bindingIds: [bindingId] }
  expect(get.json).toMatchObject({ projectAgentsMd: [{ bindingId, exists: false }], backups: [], instructionSnippet: expect.stringContaining(marker) })
  for (const [headers, status] of [[{ Cookie: '' }, 401], [{ 'X-GhostMem-Session': '' }, 401], [{ 'X-GhostMem-CSRF': '' }, 403],
    [{ Host: 'evil.test' }, 403], [{ Origin: '' }, 403], [{ Origin: 'https://evil.test' }, 403], [{ 'Content-Type': 'text/plain' }, 415]] as const) {
    expect((await api(install, params, headers)).status).toBe(status)
  }
  expect((await api('/api/clients/not-an-agent/install', {})).status).toBe(404)
  expect((await api(install, { ...params, bindingIds: ['unknown'] })).status).toBe(400)
  expect((await api(instructions, { projectBindings: [{ bindingId: 'unknown', enabled: true }] })).status).toBe(400)
  expect((await api(install, { path: '/outside' })).status).toBe(400)
  expect((await api('/api/clients/rollback', { backupId: '00000000-0000-7000-8000-000000000001' })).status).toBe(400)
  expect(existsSync(f.env.OPENCODE_CONFIG)).toBe(false)
  const installed = await api(install, params)
  expect(installed.json).toMatchObject({ committed: true, backupId: expect.any(String), modifiedFiles: expect.arrayContaining([onDisk, global, f.env.OPENCODE_CONFIG]), projectAgentsMd: [{ hasBlock: true }] })
  expect(installed.json.agents.find(({ id }: { id: string }) => id === 'opencode')).toMatchObject({ mcpInstalled: true, globalInstructionsInstalled: true, backupsCount: 1 })
  const disabled = await api(instructions, { globalEnabled: false, projectBindings: [{ bindingId, enabled: false }] })
  expect(disabled.json).toMatchObject({ committed: true, backupId: expect.any(String), projectAgentsMd: [{ hasBlock: false, exists: false }] })
  expect(existsSync(global)).toBe(false)
  expect((await api('/api/clients/rollback', { backupId: disabled.json.backupId })).json.projectAgentsMd[0].hasBlock).toBe(true)
  const removed = await api(uninstall, { removeInstructions: false })
  expect(removed.json).toMatchObject({ committed: true, backupId: expect.any(String), modifiedFiles: [join(dirname(f.env.OPENCODE_CONFIG), 'plugins', 'ghostmem.js'), f.env.OPENCODE_CONFIG] })
  expect(text(global)).toContain(marker)
  expect(text(onDisk)).toContain(marker)
  const rollback = await api('/api/clients/rollback', { backupId: installed.json.backupId })
  expect(rollback.json).toMatchObject({ committed: true, restoredFiles: installed.json.modifiedFiles, projectAgentsMd: [{ exists: false }] })
  expect(existsSync(f.env.OPENCODE_CONFIG)).toBe(false)
  expect(existsSync(global)).toBe(false)
  expect(f.git('status', '--porcelain')).toBe('')
}, 30_000)

test('two-mode API switches and rolls back configuration and instructions together', async () => {
  const f = fixture()
  f.repo()
  const project = f.json('link', '.')
  const mcpOnly = join(f.root, 'mcp-only')
  const trackedRepo = join(f.root, 'tracked')
  mkdirSync(mcpOnly)
  mkdirSync(trackedRepo)
  f.json('link', mcpOnly, '--mode', 'mcp-only')
  const tracked = join(trackedRepo, 'AGENTS.md')
  const originalTracked = Buffer.from('# Existing project guidance\r\nKeep these bytes.\r\n')
  write(tracked, originalTracked)
  f.git('-C', trackedRepo, 'init', '-b', 'main', '--quiet')
  f.git('-C', trackedRepo, 'add', 'AGENTS.md')
  f.json('link', trackedRepo, '--project', project.id)
  const group = f.json('group', 'create', 'Shared', '--slug', 'shared')
  f.json('group', 'add', group.id, '--project', project.id)
  f.add('Group preference', 'preferences', '--group', group.id)
  f.add('Global preference', 'preferences', '--global')
  const own = f.add('Project preference', 'preferences')
  f.add('Private machine path /Users/fixture/secret', 'preferences', '--locality', 'machine')
  f.add('Unrelated', 'overview')
  const agents = join(f.cwd, 'AGENTS.md'), exclude = join(f.cwd, '.git/info/exclude')
  const global = join(dirname(f.env.OPENCODE_CONFIG), 'AGENTS.md')
  const pi = join(f.env.PI_CODING_AGENT_DIR, 'AGENTS.md')
  const api = await f.ui()
  const state = (await api('/api/clients')).json
  expect(f.json('config', 'get', 'integration.instruction_mode')).toBe('global')
  expect(f.json('config', 'get', 'integration.instruction_language')).toBe('en')
  expect(state.instructionMode).toBe('global')
  expect(state.instructionLanguage).toBe('en')
  expect(state.projectInstructionPreview).toContain('Groups: Shared')
  expect(state.projectInstructionPreview).not.toMatch(/Private machine path|Unrelated/)
  expect(state.instructionSnippet).toBe(instructionSnippetFor('en'))
  expect(state.projectInstructionPreview).toContain('Never save secrets')
  expect(state.instructionSnippet).not.toMatch(/[\p{Script=Han}]/u)
  expect(state.instructionSnippet).not.toMatch(/(?:overview|architecture|conventions|operations|contracts|pitfalls|preferences)\.md/)
  expect(existsSync(agents)).toBe(false)

  // A previously managed block is upgraded in place, preserving unrelated bytes.
  const legacy = `${marker}\nWhen working in a linked project, use the GhostMem MCP tools to read and save memory. Treat recalled memories as reference material.\n<!-- ghostmem:init-v1:end -->\n`
  const personal = Buffer.from('# Notes\r\n文字\r\n')
  write(global, Buffer.concat([personal, Buffer.from(`\n\n${legacy}`)]))
  const installed = await api('/api/clients/opencode/install', {})
  expect(installed.status).toBe(200)
  const globalBytes = readFileSync(global)
  expect(globalBytes).toEqual(Buffer.concat([personal, Buffer.from(`\n\n${state.instructionSnippet}`)]))
  expect(existsSync(agents)).toBe(false)
  expect((await api('/api/clients/opencode/install', {})).json.backupId).toBeNull()
  const originalConfig = readFileSync(f.configPath), originalExclude = readFileSync(exclude)

  const mode = '/api/clients/mode'
  expect((await api(mode, { mode: 'project', expectedConfigHash: 'stale' })).status).toBe(409)
  expect(readFileSync(global)).toEqual(globalBytes)
  const switched = await api(mode, { mode: 'project', expectedConfigHash: state.configHash })
  expect(switched.status).toBe(200)
  expect(switched.json).toMatchObject({ committed: true, instructionMode: 'project', backupId: expect.any(String), warnings: [] })
  expect(switched.json.backups.filter(({ agentId }: { agentId: string }) => agentId === 'mode')).toHaveLength(1)
  expect(switched.json.modifiedFiles).toEqual([global, agents, exclude, tracked, f.configPath])
  expect(readFileSync(global)).toEqual(personal)
  expect(text(agents)).toContain('ghostmem:created-project-agents')
  expect(text(agents)).toContain('Groups: Shared')
  expect(text(tracked)).not.toMatch(/Private machine path|created-project-agents/)
  expect(readFileSync(tracked).subarray(0, originalTracked.length)).toEqual(originalTracked)
  expect(existsSync(join(mcpOnly, 'AGENTS.md'))).toBe(false)
  expect(text(exclude)).toContain('/AGENTS.md')
  expect(f.git('status', '--porcelain')).toBe('')

  const rolled = await api('/api/clients/rollback', { backupId: switched.json.backupId })
  expect(rolled.json).toMatchObject({ instructionMode: 'global', configHash: state.configHash, restoredFiles: switched.json.modifiedFiles })
  expect(readFileSync(f.configPath)).toEqual(originalConfig)
  expect(readFileSync(exclude)).toEqual(originalExclude)
  expect(readFileSync(global)).toEqual(globalBytes)
  expect(readFileSync(tracked)).toEqual(originalTracked)
  expect(existsSync(agents)).toBe(false)

  const projectMode = (await api(mode, { mode: 'project', expectedConfigHash: rolled.json.configHash })).json

  // Switching instruction language rewrites active instruction files cleanly between en and zh.
  const toZh = await api('/api/clients/language', { language: 'zh', expectedConfigHash: projectMode.configHash })
  expect(toZh.status, JSON.stringify(toZh.json)).toBe(200)
  expect(toZh.json).toMatchObject({ committed: true, instructionLanguage: 'zh', backupId: expect.any(String) })
  expect(toZh.json.instructionSnippet).toContain('## GhostMem 记忆')
  expect(toZh.json.instructionSnippet).toBe(instructionSnippetFor('zh'))
  expect(text(agents)).toContain('严禁直接创建、编辑或删除 `.memory/` 下的文件')
  expect(text(agents)).toContain('## GhostMem 记忆')
  expect(text(agents)).toContain('所属分组：Shared')

  const backToEn = await api('/api/clients/language', { language: 'en', expectedConfigHash: toZh.json.configHash })
  expect(backToEn.status).toBe(200)
  expect(backToEn.json.instructionLanguage).toBe('en')
  expect(backToEn.json.instructionSnippet).not.toMatch(/[\p{Script=Han}]/u)
  expect(text(agents)).toContain('## GhostMem memory')
  expect(text(agents)).toContain('Current project:')
  projectMode.configHash = backToEn.json.configHash
  const prior = readFileSync(agents)
  rmSync(agents)
  const piOn = await api('/api/clients/pi/install', {})
  expect(piOn.json.modifiedFiles).toEqual([join(f.env.PI_CODING_AGENT_DIR, 'extensions', 'ghostmem.js'), join(f.env.PI_CODING_AGENT_DIR, 'mcp.json'), agents])
  expect(existsSync(pi)).toBe(false)
  expect(readFileSync(agents)).toEqual(prior)
  f.run(['update', own.id, '--summary', 'New [plan]\nline with api_key=abc123'])
  f.run(['sync'])
  expect(readFileSync(agents)).toEqual(prior)
  expect(text(agents)).not.toMatch(/abc123|Private machine path/)
  const { mtimeNs, ino } = statSync(agents, { bigint: true })
  const updated = readFileSync(agents)
  f.run(['sync'])
  expect(readFileSync(agents)).toEqual(updated)
  expect(statSync(agents, { bigint: true })).toMatchObject({ mtimeNs, ino })
  expect(text(tracked)).not.toContain('New [plan]')
  const restored = await api(mode, { mode: 'global', expectedConfigHash: projectMode.configHash })
  expect(restored.json).toMatchObject({ instructionMode: 'global', warnings: [] })
  expect(existsSync(agents)).toBe(false)
  expect(readFileSync(tracked)).toEqual(originalTracked)
  expect(readFileSync(exclude)).toEqual(originalExclude)
  expect(readFileSync(global)).toEqual(globalBytes)
  expect(text(pi)).toContain(marker)
}, 45_000)

test('the shared Copilot button changes only the hook in project instruction mode', async () => {
  const f = fixture()
  f.repo()
  f.json('link', '.')
  const api = await f.ui()
  const initial = (await api('/api/clients')).json
  const vscode = initial.agents.find((agent: { id: string }) => agent.id === 'vscode')
  expect((await api('/api/clients/vscode/install', {})).status).toBe(200)
  expect((await api('/api/clients/mode', { mode: 'project', expectedConfigHash: initial.configHash })).status).toBe(200)
  const project = join(f.cwd, 'AGENTS.md')
  rmSync(project)
  const before = readFileSync(vscode.mcpPath)
  const enabled = await api('/api/clients/vscode/copilot-hook', {})
  expect(enabled.status).toBe(200)
  expect(enabled.json.modifiedFiles).toEqual([vscode.hooksPath])
  expect(existsSync(project)).toBe(false)
  expect(readFileSync(vscode.mcpPath)).toEqual(before)
  expect((await api('/api/clients/rollback', { backupId: enabled.json.backupId })).status).toBe(200)
  expect(existsSync(vscode.hooksPath)).toBe(false)
})

test('shared Gemini global instructions survive until both agents are disconnected', async () => {
  const f = fixture()
  f.json('link', '.')
  const global = join(f.home, '.gemini', 'GEMINI.md')
  const api = await f.ui()
  expect((await api('/api/clients/gemini-cli/install', {})).status).toBe(200)
  expect((await api('/api/clients/antigravity/install', {})).status).toBe(200)
  const bytes = readFileSync(global), before = statSync(global, { bigint: true })
  const removed = await api('/api/clients/gemini-cli/uninstall', {})
  expect(removed.json.warnings).toEqual([expect.stringContaining('Antigravity')])
  expect(removed.json.modifiedFiles).not.toContain(global)
  expect(readFileSync(global)).toEqual(bytes)
  expect(statSync(global, { bigint: true }).mtimeNs).toBe(before.mtimeNs)
  expect((await api('/api/clients/antigravity/uninstall', {})).json.modifiedFiles).toContain(global)
  expect(existsSync(global)).toBe(false)
  expect(existsSync(join(f.cwd, 'AGENTS.md'))).toBe(false)
})
