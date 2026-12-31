import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, expect, test } from 'vitest'

const cli = resolve('dist/cli.js')
const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-core-approval-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const cwd = join(root, 'project'), home = join(root, 'home'), state = join(root, 'state')
  const env = {
    PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, '.codex'),
    OPENCODE_CONFIG: join(home, '.config', 'opencode', 'opencode.json'),
    PI_CODING_AGENT_DIR: join(home, '.pi', 'agent'),
    GHOSTMEM_HOME: state, GIT_CONFIG_NOSYSTEM: '1', NODE_ENV: 'test',
  }
  mkdirSync(cwd, { recursive: true })
  mkdirSync(home, { recursive: true })
  function run(args: string[], options: { status?: number; env?: Record<string, string>; cwd?: string } = {}) {
    const result = spawnSync(process.execPath, [cli, ...args], {
      cwd: options.cwd ?? cwd, env: { ...env, ...options.env }, encoding: 'utf8', timeout: 20_000,
    })
    expect(result.status, result.stderr).toBe(options.status ?? 0)
    return result
  }
  const json = (...args: string[]) => JSON.parse(run(args).stdout)
  const projected = (path: string) => readFileSync(join(cwd, '.memory', path), 'utf8')
  const add = (title: string, category: string) => json('add', '--title', title, '--content', `${title} body.`, '--category', category)
  return { root, cwd, home, state, env, run, json, projected, add }
}

async function withMcp<T>(f: ReturnType<typeof fixture>, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'core-approval-test', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', '--cwd', f.cwd],
    cwd: f.cwd, env: f.env, stderr: 'pipe',
  })
  await client.connect(transport)
  try { return await fn(client) } finally { await client.close() }
}

function resultText(result: Awaited<ReturnType<Client['callTool']>>) {
  const content = Array.isArray(result.content)
    ? result.content as Array<{ type?: string; text?: string }>
    : []
  return content.filter((item) => item.type === 'text').map((item) => item.text ?? '').join('')
}

async function toolCall(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  const text = resultText(result)
  if (result.isError) throw Error(text)
  return JSON.parse(text)
}

async function rawToolCall(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  return { isError: Boolean(result.isError), text: resultText(result) }
}

function setupProject() {
  const f = fixture()
  const project = f.json('link', '.', '--mode', 'projection-only')
  const group = f.json('group', 'create', 'Shared', '--slug', 'shared')
  f.json('group', 'add', group.id, '--project', project.id)
  return { f, project, group }
}

test('default agent policy lets MCP AI directly activate core memories across scopes, categories and topics', async () => {
  const { f, project, group } = setupProject()
  await withMcp(f, async (client) => {
    const overviewSave = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'overview',
      title: 'PROJECT-AI-OVERVIEW', content: 'This repo tests GhostMem memory capabilities.',
      confidence: 0.95,
    })
    expect(overviewSave).toMatchObject({ status: 'active', approved_by: 'agent_auto', scope_type: 'project', confidence: 0.95 })
    expect(overviewSave.category).toBe('overview')
    const search = await toolCall(client, 'memory_search', { query: '', category: overviewSave.category })
    expect(search).toContainEqual(expect.objectContaining({ id: overviewSave.id, category: 'overview' }))
    expect(existsSync(join(f.cwd, '.memory/project/overview.md'))).toBe(false)
    expect(f.projected('index.md')).toContain('PROJECT-AI-OVERVIEW')

    const groupSave = await toolCall(client, 'memory_save', {
      scope_type: 'group', scope_id: group.id, tier: 'core', category: 'conventions',
      title: 'GROUP-AI-CONVENTION', content: 'Prefer concise Chinese responses in group projects.',
      user_confirmed: true,
    })
    expect(groupSave).toMatchObject({ status: 'active', approved_by: 'user_explicit', scope_type: 'group' })
    expect(existsSync(join(f.cwd, '.memory/groups/shared/conventions.md'))).toBe(false)
    expect(f.projected('index.md')).toContain('GROUP-AI-CONVENTION')

    const globalSave = await toolCall(client, 'memory_save', {
      scope_type: 'global', scope_id: 'global', tier: 'core', category: 'preferences',
      title: 'GLOBAL-AI-PREF', content: 'I am an independent app developer.',
    })
    expect(globalSave).toMatchObject({ status: 'active', approved_by: 'agent_auto', scope_type: 'global' })
    expect(f.projected('index.md')).toContain('GLOBAL-AI-PREF')

    const topicSave = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'pitfalls',
      topic: 'Payment Callbacks', title: 'TOPIC-AI-PITFALL', content: 'Verify callback signatures before updating state.',
    })
    expect(topicSave).toMatchObject({ status: 'active', approved_by: 'agent_auto', topic: expect.stringContaining('Payment Callbacks') })
    expect(f.projected('index.md')).toContain('TOPIC-AI-PITFALL')
  })
}, 40_000)

test('AI can opt into human review via needs_review, user_confirmed=false or low confidence', async () => {
  const { f, project } = setupProject()
  await withMcp(f, async (client) => {
    const flagged = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'preferences',
      title: 'FLAGGED-REVIEW', content: 'Uncertain inferred preference.',
      needs_review: true,
    })
    expect(flagged).toMatchObject({ status: 'candidate' })
    expect(flagged.approved_by ?? null).toBeNull()

    const explicitFalse = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'preferences',
      title: 'FALSE-CONFIRM', content: 'Agent-inferred preference with explicit false.',
      user_confirmed: false,
    })
    expect(explicitFalse).toMatchObject({ status: 'candidate' })

    const lowConfidence = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'architecture',
      title: 'LOW-CONFIDENCE', content: 'Speculative caching architecture.',
      confidence: 0.5,
    })
    expect(lowConfidence).toMatchObject({ status: 'candidate', confidence: 0.5 })
    expect(existsSync(join(f.cwd, '.memory/project/preferences.md'))).toBe(false)
    expect(existsSync(join(f.cwd, '.memory/project/architecture.md'))).toBe(false)
    expect(f.projected('index.md')).not.toMatch(/FLAGGED-REVIEW|FALSE-CONFIRM|LOW-CONFIDENCE/)
  })
}, 40_000)

test('stricter policy modes gate explicit core writes and templates remain human-only', async () => {
  const { f, project } = setupProject()
  await withMcp(f, async (client) => {
    f.run(['config', 'set', 'scopes.core_approval', 'preferences'])
    const architecture = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'architecture',
      title: 'EXPLICIT-ARCH', content: 'Use SQLite for durable local memory.', user_confirmed: true,
    })
    expect(architecture).toMatchObject({ status: 'candidate' })

    const newTopic = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'preferences',
      topic: 'Fresh Topic', title: 'NEW-TOPIC-PREF', content: 'New topics require review under stricter policy.', user_confirmed: true,
    })
    expect(newTopic).toMatchObject({ status: 'candidate' })

    f.run(['config', 'set', 'scopes.core_approval', 'all'])
    const allArchitecture = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'architecture',
      title: 'ALL-POLICY-ARCH', content: 'All explicit core categories approved.', user_confirmed: true,
    })
    expect(allArchitecture).toMatchObject({ status: 'active', approved_by: 'user_explicit' })
    const allUnconfirmed = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'architecture',
      title: 'ALL-POLICY-UNCONFIRMED', content: 'Unconfirmed write needs review under all mode.',
    })
    expect(allUnconfirmed).toMatchObject({ status: 'candidate' })

    f.run(['config', 'set', 'scopes.core_approval', 'none'])
    const nonePreferences = await toolCall(client, 'memory_save', {
      scope_type: 'project', scope_id: project.id, tier: 'core', category: 'preferences',
      title: 'NONE-POLICY-PREF', content: 'Even explicit preferences need review.', user_confirmed: true,
    })
    expect(nonePreferences).toMatchObject({ status: 'candidate' })

    f.run(['config', 'set', 'scopes.core_approval', 'agent'])
    const template = await rawToolCall(client, 'memory_save', {
      scope_type: 'template', scope_id: '00000000-0000-7000-8000-000000000001',
      tier: 'core', category: 'preferences', title: 'TEMPLATE-DENIED',
      content: 'Templates cannot be written through MCP.', user_confirmed: true,
    })
    expect(template.isError).toBe(true)
    expect(template.text).toMatch(/denied/i)

    const context = await toolCall(client, 'memory_context', {})
    expect(context.policies).toEqual({ allow_global_read: true, core_approval: 'agent' })
    expect(context).not.toHaveProperty('allow_global_read')
    expect(context).not.toHaveProperty('core_approval')
  })
}, 40_000)

test('MCP update honors autonomous agent mode, needs_review opt-in, and preferences policy bounds', async () => {
  const { f } = setupProject()
  const existing = f.add('Seed preference', 'preferences')
  const architecture = f.add('Seed architecture', 'architecture')
  await withMcp(f, async (client) => {
    const revised = await toolCall(client, 'memory_update', {
      id: existing.id, content: 'Revised preference updated by AI.', confidence: 0.9,
    })
    expect(revised).toMatchObject({ status: 'active', approved_by: 'agent_auto', supersedes_id: existing.id, confidence: 0.9 })
    expect(revised.id).not.toBe(existing.id)
    expect(revised.category).toBe('preferences')
    const old = await toolCall(client, 'memory_read', { ids: [existing.id] })
    expect(old[0]).toMatchObject({ status: 'superseded', superseded_by: revised.id })
    expect(f.projected('index.md')).toContain('Revised preference updated by AI.')

    const tentative = await toolCall(client, 'memory_update', {
      id: revised.id, content: 'Tentative preference awaiting review.', needs_review: true,
    })
    expect(tentative).toMatchObject({ status: 'candidate', supersedes_id: revised.id })

    f.run(['config', 'set', 'scopes.core_approval', 'preferences'])
    const bypass = await toolCall(client, 'memory_update', {
      id: architecture.id, category: 'preferences', content: 'Trying to bypass review by changing category.',
      user_confirmed: true,
    })
    expect(bypass).toMatchObject({ status: 'candidate' })
    const unchanged = await toolCall(client, 'memory_read', { ids: [architecture.id] })
    expect(unchanged[0]).toMatchObject({ status: 'active' })
    expect(unchanged[0].category).toBe('architecture')
  })
}, 40_000)

test('CLI and Web API read and validate scopes.core_approval', async () => {
  const { f } = setupProject()
  expect(f.json('config', 'get', 'scopes.core_approval')).toBe('agent')
  f.run(['config', 'set', 'scopes.core_approval', 'all'])
  expect(f.json('config', 'get', 'scopes.core_approval')).toBe('all')
  f.run(['config', 'set', 'scopes.core_approval', 'preferences'])
  expect(f.json('config', 'get', 'scopes.core_approval')).toBe('preferences')
  f.run(['config', 'set', 'scopes.core_approval', 'none'])
  expect(f.json('config', 'get', 'scopes.core_approval')).toBe('none')
  const invalidCli = f.run(['config', 'set', 'scopes.core_approval', 'sometimes'], { status: 1 })
  expect(invalidCli.stderr).toContain('core_approval')
  expect(f.json('config', 'get', 'scopes.core_approval')).toBe('none')

  const child = spawn(process.execPath, [cli, 'ui', '--port', '0', '--no-open'], { cwd: f.cwd, env: f.env, stdio: ['ignore', 'pipe', 'pipe'] })
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) await new Promise<void>((done) => {
      child.once('close', () => done())
      child.kill('SIGTERM')
    })
  })
  const info = await new Promise<{ port: number; token: string }>((done, reject) => {
    let stdout = '', stderr = ''
    const timer = setTimeout(() => reject(Error(`UI launch timeout: ${stderr}`)), 10_000)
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
  function api(path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    return new Promise<{ status: number; json: any; cookie?: string }>((done, reject) => {
      const req = request({ hostname: '127.0.0.1', port: info.port, path, method, headers }, (res) => {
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
  const initial = await api('/api/config')
  expect(initial.json.config.scopes.core_approval).toBe('none')
  expect(initial.json.config.scopes).not.toHaveProperty('allow_mcp_direct_project_core')
  const patched = await api('/api/config', {
    expectedConfigHash: initial.json.configHash,
    scopes: { allow_global_read: true, core_approval: 'agent' },
  }, 'PATCH')
  expect(patched.status, JSON.stringify(patched.json)).toBe(200)
  expect(patched.json.config.scopes.core_approval).toBe('agent')
  expect(f.json('config', 'get', 'scopes.core_approval')).toBe('agent')
  for (const key of ['allow_mcp_direct_project_core', 'auto_approve_explicit']) {
    expect(f.run(['config', 'set', 'scopes.' + key, 'true'], { status: 1 }).stderr).toContain('unknown setting')
    const rejected = await api('/api/config', { expectedConfigHash: patched.json.configHash, scopes: { [key]: true } }, 'PATCH')
    expect(rejected.status).toBe(400)
  }
  const bad = await api('/api/config', {
    expectedConfigHash: patched.json.configHash,
    scopes: { core_approval: 'sometimes' },
  }, 'PATCH')
  expect(bad.status).toBe(400)
  expect(String(bad.json.error)).toContain('core_approval')
  const afterBad = await api('/api/config')
  expect(afterBad.json.config.scopes.core_approval).toBe('agent')
}, 40_000)

test('MCP tool schemas and instructions empower AI decisions with faithful-recording constraints', async () => {
  const { f } = setupProject()
  await withMcp(f, async (client) => {
    const listed = await client.listTools()
    const instructions = client.getInstructions() ?? ''
    expect(instructions).toContain('needs_review')
    expect(instructions).toContain('user_confirmed')
    expect(instructions).toMatch(/faithful/i)
    for (const name of ['memory_save', 'memory_update']) {
      const tool = listed.tools.find((item) => item.name === name)!
      expect(tool.description).toMatch(/faithful/i)
      expect(tool.description).toContain('needs_review')
      const properties = (tool.inputSchema as { properties?: Record<string, any> }).properties ?? {}
      if (name === 'memory_update') {
        expect(properties).not.toHaveProperty('status')
        expect(properties).not.toHaveProperty('locality')
      }
      expect(properties.needs_review).toMatchObject({ type: 'boolean' })
      expect(properties.confidence).toMatchObject({ type: 'number', minimum: 0, maximum: 1 })
      expect(properties.user_confirmed).toMatchObject({ type: 'boolean' })
      for (const field of ['title', 'summary', 'content']) {
        expect(properties[field]?.description).toMatch(/faithful|original meaning/i)
      }
    }
    expect(instructions).toContain('Never create, edit, or delete files under .memory/ directly.')
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(['memory_context', 'memory_read', 'memory_review', 'memory_save', 'memory_search', 'memory_update'])
    const search = listed.tools.find((item) => item.name === 'memory_search')!
    expect(search.description).toMatch(/Use injected memory directly.*search \.memory\/ locally first.*only when files are unavailable or insufficient/)
    expect(search.description).not.toContain('read .memory/index.md in full')
    expect(search.description).toMatch(/episodic|past conversations/)
    expect(search.inputSchema.properties?.category).toMatchObject({
      enum: ['overview', 'architecture', 'conventions', 'operations', 'contracts', 'pitfalls', 'preferences'],
    })
    const save = listed.tools.find((item) => item.name === 'memory_save')!
    expect(save.description).toContain('overview, architecture, conventions, operations, contracts, pitfalls, preferences')
    expect(save.description).toContain('Proactively save')
    expect(save.description).toContain('similar_memories')
    expect(save.description).not.toContain('five core categories')
  })
}, 40_000)

test('memory_save returns scoped, machine-isolated similar_memories hints when overlapping titles exist', async () => {
  const { f } = setupProject()
  await withMcp(f, async (client) => {
    const first = await toolCall(client, 'memory_save', {
      scope_type: 'project', tier: 'core', category: 'pitfalls',
      title: 'Android emulator ADB port conflict',
      content: 'Use port 5556 when 5554 is occupied by another emulator.',
    })
    expect(first.similar_memories).toBeUndefined()

    const second = await toolCall(client, 'memory_save', {
      scope_type: 'project', tier: 'core', category: 'pitfalls',
      title: 'Android emulator ADB port workaround',
      content: 'Restart adb server if the emulator port hangs.',
    })
    expect(second.similar_memories).toHaveLength(1)
    expect(second.similar_memories[0]).toMatchObject({
      id: first.id,
      tier: 'core',
      category: 'pitfalls',
    })
    expect(second.similar_memories[0].title).toContain('Android emulator ADB port conflict')
    expect(second.similar_memories[0].title).toContain('<ghostmem_context readonly="true">')

    // Unrelated title has no similar_memories noise.
    const unrelated = await toolCall(client, 'memory_save', {
      scope_type: 'project', tier: 'core', category: 'operations',
      title: 'Weekly database vacuum schedule',
      content: 'Run vacuum on Sunday night.',
    })
    expect(unrelated.similar_memories).toBeUndefined()
  })
}, 40_000)
