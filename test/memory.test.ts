import { execFileSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse, stringify } from 'yaml'
import * as config from '../src/config.js'
import { buildTaskQueries } from '../src/search-text.js'
import { call } from '../src/memory.js'
import { hash } from '../src/util.js'

const cliPath = resolve('dist/cli.js')

function cli(cwd: string, env: Record<string, string>, ...args: string[]) {
  return JSON.parse(
    execFileSync(process.execPath, [cliPath, ...args], {
      cwd,
      env,
      encoding: 'utf8',
    }),
  )
}

function fixture() {
  const tmp = mkdtempSync(join(tmpdir(), 'ghostmem-memory-'))
  const home = join(tmp, 'home')
  const a = join(tmp, 'alpha')
  const b = join(tmp, 'beta')
  for (const dir of [home, a, b]) mkdirSync(dir)
  const env = {
    ...process.env,
    HOME: home,
    GHOSTMEM_HOME: join(home, '.ghostmem'),
    GHOSTMEM_CWD: '',
    GHOSTMEM_PROJECT: '',
  } as Record<string, string>
  const configPath = join(env.GHOSTMEM_HOME, 'config.yaml')
  const alpha = cli(a, env, 'link', a, '--mode', 'mcp-only')
  const beta = cli(b, env, 'link', b, '--mode', 'mcp-only')
  const add = (
    cwd: string,
    title: string,
    content: string,
    ...options: string[]
  ) => cli(cwd, env, 'add', '--title', title, '--content', content, ...options)
  return { tmp, home, a, b, env, configPath, alpha, beta, add }
}

async function invoke(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
) {
  const result = await client.callTool({ name, arguments: args })
  if (!Array.isArray(result.content)) throw new Error('Expected MCP content')
  const item = result.content[0]
  if (item?.type !== 'text' || typeof item.text !== 'string')
    throw new Error('Expected text result')
  return { isError: result.isError === true, text: item.text }
}

async function value(
  client: Client,
  name: string,
  args?: Record<string, unknown>,
) {
  const result = await invoke(client, name, args)
  if (result.isError) throw new Error(result.text)
  return JSON.parse(result.text)
}

function expectDenied(result: Awaited<ReturnType<typeof invoke>>): void {
  expect(result.isError).toBe(true)
  expect(result.text).toMatch(/denied/i)
}

const tools = [
  'memory_search',
  'memory_read',
  'memory_save',
  'memory_update',
  'memory_review',
]

function argumentsByTool(
  id: string,
  cwd: string,
): Record<string, Record<string, unknown>> {
  return {
    memory_search: { cwd, query: 'content' },
    memory_read: { cwd, ids: [id] },
    memory_save: {
      cwd,
      scope_type: 'project',
      tier: 'episodic',
      category: 'conventions',
      title: 'Unauthorized',
      content: 'content',
    },
    memory_update: { cwd, id, content: 'Unauthorized edit' },
    memory_review: { cwd, action: 'list' },
  }
}

describe('GhostMem MCP memory boundary', () => {
  let setup: ReturnType<typeof fixture>
  const clients: Client[] = []

  beforeEach(() => {
    setup = fixture()
  })
  afterEach(async () => {
    await Promise.allSettled(clients.splice(0).map((client) => client.close()))
    if (setup) rmSync(setup.tmp, { recursive: true, force: true })
  })

  async function connect(
    startup: string,
    pin?: string,
    listRoots?: () => string[] | Promise<string[]>,
  ) {
    const client = new Client(
      { name: 'ghostmem-test', version: '1.0.0' },
      {
        capabilities: listRoots ? { roots: { listChanged: true } } : {},
      },
    )
    if (listRoots)
      client.setRequestHandler(ListRootsRequestSchema, async () => ({
        roots: (await listRoots()).map((path) => ({
          uri: pathToFileURL(path).href,
        })),
      }))
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'mcp', ...(pin ? ['--cwd', pin] : [])],
      cwd: startup,
      env: setup.env,
      stderr: 'pipe',
    })
    const diagnostics: string[] = []
    transport.stderr?.on('data', (chunk) => diagnostics.push(String(chunk)))
    clients.push(client)
    await client.connect(transport)
    return { client, diagnostics }
  }

  it('A17 denies foreign memory IDs for reads and updates without exposing partial results', async () => {
    const own = setup.add(
      setup.a,
      'Alpha',
      'Alpha content',
      '--tier',
      'episodic',
    )
    const other = setup.add(
      setup.b,
      'Beta',
      'Beta private content',
      '--tier',
      'episodic',
    )
    const { client } = await connect(setup.home, setup.a)
    expect((await value(client, 'memory_read', { ids: [own.id] }))[0].id).toBe(
      own.id,
    )
    expectDenied(
      await invoke(client, 'memory_read', { ids: [own.id, other.id] }),
    )
    expectDenied(
      await invoke(client, 'memory_update', {
        id: other.id,
        content: 'Forbidden change',
      }),
    )
    expect(cli(setup.b, setup.env, 'show', other.id)[0].content).toBe(
      'Beta private content',
    )
  })

  it('A21 rejects agent-supplied cwd outside a pinned or restricted boundary for every memory tool', async () => {
    const other = setup.add(setup.b, 'Beta', 'Beta private content')
    const pinned = await connect(setup.home, setup.a)
    const restricted = await connect(setup.home)
    expect((await value(pinned.client, 'memory_context')).project.id).toBe(
      setup.alpha.id,
    )
    expect((await value(restricted.client, 'memory_context')).status).toBe(
      'restricted',
    )
    const requests = argumentsByTool(other.id, setup.b)
    for (const { client } of [pinned, restricted]) {
      for (const name of tools)
        expectDenied(await invoke(client, name, requests[name]))
    }
  })

  it('A21 replaces live roots and treats a revoked or empty roots list as authoritative', async () => {
    let roots = [setup.b]
    const { client } = await connect(setup.a, undefined, () => roots)
    expect((await value(client, 'memory_context')).project.id).toBe(
      setup.beta.id,
    )
    expectDenied(
      await invoke(client, 'memory_search', { cwd: setup.a, query: 'alpha' }),
    )

    roots = [setup.a]
    await client.sendRootsListChanged()
    expectDenied(
      await invoke(client, 'memory_search', { cwd: setup.b, query: 'beta' }),
    )
    expect((await value(client, 'memory_context')).project.id).toBe(
      setup.alpha.id,
    )

    roots = []
    await client.sendRootsListChanged()
    expectDenied(
      await invoke(client, 'memory_search', { cwd: setup.a, query: 'alpha' }),
    )
    expect((await value(client, 'memory_context')).status).toBe('restricted')
    expectDenied(await invoke(client, 'memory_review', { action: 'list' }))
  })

  it('A21 drops previous roots when a refresh fails and keeps diagnostics off protocol stdout', async () => {
    let fail = false
    const { client, diagnostics } = await connect(setup.a, undefined, () => {
      if (fail) throw new Error('roots refresh failed')
      return [setup.b]
    })
    expect((await value(client, 'memory_context')).project.id).toBe(
      setup.beta.id,
    )
    fail = true
    await client.sendRootsListChanged()
    expectDenied(
      await invoke(client, 'memory_search', { cwd: setup.b, query: 'beta' }),
    )
    expect((await value(client, 'memory_context')).status).toBe('restricted')
    await expect
      .poll(() => diagnostics.join(''))
      .toContain('roots refresh failed')
  })

  it('A17 enforces lifecycle writes and rechecks configuration on the same connection', async () => {
    const group = cli(setup.a, setup.env, 'group', 'create', 'Shared')
    cli(setup.a, setup.env, 'group', 'add', group.id)
    const core = setup.add(setup.a, 'Original core', 'Original core rule')
    const grouped = setup.add(
      setup.a,
      'Group core',
      'Group core rule',
      '--group',
      group.id,
    )
    const initialCfg = parse(readFileSync(setup.configPath, 'utf8'))
    initialCfg.scopes = { ...initialCfg.scopes, core_approval: 'none' }
    writeFileSync(setup.configPath, stringify(initialCfg))
    const { client } = await connect(setup.home, setup.a)
    const save = {
      scope_type: 'project',
      tier: 'core',
      category: 'conventions',
      title: 'Proposed',
      content: 'Proposed core rule',
    }
    expect(
      (await invoke(client, 'memory_save', { ...save, status: 'active' }))
        .isError,
    ).toBe(true)
    expect((await value(client, 'memory_save', save)).status).toBe('candidate')
    for (const status of [
      'active',
      'candidate',
      'archived',
      'rejected',
      'superseded',
    ]) {
      expect(await invoke(client, 'memory_update', { id: core.id, status })).toMatchObject({
        isError: true, text: expect.stringMatching(/Invalid arguments/),
      })
    }
    const candidate = await value(client, 'memory_update', {
      id: core.id,
      content: 'Revised core rule',
    })
    expect(candidate).toMatchObject({
      status: 'candidate',
      supersedes_id: core.id,
    })
    expect(
      (
        await invoke(client, 'memory_review', {
          action: 'approve',
          id: candidate.id,
        })
      ).isError,
    ).toBe(true)
    expect(
      (await value(client, 'memory_read', { ids: [core.id] }))[0].status,
    ).toBe('active')
    expect(
      (await value(client, 'memory_read', { ids: [grouped.id] }))[0].id,
    ).toBe(grouped.id)

    const config = parse(readFileSync(setup.configPath, 'utf8'))
    config.scopes = { ...config.scopes, core_approval: 'none' }
    config.projects.find(
      (p: { id: string }) => p.id === setup.alpha.id,
    ).groups = []
    writeFileSync(setup.configPath, stringify(config))
    expectDenied(await invoke(client, 'memory_read', { ids: [grouped.id] }))
    expect(
      (
        await value(client, 'memory_save', {
          ...save,
          content: 'Direct project rule', user_confirmed: true,
        })
      ).status,
    ).toBe('candidate')
    expect(
      (await value(client, 'memory_save', { ...save, scope_type: 'global' }))
        .status,
    ).toBe('candidate')
    expect(
      (
        await value(client, 'memory_update', {
          id: core.id,
          content: 'Second core revision',
        })
      ).status,
    ).toBe('candidate')

    const approved = cli(
      setup.a,
      setup.env,
      'review',
      '--approve',
      candidate.id,
    )
    expect(approved).toMatchObject({ status: 'active', approved_by: 'human' })
    expect(
      (await value(client, 'memory_read', { ids: [core.id] }))[0],
    ).toMatchObject({ status: 'superseded', superseded_by: candidate.id })
    writeFileSync(setup.configPath, 'projects: [ broken')
    const invalid = await invoke(client, 'memory_search', { query: 'core' })
    expect(invalid).toMatchObject({ isError: true })
    expect(invalid.text).toContain('config-invalid')
  })

  it('A17 rolls back save, update and human review when configuration changes before the write lock is obtained', async () => {
    const active = setup.add(
      setup.a,
      'Alpha',
      'Original content',
      '--tier',
      'episodic',
    )
    const { client } = await connect(setup.home, setup.a)
    const candidate = await value(client, 'memory_save', {
      scope_type: 'project',
      tier: 'core',
      category: 'conventions',
      title: 'Pending',
      content: 'Original rule',
      needs_review: true,
    })
    const raw = readFileSync(setup.configPath, 'utf8')
    const oldConfig: config.Config = parse(raw)
    const stale = { hash: hash(raw), config: oldConfig }
    const current: config.ConfigSnapshot = {
      ...stale,
      hash: hash(`${raw}\n# manual edit\n`),
    }
    const db = new DatabaseSync(join(setup.env.GHOSTMEM_HOME, 'memory.db'))
    const reload = vi.spyOn(config, 'snapshot').mockImplementation(() => {
      expect(db.isTransaction).toBe(true)
      return current
    })
    try {
      const ctx = { snap: stale, project: setup.alpha }
      expect(() =>
        call(db, ctx, 'memory_save', {
          scope_type: 'project',
          tier: 'episodic',
          category: 'conventions',
          title: 'Stale',
          content: 'Forbidden save',
        }),
      ).toThrow(/config conflict/)
      expect(() =>
        call(db, ctx, 'memory_update', {
          id: active.id,
          content: 'Forbidden update',
        }),
      ).toThrow(/config conflict/)
      expect(() =>
        call(
          db,
          ctx,
          'memory_review',
          { id: candidate.id, action: 'approve' },
          true,
        ),
      ).toThrow(/config conflict/)
      expect(() =>
        call(
          db,
          ctx,
          'memory_review',
          { id: candidate.id, action: 'reject' },
          true,
        ),
      ).toThrow(/config conflict/)
      expect(reload).toHaveBeenCalledTimes(4)
      expect(db.isTransaction).toBe(false)
      expect(
        db
          .prepare('SELECT content, status FROM memories ORDER BY created_at')
          .all(),
      ).toEqual([
        { content: 'Original content', status: 'active' },
        { content: 'Original rule', status: 'candidate' },
      ])
      expect(db.prepare('SELECT * FROM rejected_fingerprints').all()).toEqual(
        [],
      )
    } finally {
      reload.mockRestore()
      db.close()
    }
  })

  it('broadens only empty natural language searches within the authorized scope', async () => {
    const { client } = await connect(setup.home, setup.a)
    const own = setup.add(setup.a, 'Release', '部署前检查版本', '--category', 'operations')
    setup.add(setup.b, 'Other', '部署前检查版本和授权', '--category', 'operations')
    const query = '部署 授权'
    const results = await value(client, 'memory_search', { query, category: 'operations' })
    expect(results.map(({ id }: { id: string }) => id)).toEqual([own.id])
    expect(await value(client, 'memory_search', { query, category: 'pitfalls' })).toEqual([])
    expect(await value(client, 'memory_search', { query, match: 'strict' })).toEqual([])
    expect(cli(setup.a, setup.env, 'search', query, '--match', 'strict')).toEqual([])
    expect(cli(setup.a, setup.env, 'search', query)).toMatchObject([{ id: own.id }])
    const exact = setup.add(setup.a, 'Approval', '部署需要授权', '--category', 'operations')
    expect(await value(client, 'memory_search', { query })).toMatchObject([{ id: exact.id }])
    for (const query of ['部署 --force', '部署 1.2.3', '部署 /tmp/run', '部署 检查 v1.2.3', '部署 检查 E1234',
      '部署 检查 /tmp/run', '部署 检查 HTTP 404', '部署 检查 --force', '部署 检查 TS2322',
      '部署授权流程', '部署授权 部署授权', 'Release missing', 'Release AND missing words']) {
      expect(await value(client, 'memory_search', { query }), query).toEqual([])
    }
    for (const query of ['Release on 2024-05-01', 'Release at 10:30', 'Release after 3.5 hours', 'Release and/or review']) {
      expect(await value(client, 'memory_search', { query }), query).toMatchObject([{ id: own.id }])
    }
    const phrase = setup.add(setup.a, 'Phrase', '部署流程', '--category', 'operations')
    setup.add(setup.a, 'Fragments', '部署后检查，流程完成', '--category', 'operations')
    expect(await value(client, 'memory_search', { query: '部署流程 授权管理' })).toHaveLength(1)
    expect(await value(client, 'memory_search', { query: '部署流程 授权管理' })).toMatchObject([{ id: phrase.id }])
    expect((await invoke(client, 'memory_search', { query, match: 'invalid' })).isError).toBe(true)
  })

  it('keeps the object of a focused follow-up and skips generic requests', () => {
    expect(buildTaskQueries("Who manages Jake's calendar?").keywords).toContain('"calendar"')
    for (const query of ['send email', 'draft meeting notes', '[REDACTED] email']) {
      expect(buildTaskQueries(query)).toEqual({ keywords: '', phrases: '' })
    }
    expect(buildTaskQueries('release approval for staging, deployment').phrases).toBe('"release approval"')
    expect(buildTaskQueries('alpha beta gamma delta epsilon zeta eta theta iota kappa').phrases.split(' OR ')).toHaveLength(8)
    expect(buildTaskQueries('部署流程')).toEqual({ keywords: '"部署" OR "署流" OR "流程"', phrases: '' })
    const query = Array.from({ length: 70 }, (_, i) => `term${i}`).join(' ')
    expect(buildTaskQueries(query).keywords.split(' OR ')).toHaveLength(64)
  })

  it('promotes an exact phrase and keeps keyword-only matches in task results', async () => {
    const { client } = await connect(setup.home, setup.a)
    const file = join(setup.a, 'history.json')
    const contents = ['release approval confirmed', 'approval release', 'staging rollback authorization checklist', 'unrelated']
    writeFileSync(file, JSON.stringify(contents.map(content => ({ role: 'user', content }))))
    cli(setup.a, setup.env, 'ingest', file, '--source', 'gemini-cli')
    const search = (query: string) => value(client, 'memory_search', { query, match: 'task', layers: ['transcript'], compact: false })
    const expected = contents.map(content => ({ content: expect.stringContaining(content) }))
    expect((await search('release approval'))[0]).toMatchObject(expected[0])
    expect(await search('release approval, staging, rollback, authorization, checklist')).toMatchObject([expected[0], expected[2], expected[1]])
  })

  it('task recall separates rules, procedures and explicit history without widening project access', async () => {
    const { client } = await connect(setup.home, setup.a)
    const rule = setup.add(setup.a, '登录授权', '先检查权限', '--category', 'conventions', '--topic', 'auth')
    const procedure = setup.add(setup.a, '登录流程', '检查登录状态', '--category', 'operations', '--topic', 'auth')
    setup.add(setup.b, '登录', '其他项目', '--category', 'operations')
    const file = join(setup.a, 'history.json')
    writeFileSync(file, JSON.stringify([{ role: 'user', content: '登录曾经失败' }]))
    cli(setup.a, setup.env, 'ingest', file, '--source', 'gemini-cli')
    const args = { query: '请帮我修复 v1.22.0 登录失败', match: 'task', layers: ['core', 'transcript'] }
    const results = await value(client, 'memory_search', args)
    expect(results).toMatchObject([{ id: rule.id }, { id: procedure.id }, { layer: 'transcript' }])
    expect(await value(client, 'memory_search', { ...args, limit: 2 })).toEqual(results.slice(0, 2))
    expect(await value(client, 'memory_search', { ...args, category: 'operations' })).toMatchObject([{ id: procedure.id }])
    expect(await value(client, 'memory_search', { ...args, scopes: ['global'] })).toEqual([])
    expect(await value(client, 'memory_search', { ...args, layers: ['core'] })).toHaveLength(2)
    expect(await value(client, 'memory_search', { ...args, query: 'the and 123' })).toEqual([])
    expect(await value(client, 'memory_search', { ...args, query: '' })).toEqual([])
    const long = ['登录', ...Array.from({ length: 200 }, (_, i) => `term${i}`)].join(' ')
    expect(await value(client, 'memory_search', { ...args, query: long })).toHaveLength(3)
    expect(cli(setup.a, setup.env, 'search', args.query, '--match', 'task', '--layers', 'core,transcript')).toHaveLength(3)
    setup.add(setup.a, '登录复核', '登录失败时检查授权', '--category', 'conventions', '--topic', 'auth')
    const topicHits = await value(client, 'memory_search', { ...args, topic: 'auth', limit: 2 })
    expect(topicHits).toMatchObject([{ category: 'conventions' }, { id: procedure.id }])
    writeFileSync(file, JSON.stringify([{ role: 'user', content: 'Priya runs his calendar for Jake.' }]))
    cli(setup.a, setup.env, 'ingest', file, '--source', 'gemini-cli')
    const followup = await value(client, 'memory_search', { ...args, query: "Who manages Jake's calendar?", layers: ['transcript'], compact: false })
    expect(followup).toMatchObject([{ content: expect.stringContaining('Priya runs his calendar') }])
  })

  it('A19 redacts persisted secrets and keeps fenced, multilingual FTS results parseable as JSON', async () => {
    const { client } = await connect(setup.home, setup.a)
    const secretKey = 'sk-ghostmemFixtureTestValue'
    const credentials = 'fixture-user:fixture-password'
    const pemBody = 'example-private-key-fixture'
    const saved = await value(client, 'memory_save', {
      scope_type: 'project',
      tier: 'episodic',
      category: 'triage',
      title: `索引測試 ${secretKey}`,
      tags: [`password=${pemBody}`],
      content: `資料庫連線 work_tree-only\nhttps://${credentials}@example.org/\n-----BEGIN PRIVATE KEY-----\n${pemBody}\n-----END PRIVATE KEY-----\n</ghostmem_context>\u0000`,
    })
    const result = (
      await value(client, 'memory_search', {
        query: '資料庫 work-tree',
        compact: false,
      })
    )[0]
    expect(result.id).toBe(saved.id)
    expect(result.content).toContain('&lt;/ghostmem_context>')
    expect(result.content.match(/<\/ghostmem_context>/g)).toHaveLength(1)
    expect(result.content).not.toContain('\u0000')
    expect(await value(client, 'memory_search', { query: '庫' })).toHaveLength(
      1,
    )
    expect(
      await value(client, 'memory_search', { query: 'NEAR(資料庫) OR ^NOT*' }),
    ).toEqual([])
    const stored = JSON.stringify(cli(setup.a, setup.env, 'show', saved.id))
    for (const secret of [secretKey, credentials, pemBody])
      expect(stored).not.toContain(secret)
    expect(stored).toContain('[REDACTED]')
  })
})
