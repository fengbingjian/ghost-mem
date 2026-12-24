import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, expect, test } from 'vitest'
import type { Config } from '../src/config.js'
import { machineSnapshot } from '../src/machine.js'
import { buildDocuments, projectedMemoryPaths, renderIndex } from '../src/projection/render.js'
import { categoryIds, categoryTitles, documentPath, normalizeTopic, topicSlug } from '../src/taxonomy.js'
import { hash, uuid } from '../src/util.js'

const entry = resolve('dist/cli.js')
const roots: string[] = []
const machineA = 'taxonomy-machine-a'
const machineB = 'taxonomy-machine-b'
const at = '2025-12-20T10:11:12.000Z'

type Memory = { id: string; status: string; content: string }

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-v4-')))
  roots.push(root)
  const state = join(root, 'state')
  const dbPath = join(state, 'memory.db')
  mkdirSync(state)
  writeFileSync(join(state, 'config.yaml'), 'projection:\n  inline_doc_max_entries: 0\n')

  function env(machine: string | null): Record<string, string> {
    const isolated: Record<string, string> = {
      ...process.env,
      GHOSTMEM_HOME: state,
      NODE_ENV: 'test',
    }
    for (const key of [
      'GHOSTMEM_MACHINE_ID',
      'GHOSTMEM_CWD',
      'GHOSTMEM_PROJECT',
      'GHOSTMEM_FAULT',
      'GHOSTMEM_PAUSE',
    ]) {
      delete isolated[key]
    }
    return machine ? { ...isolated, GHOSTMEM_MACHINE_ID: machine } : isolated
  }

  function run(cwd: string, args: string[], machine: string | null = machineA) {
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd,
      env: env(machine),
      encoding: 'utf8',
      timeout: 10_000,
    })
    expect(result.error, args.join(' ')).toBeUndefined()
    expect(result.status, `${args.join(' ')}\n${result.stderr}`).toBe(0)
    return result
  }

  function json<T = Memory>(cwd: string, ...args: string[]): T {
    return JSON.parse(run(cwd, args).stdout)
  }

  function repo(name = 'project', mode: 'projection-only' | 'mcp-only' = 'projection-only') {
    const cwd = join(root, name)
    mkdirSync(cwd)
    const { id } = json<{ id: string }>(cwd, 'link', '--project', name, '--mode', mode)
    return { cwd, id }
  }

  function add(cwd: string, title: string, content: string, ...flags: string[]) {
    return json(cwd, 'add', '--title', title, '--content', content, ...flags)
  }

  function db<T>(read: (db: DatabaseSync) => T, readOnly = true): T {
    const db = new DatabaseSync(dbPath, { readOnly })
    try {
      return read(db)
    } finally {
      db.close()
    }
  }

  async function withMcp(
    cwd: string,
    exercise: (client: Client) => Promise<void>,
    machine = machineA,
  ) {
    const client = new Client({ name: 'taxonomy-test', version: '1' })
    try {
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: [entry, 'mcp', '--cwd', cwd],
          cwd,
          env: env(machine),
        }),
      )
      await exercise(client)
    } finally {
      await client.close()
    }
  }

  function indexContext(cwd: string, id: string, machine = machineA) {
    const config = json<Config>(cwd, 'config', 'show')
    const project = config.projects.find((item) => item.id === id)
    if (!project) throw new Error(`Missing project ${id}`)
    const snap = { config, hash: '' }
    const identity = machineSnapshot({
      version: 1,
      machine_id: machine,
      label: 'local',
      created_at: at,
    })
    return { ctx: { snap, project }, identity }
  }

  function build(cwd: string, id: string, machine = machineA) {
    const { ctx, identity } = indexContext(cwd, id, machine)
    return db((db) => buildDocuments(db, ctx, identity, { purpose: 'projection' }))
  }

  return { root, state, dbPath, run, json, repo, add, db, withMcp, build, indexContext }
}

async function mcp<T = Memory>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const response = await client.callTool({ name, arguments: args })
  const item = (response.content as { text: string }[])[0]
  expect(response.isError, item?.text).not.toBe(true)
  return JSON.parse(item.text)
}

function projected(cwd: string, path: string): string {
  return readFileSync(join(cwd, '.memory', path), 'utf8')
}

function documents(cwd: string): string[] {
  const dir = join(cwd, '.memory')
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile() && item.name.endsWith('.md'))
    .map((item) => relative(dir, join(item.parentPath, item.name)).split(sep).join('/'))
    .filter((path) => path !== 'index.md')
    .sort()
}

function docEntryIds(
  f: ReturnType<typeof fixture>,
  cwd: string,
  id: string,
  path: string,
  machine = machineA,
): string[] {
  const markdown = projected(cwd, path)
  expect(markdown).not.toContain('<!-- ghostmem:id=')
  const doc = f.build(cwd, id, machine).find((item) => item.path === path)
  expect(doc, `missing projected doc ${path}`).toBeDefined()
  expect(markdown).toBe(doc!.content)
  return doc!.entries.map((entry) => entry.id).sort()
}

test('one through six core memories share a single index; the seventh splits and archiving merges it again', async () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  expect(projected(cwd, 'index.md')).toBe('# project\n\n## 知识地图（0 份文档 · 0 条核心记忆）\n')
  const config = f.json<Config>(cwd, 'config', 'show')
  const ctx = { project: config.projects[0], snap: { config, hash: '' } }
  const rows: Memory[] = []
  const compactCategories = categoryIds.filter((category) => category !== 'operations')
  for (const category of compactCategories) {
    rows.push(f.add(cwd, `Compact ${category}`, `完整正文 ${category}。`, '--category', category))
    const index = projected(cwd, 'index.md')
    expect(index).toContain(`## ${categoryTitles[category]}`)
    expect(index).toContain(rows.at(-1)!.content)
    expect(docEntryIds(f, cwd, id, 'index.md')).toEqual(rows.map(({ id }) => id).sort())
    expect(documents(cwd)).toEqual([])
    expect(index).not.toMatch(/memory_save|memory_update|提议修改/)
  }
  expect(f.build(cwd, id)).toMatchObject([{ path: 'index.md', title: '核心记忆', count: 6, entries: expect.arrayContaining(rows.map(({ id, content }) => expect.objectContaining({ id, content }))) }])
  expect(f.db((db) => projectedMemoryPaths(db, ctx, machineA))).toEqual(new Map(rows.map(({ id }) => [id, 'index.md'])))
  const injected = f.run(cwd, ['inject']).stdout
  expect(injected).toContain('`.memory/index.md`')
  expect(injected).not.toContain('project/preferences.md')
  await f.withMcp(cwd, async (client) => {
    const search = () => mcp(client, 'memory_search', { query: 'Compact preferences', limit: 1 })
    expect(await search()).toMatchObject([{ id: rows[5].id, document_path: 'index.md' }])
    const extra = f.add(cwd, 'Another preference', 'A seventh core memory.', '--category', 'preferences')
    expect(documents(cwd)).toEqual([...compactCategories].sort().map((category) => `project/${category}.md`))
    expect(projected(cwd, 'index.md')).not.toMatch(/memory_save|memory_update|提议修改/)
    expect(await search()).toMatchObject([{ id: rows[5].id, document_path: 'project/preferences.md' }])
    f.run(cwd, ['archive', extra.id])
    expect(documents(cwd)).toEqual([])
    expect(docEntryIds(f, cwd, id, 'index.md')).toEqual(rows.map(({ id }) => id).sort())
    expect(await search()).toMatchObject([{ id: rows[5].id, document_path: 'index.md' }])
  })
  const mcpOnly = join(f.root, 'mixed-mcp-only')
  mkdirSync(mcpOnly)
  f.run(mcpOnly, ['link', '.', '--project', id, '--mode', 'mcp-only'])
  expect(existsSync(join(mcpOnly, '.memory'))).toBe(false)
  await f.withMcp(mcpOnly, async (client) => {
    expect(await mcp(client, 'memory_search', { query: 'Compact preferences', limit: 1 }))
      .toMatchObject([{ id: rows[5].id, document_path: null }])
  })
})

test.each(['bytes', 'lines'])('compact index splits immediately above the %s budget', (budget) => {
  const f = fixture()
  const { cwd } = f.repo()
  const body = budget === 'bytes' ? '汉'.repeat(300) : Array(100).fill('Valid line.').join('\n')
  let row = f.add(cwd, 'Budget example', body, '--category', 'preferences')
  const measure = (text: string) => budget === 'bytes' ? Buffer.byteLength(text) : text.trimEnd().split('\n').length
  const limit = budget === 'bytes' ? 4000 : 120
  const padding = budget === 'bytes' ? 'a' : '\na'
  const exact = body + padding.repeat(limit - measure(projected(cwd, 'index.md')))
  row = f.json(cwd, 'update', row.id, '--content', exact)
  expect(measure(projected(cwd, 'index.md'))).toBe(limit)
  expect(documents(cwd)).toEqual([])
  f.run(cwd, ['update', row.id, '--content', exact + padding])
  expect(documents(cwd)).toEqual(['project/preferences.md'])
  expect(projected(cwd, 'project/preferences.md')).toContain(exact + padding)
})

test('topics, empty group topology, and current-machine memories split a small core set', () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const row = f.add(cwd, 'Review style', 'Keep review comments focused.', '--category', 'preferences')
  const topic = f.json(cwd, 'update', row.id, '--topic', 'Code Review')
  expect(documents(cwd)).toEqual(['project/topics/code-review.md'])
  f.run(cwd, ['update', topic.id, '--topic', ''])
  expect(documents(cwd)).toEqual([])
  expect(projected(cwd, 'index.md')).toContain(row.content)
  const group = f.json<{ id: string }>(cwd, 'group', 'create', 'Team')
  f.run(cwd, ['group', 'add', group.id, '--project', id])
  expect(documents(cwd)).toEqual(['groups/team/members.md', 'project/preferences.md'])
  f.run(cwd, ['group', 'remove', group.id, '--project', id])
  expect(documents(cwd)).toEqual([])
  f.add(cwd, 'Machine detail', 'A memory on machine A.', '--locality', 'machine')
  expect(documents(cwd)).toEqual(['local/project.md', 'project/preferences.md'])
  expect(f.build(cwd, id, machineB)).toMatchObject([{ path: 'index.md', count: 1 }])
  expect(projected(cwd, 'index.md')).toMatch(/`local\/project\.md`.*1 条（Machine detail）/)
  expect(projected(cwd, 'index.md')).not.toMatch(/A memory on machine A|taxonomy-machine-a/)
  const { ctx, identity } = f.indexContext(cwd, id)
  expect(f.db((db) => renderIndex(db, ctx, identity))).not.toContain('Machine detail')
  f.run(cwd, ['sync'], machineB)
  expect(projected(cwd, 'index.md')).not.toContain('Machine detail')
  expect(f.run(cwd, ['inject'], machineB).stdout).not.toContain('Machine detail')
})

test('A48 thirty core memories share one category document and empty categories create no files', () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  expect(documents(cwd)).toEqual([])
  const rows = Array.from({ length: 30 }, (_, i) => {
    const text = `Convention example ${String(i + 1).padStart(2, '0')}.`
    return f.add(cwd, text, text, '--category', 'conventions')
  })

  const path = 'project/conventions.md'
  expect(documents(cwd)).toEqual([path])
  const markdown = projected(cwd, path)
  expect(docEntryIds(f, cwd, id, path)).toEqual(rows.map(({ id }) => id).sort())
  for (const { content } of rows) expect(markdown.split(content)).toHaveLength(2)
  expect(projected(cwd, 'index.md').split('\n')).toEqual(
    expect.arrayContaining([expect.stringMatching(/project\/conventions\.md.*\b30\b/)]),
  )
  f.run(cwd, ['sync'])
  expect(projected(cwd, path)).toBe(markdown)
}, 20_000)

test('A49 one topic document collects entries across categories in category order', () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const contract = f.add(
    cwd,
    'Payment contract',
    'Validate the settlement signature.',
    '--category',
    'contracts',
    '--topic',
    'Payment Processing',
  )
  const architecture = f.add(
    cwd,
    'Payment architecture',
    'Separate settlement from invoicing.',
    '--category',
    'architecture',
    '--topic',
    'Payment Processing',
  )
  const general = f.add(
    cwd,
    'Service contract',
    'Record API compatibility.',
    '--category',
    'contracts',
  )

  expect(documents(cwd)).toEqual(['project/contracts.md', 'project/topics/payment-processing.md'])
  const topic = projected(cwd, 'project/topics/payment-processing.md')
  expect(topic.split('\n')[0]).toBe('# Payment Processing')
  expect(docEntryIds(f, cwd, id, 'project/topics/payment-processing.md')).toEqual([architecture.id, contract.id].sort())
  expect(topic).toMatch(
    /^## .*?(architecture|架构).*\n[\s\S]*Separate settlement from invoicing\.[\s\S]*^## .*?(contracts|接口).*\n[\s\S]*Validate the settlement signature\./im,
  )
  expect(docEntryIds(f, cwd, id, 'project/contracts.md')).toEqual([general.id])
  expect(
    f.build(cwd, id).find(({ path }) => path === 'project/topics/payment-processing.md'),
  ).toMatchObject({
    count: 2,
    content: topic,
    entries: [
      {
        id: architecture.id,
        title: 'Payment architecture',
        content: architecture.content,
        category: 'architecture',
        topic: 'Payment Processing',
      },
      {
        id: contract.id,
        title: 'Payment contract',
        content: contract.content,
        category: 'contracts',
        topic: 'Payment Processing',
      },
    ],
  })
})

test('A50 Chinese display names normalize to NFC and colliding topics keep separate ASCII paths', () => {
  const f = fixture()
  const { cwd } = f.repo()
  const decomposed = '支付 Cafe\u0301'
  const canonical = '支付 Café'
  expect(normalizeTopic(` ${decomposed} `)).toBe(canonical)
  const slug = topicSlug(canonical)
  expect(topicSlug(decomposed)).toBe(slug)
  expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  expect(documentPath({ category: 'architecture', topic: canonical })).toBe(
    `project/topics/${slug}.md`,
  )
  for (const unsafe of ['../escape', 'group/topic', 'group\\topic', 'topic\0name']) {
    expect(() => normalizeTopic(unsafe)).toThrow()
  }
  expect(() => documentPath({ category: 'overview', groupSlug: '../escape' })).toThrow()

  const topics = [
    { name: decomposed, title: 'Unicode decomposed' },
    { name: canonical, title: 'Unicode composed' },
    { name: slug, title: 'Literal ASCII slug' },
    { name: 'Release Notes', title: 'Space in English' },
    { name: 'release-notes', title: 'Hyphen in English' },
  ].map(({ name, title }) => ({
    name,
    row: f.add(
      cwd,
      title,
      `Unique content for ${title}.`,
      '--category',
      'overview',
      '--topic',
      name,
    ),
  }))
  const paths = documents(cwd)
  expect(paths).toHaveLength(4)
  const bodies = paths.map((path) => {
    expect(path).toMatch(/^project\/topics\/[a-z0-9]+(?:-[a-z0-9]+)*\.md$/)
    return projected(cwd, path)
  })
  for (const { name, row } of topics) {
    const matches = bodies.filter((body) => body.includes(row.content))
    expect(matches).toHaveLength(1)
    expect(matches[0]).not.toContain('<!-- ghostmem:id=')
    expect(matches[0].split('\n')[0]).toBe(`# ${normalizeTopic(name)}`)
    expect(matches[0]).toContain(row.content)
  }
  expect(projected(cwd, 'index.md')).toContain(canonical)
  f.run(cwd, ['sync'])
  expect(documents(cwd)).toEqual(paths)
  expect(paths.map((path) => projected(cwd, path))).toEqual(bodies)
})

test('A51 template references deduplicate at their owning scope and update and detach live', () => {
  const f = fixture()
  const direct = f.repo('direct')
  const grouped = f.repo('grouped')
  const global = f.repo('global')
  f.run(f.root, ['group', 'create', 'platform'])
  f.run(f.root, ['group', 'add', 'platform', '--project', grouped.id])
  f.run(f.root, ['template', 'create', 'API design pack', '--slug', 'api-pack'])
  f.run(f.root, ['template', 'attach', 'api-pack', '--global'])
  f.run(f.root, ['template', 'attach', 'api-pack', '--project', direct.id])
  f.run(f.root, ['template', 'attach', 'api-pack', '--project', grouped.id])
  f.run(f.root, ['template', 'attach', 'api-pack', '--group', 'platform'])

  const groupRule = f.add(
    grouped.cwd,
    'Group contract',
    'Group owned contract.',
    '--category',
    'contracts',
    '--group',
    'platform',
  )
  const shared = f.add(
    f.root,
    'Template contract',
    'Template owned contract.',
    '--category',
    'contracts',
    '--template',
    'api-pack',
  )
  const topic = f.add(
    f.root,
    'Template versioning',
    'Original version policy.',
    '--category',
    'conventions',
    '--topic',
    'Versioning',
    '--template',
    'api-pack',
  )
  const local = f.add(
    f.root,
    'Template local',
    'Machine-specific template content.',
    '--category',
    'pitfalls',
    '--template',
    'api-pack',
    '--locality',
    'machine',
  )

  const owners = [
    { cwd: direct.cwd, id: direct.id, prefix: 'project', local: 'local/project.md' },
    { cwd: grouped.cwd, id: grouped.id, prefix: 'groups/platform', local: 'local/groups/platform.md' },
    { cwd: global.cwd, id: global.id, prefix: 'project', local: 'local/project.md' },
  ]
  for (const owner of owners) {
    const categoryPath = `${owner.prefix}/contracts.md`
    const topicPath = `${owner.prefix}/topics/versioning.md`
    const memberPaths = owner.cwd === grouped.cwd ? ['groups/platform/members.md'] : []
    expect(documents(owner.cwd)).toEqual([categoryPath, topicPath, owner.local, ...memberPaths].sort())
    const category = projected(owner.cwd, categoryPath)
    expect(docEntryIds(f, owner.cwd, owner.id, categoryPath)).toEqual(
      (owner.cwd === grouped.cwd ? [groupRule.id, shared.id] : [shared.id]).sort(),
    )
    expect(category).toMatch(/^## .*API design pack/m)
    expect(docEntryIds(f, owner.cwd, owner.id, topicPath)).toEqual([topic.id])
    expect(docEntryIds(f, owner.cwd, owner.id, owner.local)).toEqual([local.id])
    expect(existsSync(join(owner.cwd, '.memory', 'templates'))).toBe(false)
  }

  expect(
    f.build(grouped.cwd, grouped.id).find(({ path }) => path === 'groups/platform/contracts.md'),
  ).toMatchObject({
    entries: [{ id: groupRule.id }, { id: shared.id, templateName: 'API design pack' }],
  })

  const revision = f.json(f.root, 'update', topic.id, '--content', 'Updated version policy.')
  for (const { cwd, id: ownerId, prefix } of owners) {
    const markdown = projected(cwd, `${prefix}/topics/versioning.md`)
    expect(docEntryIds(f, cwd, ownerId, `${prefix}/topics/versioning.md`)).toEqual([revision.id])
    expect(markdown).toContain(revision.content)
    expect(markdown).not.toContain(topic.content)
  }

  f.run(f.root, ['template', 'detach', 'api-pack', '--global'])
  expect(documents(global.cwd)).toEqual([])
  expect(documents(direct.cwd)).toHaveLength(3)
  f.run(f.root, ['template', 'detach', 'api-pack', '--project', direct.id])
  expect(documents(direct.cwd)).toEqual([])
  f.run(f.root, ['template', 'detach', 'api-pack', '--group', 'platform'])
  expect(documents(grouped.cwd)).toEqual([
    'groups/platform/contracts.md',
    'groups/platform/members.md',
    'local/project.md',
    'project/contracts.md',
    'project/topics/versioning.md',
  ])
  f.run(f.root, ['template', 'detach', 'api-pack', '--project', grouped.id])
  expect(documents(grouped.cwd)).toEqual(['groups/platform/contracts.md', 'groups/platform/members.md'])
  expect(docEntryIds(f, grouped.cwd, grouped.id, 'groups/platform/contracts.md')).toEqual([groupRule.id])
}, 20_000)

test('A52 category-only and topic-only revisions preserve the body through human approval', async () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const initial = f.add(
    cwd,
    'Revision record',
    'Keep the audit log for thirty days.',
    '--category',
    'overview',
  )
  await f.withMcp(cwd, async (client) => {
    let previous = initial
    const changes = [
      {
        fields: { category: 'contracts' },
        from: 'index.md',
        to: 'index.md',
      },
      {
        fields: { topic: 'Audit Policy' },
        from: 'index.md',
        to: 'project/topics/audit-policy.md',
      },
    ]
    for (const { fields, from, to } of changes) {
      const proposal = await mcp(client, 'memory_update', { id: previous.id, ...fields, needs_review: true })
      expect(proposal).toMatchObject({ status: 'candidate', supersedes_id: previous.id })
      expect(proposal.id).not.toBe(previous.id)
      expect(docEntryIds(f, cwd, id, from)).toEqual([previous.id])
      expect(documents(cwd)).toEqual([])
      expect(projected(cwd, from)).toContain(previous.id === initial.id ? '## 项目概览' : '## 接口与约定')
      const approved = f.json(cwd, 'review', '--approve', proposal.id)
      expect(approved).toMatchObject({
        id: proposal.id,
        status: 'active',
        content: initial.content,
        supersedes_id: previous.id,
        ...fields,
      })
      expect(f.json<Memory[]>(cwd, 'show', previous.id)).toMatchObject([
        { status: 'superseded', superseded_by: approved.id },
      ])
      expect(documents(cwd)).toEqual(to === 'index.md' ? [] : [to])
      expect(docEntryIds(f, cwd, id, to)).toEqual([approved.id])
      previous = approved
    }
    const proposal = await mcp(client, 'memory_update', { id: previous.id, topic: null, needs_review: true })
    const approved = f.json(cwd, 'review', '--approve', proposal.id, '--category', 'pitfalls', '--topic', 'Data Retention')
    expect(approved).toMatchObject({
      id: proposal.id, status: 'active', supersedes_id: previous.id,
      category: 'pitfalls', topic: 'Data Retention', content: initial.content,
    })
    expect(documents(cwd)).toEqual(['project/topics/data-retention.md'])
    expect(docEntryIds(f, cwd, id, 'project/topics/data-retention.md')).toEqual([approved.id])
  })
})

test('A53 MCP new topics require review even when direct writes are enabled', async () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const existing = f.add(
    cwd,
    'Payment wallet',
    'Seed wallet reference.',
    '--category',
    'overview',
    '--topic',
    'Wallet',
  )
  f.run(cwd, ['config', 'set', 'scopes.core_approval', 'none'])
  await f.withMcp(cwd, async (client) => {
    const save = (title: string, topic: string) =>
      mcp(client, 'memory_save', {
        scope_type: 'project',
        tier: 'core',
        category: 'contracts',
        title,
        content: `Distinct content for ${title}.`,
        topic, user_confirmed: true,
      })
    const gated = await save('Gated wallet', 'Wallet')
    expect(gated).toMatchObject({ status: 'candidate' })
    f.run(cwd, ['config', 'set', 'scopes.core_approval', 'all'])
    const active = await save('Direct wallet', 'Wallet')
    const newTopic = await save('New billing', 'Reconciliation Ledger')
    expect(active).toMatchObject({ status: 'active' })
    expect(newTopic).toMatchObject({ status: 'candidate' })
    f.run(cwd, ['sync'])
    expect(documents(cwd)).toEqual(['project/topics/wallet.md'])
    expect(docEntryIds(f, cwd, id, 'project/topics/wallet.md')).toEqual(
      [existing.id, active.id].sort(),
    )
    expect(await mcp(client, 'memory_search', { query: 'Reconciliation Ledger' })).toEqual([])
    const walletStats = {
      categories: { overview: 1, contracts: 1 },
      topics: [expect.stringContaining('Wallet')],
    }
    expect(await mcp(client, 'memory_context', {})).toMatchObject({
      ...walletStats,
      scope_taxonomy: [{ scope_type: 'project', scope_id: id, ...walletStats }],
    })
    f.json(cwd, 'review', '--approve', newTopic.id)
    const path = 'project/topics/reconciliation-ledger.md'
    expect(docEntryIds(f, cwd, id, path)).toEqual([newTopic.id])
    expect(await mcp(client, 'memory_search', { query: 'Reconciliation Ledger' })).toMatchObject([
      { id: newTopic.id, document_path: path },
    ])
    expect(
      await mcp(client, 'memory_search', {
        query: 'wallet',
        category: 'contracts',
        topic: 'Wallet',
      }),
    ).toMatchObject([{ id: active.id, document_path: 'project/topics/wallet.md' }])
    expect(
      await mcp(client, 'memory_search', {
        query: 'wallet',
        category: 'contracts',
        topic: 'Reconciliation Ledger',
      }),
    ).toEqual([])
  })
})

test('A55 archiving shrinks an aggregate at the same path and preserves a conflicting user edit', () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const addPitfall = (title: string, body: string) => f.add(cwd, title, body, '--category', 'pitfalls', '--topic', 'Recovery')
  const earlier = addPitfall('Archive one', 'First retained body.')
  const later = addPitfall('Archive two', 'Second retained body.')
  const path = 'project/topics/recovery.md'
  const before = projected(cwd, path)
  expect(docEntryIds(f, cwd, id, path)).toEqual([earlier.id, later.id].sort())

  f.run(cwd, ['archive', earlier.id])
  const shrunk = projected(cwd, path)
  expect(docEntryIds(f, cwd, id, path)).toEqual([later.id])
  expect(shrunk).toContain(later.content)
  expect(shrunk).not.toContain(earlier.content)
  expect(shrunk.length).toBeLessThan(before.length)
  expect(documents(cwd)).toEqual([path])

  const third = addPitfall('Archive three', 'Third retained body.')
  const diskPath = join(cwd, '.memory', path)
  const managed = projected(cwd, path)
  const edited = `${managed}\nA handwritten annotation.\n`
  chmodSync(diskPath, 0o644)
  writeFileSync(diskPath, edited)
  const archive = f.run(cwd, ['archive', later.id])
  expect(projected(cwd, path)).toBe(edited)
  expect(archive.stderr).toContain(path)
  expect(f.db((db) => db.prepare('SELECT status FROM projection_state').get())).toMatchObject({
    status: 'conflict',
  })

  // Restoring the managed contents permits the next sync to apply the archive.
  writeFileSync(diskPath, managed)
  f.run(cwd, ['sync'])
  expect(docEntryIds(f, cwd, id, path)).toEqual([third.id])
  f.run(cwd, ['archive', third.id])
  expect(existsSync(diskPath)).toBe(false)
  expect(documents(cwd)).toEqual([])
})

test('A55 machine isolation takes effect before local document membership and index counts', async () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  f.run(cwd, ['group', 'create', 'platform'])
  f.run(cwd, ['group', 'add', 'platform', '--project', 'project'])
  const portable = f.add(cwd, 'Portable rule', 'A portable example.', '--category', 'conventions')
  const own = f.add(
    cwd,
    'Own local rule',
    'Machine A marker.',
    '--category',
    'conventions',
    '--locality',
    'machine',
  )
  const indexA = projected(cwd, 'index.md')
  expect(indexA).toMatch(/`local\/project\.md`.*1 条（Own local rule）/)
  expect(indexA).not.toMatch(/Machine A marker|taxonomy-machine-a/)
  const localA = projected(cwd, 'local/project.md')
  const pathsA = documents(cwd)
  expect(pathsA).toEqual(['groups/platform/members.md', 'local/project.md', 'project/conventions.md'])
  expect(docEntryIds(f, cwd, id, 'local/project.md')).toEqual([own.id])

  const other = ['Remote project marker.', 'Remote group marker.'].map(
    (text, i) =>
      JSON.parse(
        f.run(
          cwd,
          [
            'add',
            '--title',
            text,
            '--content',
            text,
            '--category',
            'conventions',
            '--locality',
            'machine',
            ...(i === 1 ? ['--group', 'platform', '--topic', 'Private Platform'] : []),
          ],
          machineB,
        ).stdout,
      ) as Memory,
  )
  expect(documents(cwd)).toEqual([
    'groups/platform/members.md',
    'local/groups/platform.md',
    'local/project.md',
    'project/conventions.md',
  ])
  expect(docEntryIds(f, cwd, id, 'local/project.md', machineB)).toEqual([other[0].id])
  expect(docEntryIds(f, cwd, id, 'local/groups/platform.md', machineB)).toEqual([other[1].id])
  expect(docEntryIds(f, cwd, id, 'project/conventions.md', machineB)).toEqual([portable.id])
  const indexB = projected(cwd, 'index.md')
  expect(indexB).toContain('Remote project marker.')
  expect(indexB).toContain('Remote group marker.')
  expect(indexB).not.toMatch(/Own local rule|Machine A marker|taxonomy-machine-b/)
  const injectedB = f.run(cwd, ['inject', '--cwd', cwd], machineB).stdout
  expect(injectedB).toContain('Portable rule')
  expect(injectedB).not.toMatch(/Own local rule|Remote (?:project|group) marker/)
  await f.withMcp(
    cwd,
    async (client) => {
      expect(await mcp(client, 'memory_context', {})).toMatchObject({
        categories: { conventions: 3 },
        topics: [expect.stringContaining('Private Platform')],
        scope_taxonomy: expect.arrayContaining([
          expect.objectContaining({
            scope_type: 'group',
            categories: expect.objectContaining({ conventions: 1 }),
          }),
        ]),
      })
    },
    machineB,
  )
  f.run(cwd, ['sync'], machineA)
  expect(documents(cwd)).toEqual(pathsA)
  expect(projected(cwd, 'local/project.md')).toBe(localA)
  expect(projected(cwd, 'index.md')).toBe(indexA)
  const injectedA = f.run(cwd, ['inject', '--cwd', cwd]).stdout
  expect(injectedA).toContain('Portable rule')
  expect(injectedA).not.toMatch(/Own local rule|Remote/)
  await f.withMcp(cwd, async (client) => {
    expect(await mcp(client, 'memory_context', {})).toMatchObject({
      categories: { conventions: 2 },
      topics: [],
      scope_taxonomy: [{ scope_type: 'project', categories: { conventions: 2 } }],
    })
  })
})

type NavigationSeed = {
  title: string
  category?: string
  topic?: string
  machine?: string
  summary?: string
}

function seedNavigation(f: ReturnType<typeof fixture>, projectId: string, rows: NavigationSeed[]) {
  f.db((db) => {
    const insert = db.prepare(`INSERT INTO memories
      (id, scope_type, scope_id, tier, category, topic, title, summary, content, search_text,
       content_hash, fingerprint, locality, machine_id, created_at, updated_at)
      VALUES (?, 'project', ?, 'core', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    for (const [i, row] of rows.entries()) {
      const id = `navigation-${String(i).padStart(3, '0')}`
      insert.run(id, projectId, row.category ?? 'architecture', row.topic ?? null, row.title, row.summary ?? '',
        `Unlisted body ${id}`, row.title, id, id, row.machine ? 'machine' : 'portable', row.machine ?? null, at, at)
    }
    db.exec("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'memory_revision'")
  }, false)
}

const indexPaths = (index: string) => [...index.matchAll(/^- `([^`]+\.md)`(?: — |$)/gm)].map((match) => match[1])
const navigationLine = (index: string, path: string) => index.split('\n').find((line) => line.startsWith(`- \`${path}\``)) ?? ''

test('v9 projects all 14 paths and prefers the eighth local entry as a category representative', () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const group = f.json<{ id: string }>(cwd, 'group', 'create', 'Platform', '--description', 'Owns shared contracts')
  f.run(cwd, ['group', 'add', group.id, '--project', id])
  const portable = [
    ...categoryIds.flatMap((category) => Array.from({ length: 4 }, (_, i) => ({ title: `${category} ${i}`, category }))),
    ...Array.from({ length: 23 }, (_, i) => ({ title: `Topic entry ${i}`, topic: `feature-${i % 5}` })),
  ]
  const local = ['architecture', 'architecture', 'architecture', 'architecture', 'conventions', 'conventions',
    'conventions', 'pitfalls', 'preferences', 'preferences'].map((category, i) => ({
    title: category === 'pitfalls' ? 'Local pitfall' : `Local ${i + 1}`, category, machine: machineA, summary: `Private summary ${i}`,
  }))
  seedNavigation(f, id, [...portable, ...local])
  f.run(cwd, ['sync'])
  const index = projected(cwd, 'index.md')
  const localMd = projected(cwd, 'local/project.md')
  expect(localMd).not.toContain('<!-- ghostmem:id=')
  expect(f.build(cwd, id).find((doc) => doc.path === 'local/project.md')?.entries[7]?.id).toBe('navigation-058')
  expect(index).toContain('14 份文档 · 61 条核心记忆')
  expect(indexPaths(index).sort()).toEqual(documents(cwd))
  expect(indexPaths(index)).toHaveLength(14)
  expect(navigationLine(index, 'local/project.md')).toMatch(/10 条（Local 1、Local 5、Local pitfall、Local 9/)
  expect(index).not.toMatch(/Private summary|Unlisted body|taxonomy-machine-a/)
  const { ctx, identity } = f.indexContext(cwd, id)
  const render = () => f.db((db) => buildDocuments(db, ctx, identity, { purpose: 'projection' })[0].content)
  const first = render(), second = render()
  expect(Buffer.from(first)).toEqual(Buffer.from(second))
  expect(first).toBe(index)
  const { files } = JSON.parse(projected(cwd, '.manifest.json'))
  expect(hash(Buffer.from(first))).toBe(hash(Buffer.from(second)))
  expect(files['.memory/index.md']).toBe(hash(Buffer.from(first)))
  const constrained = f.db((db) => buildDocuments(db, ctx, identity, { purpose: 'projection', maxBytes: 1900 })[0].content)
  expect(Buffer.byteLength(constrained)).toBeLessThanOrEqual(1900)
  expect(indexPaths(constrained).sort()).toEqual(documents(cwd))
  expect(navigationLine(constrained, 'local/project.md')).toContain('Local pitfall')
})

test('v9 reserves the group topology and shares tight title space with the last document', () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const member = f.repo('other-member')
  const group = f.json<{ id: string }>(cwd, 'group', 'create', 'Platform', '--description', 'Shared runtime')
  f.run(cwd, ['group', 'add', group.id, '--project', id])
  f.run(member.cwd, ['group', 'add', group.id, '--project', member.id])
  const longTitle = '🙂中*_[\\]'.repeat(8)
  seedNavigation(f, id, [
    ...Array.from({ length: 20 }, (_, i) => ({ title: i ? `${i} ${longTitle}` : '🙂First document title [*]', topic: 'aaa', summary: 'Short summary' })),
    { title: 'First topic convention', topic: 'aaa', category: 'conventions' },
    { title: 'Last doc cue', topic: 'zzz', summary: 'Short final summary' },
    { title: ' LAST   DOC CUE ', topic: 'zzz', category: 'conventions' },
  ])
  const { ctx, identity } = f.indexContext(cwd, id)
  const render = (maxBytes: number, maxLines?: number) => f.db((db) => buildDocuments(db, ctx, identity, { purpose: 'projection', maxBytes, maxLines })[0].content)
  const baseline = render(6000)
  const topology = (index: string) => index.split('## 分组成员关系\n')[1]?.split('\n\n')[0]
  expect(topology(baseline)).toMatch(/Shared runtime[\s\S]*other-member/)
  const tight = render(690, 120)
  expect(Buffer.byteLength(tight)).toBeLessThanOrEqual(690)
  expect(indexPaths(tight)).toEqual(indexPaths(baseline))
  expect(topology(tight)?.trimEnd()).toBe(topology(baseline).trimEnd())
  expect(navigationLine(tight, 'project/topics/aaa.md')).toMatch(/（.+…）$/u)
  expect(navigationLine(tight, 'project/topics/zzz.md')).toMatch(/2 条（Last doc cue）$/)
  expect(navigationLine(tight, 'groups/platform/members.md')).not.toMatch(/（.*）/)
  const longHint = navigationLine(baseline, 'project/topics/aaa.md').split('（')[1].split('、')[2]
  expect(longHint).toContain('🙂')
  expect(Buffer.byteLength(longHint)).toBeLessThanOrEqual(96)
  expect(longHint).not.toMatch(/�|(?<!\\)\\…$/u)
  f.db((db) => {
    for (let maxBytes = 500; maxBytes <= 690; maxBytes++) {
      expect(Buffer.byteLength(buildDocuments(db, ctx, identity, { purpose: 'projection', maxBytes })[0].content), `budget ${maxBytes}`).toBeLessThanOrEqual(maxBytes)
    }
  })
  const pathsOnly = render(190, 5)
  expect(indexPaths(pathsOnly)).toEqual(indexPaths(baseline))
  expect(pathsOnly).not.toContain(' — ')
  const small = render(190, 4)
  expect(indexPaths(small)).toHaveLength(1)
  expect(indexPaths(small)[0]).toBe('groups/platform/members.md')
  expect(small).toContain('另有 2 份文档未列出，完整目录请查看投影目录。')
})

test('v9 injection budgets the complete UTF-8 index before adding the fence', () => {
  const f = fixture()
  const { cwd, id } = f.repo()
  const topics = Array.from({ length: 49 }, (_, i) => `topic-${String(i).padStart(2, '0')}-${'q'.repeat(32)}`)
  seedNavigation(f, id, topics.map((topic) => ({ title: `规则 ${topic}`, topic })))
  const { ctx, identity } = f.indexContext(cwd, id)
  const normal = f.db((db) => renderIndex(db, ctx, identity))
  expect(normal).toContain('.memory/index.md')
  const wrapped = f.run(cwd, ['inject']).stdout
  expect(Buffer.byteLength(wrapped)).toBeLessThanOrEqual(5700)
  expect(wrapped).toMatch(/<\/ghostmem_context>$/)
  expect(indexPaths(wrapped)).toEqual([])
  expect(wrapped).not.toContain('份文档未列出')
})

function expectIndexBudget(index: string) {
  expect(index.replace(/\n$/, '').split('\n').length).toBeLessThanOrEqual(200)
  expect(Buffer.byteLength(index, 'utf8')).toBeLessThanOrEqual(12288)
}

test.each(['many short topics', 'Chinese topics and machine-local entries'])(
  'A56 index meets both budgets with %s, including a project linked mcp-only',
  async (workload) => {
    const f = fixture()
    const { cwd, id } = f.repo()
    const mcpOnly = f.repo('api-only', 'mcp-only')
    const chinese = workload.startsWith('Chinese')
    const topics = Array.from({ length: 160 }, (_, i) => {
      const suffix = String(i + 1).padStart(3, '0')
      const topic = chinese ? `${'支付结算及对账规则'.repeat(5)} 🙂 [_*] ${suffix}` : `note-${suffix}`
      const title = chinese ? `${'跨区域支付对账🙂[<*`\\]'.repeat(8)} ${suffix}` : `Short ${suffix}`
      return { topic, title }
    })
    const local = Array.from(
      { length: 40 },
      (_, i) => `机器内部专用资料${'对账流程'.repeat(16)} ${i + 1}`,
    )
    // Populate high-volume inputs once, then publish via the same CLI sync used for real writes.
    f.db((db) => {
      const insert = db.prepare(`INSERT INTO memories
        (id, scope_type, scope_id, tier, category, topic, title, content, search_text,
         content_hash, fingerprint, locality, machine_id, created_at, updated_at)
        VALUES (?, 'project', ?, 'core', 'overview', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const project of [id, mcpOnly.id]) {
        for (const { topic, title } of topics) {
          const key = uuid()
          insert.run(
            key,
            project,
            topic,
            title,
            title,
            `${topic} ${title}`,
            key,
            key,
            'portable',
            null,
            at,
            at,
          )
        }
        if (chinese)
          for (const title of local) {
            const key = uuid()
            insert.run(
              key,
              project,
              null,
              title,
              title,
              title,
              key,
              key,
              'machine',
              machineA,
              at,
              at,
            )
          }
      }
      db.exec("UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'memory_revision'")
    }, false)
    f.run(cwd, ['sync'])
    expect(documents(cwd).filter((path) => path.startsWith('project/topics/'))).toHaveLength(
      topics.length,
    )
    const index = projected(cwd, 'index.md')
    expect(index).toContain('project/topics/')
    expectIndexBudget(index)
    const listed = indexPaths(index)
    const actual = documents(cwd)
    if (listed.length < actual.length)
      expect(index).toContain(`另有 ${actual.length - listed.length} 份文档未列出，完整目录请查看投影目录。`)
    expect(listed.length).toBeGreaterThan(0)
    expect(listed.every((path) => actual.includes(path))).toBe(true)
    expect(index.split('\n').filter((line) => line.startsWith('- `'))).toHaveLength(listed.length)
    expect(index).not.toMatch(/�|\\$/mu)
    if (chinese) {
      expect(docEntryIds(f, cwd, id, 'local/project.md')).toHaveLength(local.length)
      expect(index).not.toContain('机器内部专用资料')
    }
    expect(existsSync(join(mcpOnly.cwd, '.memory'))).toBe(false)
    const virtualIndex = f.build(mcpOnly.cwd, mcpOnly.id).find(({ path }) => path === 'index.md')!
    expect(virtualIndex.content).toContain('MCP-only 模式：当前项目不生成本地记忆文档，请通过 MCP 工具读写与检索记忆。')
    expect(virtualIndex.content).not.toMatch(/memory_search|memory_save|memory_update|提议修改/)
    expect(virtualIndex.content).not.toContain('project/topics/')
    expectIndexBudget(virtualIndex.content)
    const injected = f.run(mcpOnly.cwd, ['inject', '--cwd', mcpOnly.cwd]).stdout
    expect(injected).toContain('api-only')
    expect(injected).not.toContain('project/topics/')
    expectIndexBudget(injected)
    await f.withMcp(mcpOnly.cwd, async (client) => {
      expect(await mcp(client, 'memory_search', { query: '', limit: 1 })).toMatchObject([{ document_path: null }])
    })
    expect(existsSync(join(mcpOnly.cwd, '.memory'))).toBe(false)
  },
)
