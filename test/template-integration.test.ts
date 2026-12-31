import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, expect, test } from 'vitest'

const entry = resolve('dist/cli.js')
const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }) })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-templates-')))
  roots.push(root)
  const home = join(root, 'state')
  mkdirSync(home)
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: root, GHOSTMEM_HOME: home, GHOSTMEM_MACHINE_ID: 'templates-machine' }
  delete env.GHOSTMEM_CWD
  delete env.GHOSTMEM_PROJECT
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [entry, ...args], { cwd, env, encoding: 'utf8', timeout: 15_000 })
  const text = (cwd: string, ...args: string[]) => {
    const result = run(cwd, ...args)
    expect(result.error).toBeUndefined()
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  const cli = (cwd: string, ...args: string[]) => JSON.parse(text(cwd, ...args))
  return { root, home, env, run, text, cli, dbFile: join(home, 'memory.db') }
}

async function mcpCall(client: Client, name: string, args: Record<string, unknown>) {
  const response = await client.callTool({ name, arguments: args })
  const item = (response.content as { text: string }[])[0]
  return response.isError ? { error: item.text } : JSON.parse(item.text)
}

test('A44 template references update live for all owners with isolated MCP and portable export', async () => {
  const f = fixture()
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: f.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  const projects = Object.fromEntries(['direct', 'grouped', 'global', 'isolated'].map((name) => {
    const cwd = join(f.root, name)
    mkdirSync(cwd)
    git(cwd, 'init', '--quiet')
    const { id } = f.cli(cwd, 'link', '.')
    return [name, { cwd, id }]
  }))
  const { direct, grouped, global, isolated } = projects
  const cli = (...args: string[]) => f.cli(f.root, ...args)
  cli('config', 'set', 'projection.inline_doc_max_entries', '0')
  cli('group', 'create', 'platform')
  cli('group', 'add', 'platform', '--project', 'grouped')
  const [{ installed: [frontend] }, { installed: [api] }] = ['frontend', 'api-design'].map((slug) => cli('template', 'install', slug).result)
  expect(cli('template', 'install', 'frontend').result).toMatchObject({ installed: [], skipped: [{ id: frontend.id }] })
  cli('template', 'attach', 'frontend', '--project', direct.id)
  cli('template', 'attach', 'frontend', '--group', 'platform')
  cli('template', 'attach', 'frontend', '--global')
  cli('template', 'attach', 'api-design', '--group', 'platform')
  const row = cli('add', '--template', frontend.id, '--title', 'Shared initial', '--content', 'Shared initial content')
  const local = cli('add', '--template', 'frontend', '--title', 'Machine template', '--content', 'Local template detail', '--locality', 'machine')
  expect(row).toMatchObject({ tier: 'core', locality: 'portable', scope_type: 'template' })
  expect(f.run(f.root, 'add', '--template', frontend.id, '--title', 'bad', '--content', 'bad', '--tier', 'episodic').stderr).toMatch(/denied/)
  const aggregate = (cwd: string, relative: string) => join(cwd, '.memory', ...relative.split('/'))
  const projectDoc = (cwd: string) => aggregate(cwd, 'project/conventions.md')
  const localProjectDoc = (cwd: string) => aggregate(cwd, 'local/project.md')
  const groupDoc = (cwd: string, slug = 'platform') => aggregate(cwd, `groups/${slug}/conventions.md`)
  const localGroupDoc = (cwd: string, slug = 'platform') => aggregate(cwd, `local/groups/${slug}.md`)
  const connect = async (cwd: string) => {
    const client = new Client({ name: 'template-test', version: '1' })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp', '--cwd', cwd], cwd, env: f.env as Record<string, string> }))
    return client
  }
  const clients: Client[] = []
  try {
    for (const { cwd } of [direct, grouped, global, isolated]) clients.push(await connect(cwd))
    const revision = cli('update', row.id, '--title', 'RevisionAnchor', '--content', 'Shared revised content')
    for (const [i, { cwd }] of [direct, grouped, global, isolated].entries()) {
      const embedded = i === 1 ? groupDoc(cwd) : i === 0 ? projectDoc(cwd) : aggregate(cwd, 'global/conventions.md')
      const localEmbedded = i === 1 ? localGroupDoc(cwd) : i === 0 ? localProjectDoc(cwd) : aggregate(cwd, 'local/global.md')
      expect(existsSync(join(cwd, '.memory', 'templates'))).toBe(false)
      expect(existsSync(embedded)).toBe(true)
      expect(readFileSync(embedded, 'utf8')).toContain('Shared revised content')
      expect(readFileSync(embedded, 'utf8')).not.toContain('Shared initial')
      if (i === 1) {
        expect(existsSync(projectDoc(cwd))).toBe(false)
        expect(existsSync(localProjectDoc(cwd))).toBe(false)
      } else {
        expect(existsSync(groupDoc(cwd))).toBe(false)
      }
      expect(readFileSync(localEmbedded, 'utf8')).toContain('Local template detail')
      expect(f.text(cwd, 'inject')).toContain('Shared revised content')
      expect(f.cli(cwd, 'search', 'RevisionAnchor')).toMatchObject([{ id: revision.id }])
      expect(await mcpCall(clients[i], 'memory_search', { query: 'RevisionAnchor', scopes: ['template'] })).toMatchObject([{ id: revision.id }])
      expect(await mcpCall(clients[i], 'memory_read', { ids: [revision.id] })).toMatchObject([{ id: revision.id, scope_type: 'template' }])
      expect(git(cwd, 'status', '--porcelain', '-uall')).toBe('')
    }
    const apiRow = f.cli(grouped.cwd, 'search', '统一响应与错误码', '--scopes', 'template')[0]
    expect(apiRow.scope_id).toBe(api.id)
    expect(await mcpCall(clients[0], 'memory_read', { ids: [apiRow.id] })).toMatchObject({ error: expect.stringMatching(/denied/) })
    expect(await mcpCall(clients[0], 'memory_save', { scope_type: 'template', scope_id: frontend.id, tier: 'core', category: 'conventions', title: 'blocked', content: 'blocked' })).toMatchObject({ error: expect.stringMatching(/denied/) })
    for (const args of [{ id: revision.id, content: 'blocked' }, { id: revision.id, scope_type: 'template' }])
      expect(await mcpCall(clients[0], 'memory_update', args)).toMatchObject({ error: expect.stringMatching(/denied/) })

    cli('config', 'set', 'scopes.allow_global_read', 'false')
    cli('template', 'detach', 'frontend', '--project', direct.id)
    for (const [index, { cwd }] of [[0, direct], [2, global], [3, isolated]] as const) {
      expect(existsSync(join(cwd, '.memory', 'templates'))).toBe(false)
      expect(existsSync(projectDoc(cwd))).toBe(false)
      expect(existsSync(localProjectDoc(cwd))).toBe(false)
      expect(existsSync(aggregate(cwd, 'global/conventions.md'))).toBe(false)
      expect(existsSync(aggregate(cwd, 'local/global.md'))).toBe(false)
      expect(f.cli(cwd, 'search', 'RevisionAnchor')).toEqual([])
      expect(f.text(cwd, 'inject')).not.toContain('RevisionAnchor')
      expect(await mcpCall(clients[index], 'memory_search', { query: 'RevisionAnchor' })).toEqual([])
    }
    expect(readFileSync(groupDoc(grouped.cwd), 'utf8')).toContain('Shared revised content')
    expect(readFileSync(localGroupDoc(grouped.cwd), 'utf8')).toContain('Local template detail')
    expect(await mcpCall(clients[1], 'memory_search', { query: 'RevisionAnchor' })).toMatchObject([{ id: revision.id }])
    cli('template', 'rename', frontend.id, 'Frontend renamed', '--slug', 'web-rules', '--description', 'Live pack')
    expect(readFileSync(groupDoc(grouped.cwd), 'utf8')).toContain('Shared revised content')
    expect(readFileSync(groupDoc(grouped.cwd), 'utf8')).toContain('Frontend renamed')
    expect(readFileSync(localGroupDoc(grouped.cwd), 'utf8')).toContain('Local template detail')
    const exported = f.cli(grouped.cwd, 'export', '--all')
    expect(exported.templates).toEqual(expect.arrayContaining([expect.objectContaining({ id: frontend.id, slug: 'web-rules' }), expect.objectContaining({ id: api.id })]))
    expect(exported.memories).toEqual(expect.arrayContaining([expect.objectContaining({ id: revision.id })]))
    expect(exported.memories.some(({ id }: { id: string }) => id === local.id)).toBe(false)
    cli('template', 'delete', frontend.id)
    expect(existsSync(join(grouped.cwd, '.memory', 'templates'))).toBe(false)
    expect(existsSync(groupDoc(grouped.cwd))).toBe(false)
    expect(existsSync(localGroupDoc(grouped.cwd))).toBe(false)
    expect(f.cli(grouped.cwd, 'search', 'RevisionAnchor')).toEqual([])
    expect(readFileSync(aggregate(grouped.cwd, 'groups/platform/contracts.md'), 'utf8')).toContain('统一响应与错误码')
    expect(git(grouped.cwd, 'status', '--porcelain', '-uall')).toBe('')
    const config = cli('config', 'show')
    expect(config.scopes.templates).toEqual([])
    expect(config.groups[0].templates).toEqual([api.id])
    const db = new DatabaseSync(f.dbFile, { readOnly: true })
    try {
      expect(db.prepare('SELECT archived_at FROM template_identities WHERE id=?').get(frontend.id)?.archived_at).toBeTruthy()
      expect(db.prepare('SELECT status FROM memories WHERE id=?').get(revision.id)?.status).toBe('active')
    } finally { db.close() }
  } finally {
    await Promise.allSettled(clients.map((client) => client.close()))
  }
})
