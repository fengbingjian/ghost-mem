import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, test } from 'vitest'
import { stringify } from 'yaml'
import { hash, uuid } from '../src/util.js'
import { tokenizeForFtsIndex } from '../src/search-text.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const cli = resolve('dist/cli.js')
const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => { for (const fn of cleanups.splice(0).reverse()) await fn() })

interface Ui { child: ChildProcess; port: number; token: string; url: string; stderr: () => string }
function startUiProcess(home: string, allowRoots: string[], extraEnv: Record<string,string> = {}): Promise<Ui> {
  const args = [cli, 'ui', '--port', '0', '--no-open', ...allowRoots.flatMap((root) => ['--allow-root', root])]
  const child = spawn(process.execPath, args, { env: { ...process.env, GHOSTMEM_HOME: home, GHOSTMEM_CWD: '', GHOSTMEM_PROJECT: '', NODE_ENV: 'test', ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] })
  cleanups.push(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((resolve) => child.once('close', resolve)) } })
  let err = ''; child.stderr.on('data', (d) => (err += d))
  return new Promise((resolve, reject) => {
    let out = ''; const timer = setTimeout(() => reject(Error('UI start timeout: ' + err)), 8000)
    child.stdout.on('data', (data) => {
      out += data
      const match = /GhostMem UI: (http:\/\/127\.0\.0\.1:(\d+)\/#token=([^\s]+))/.exec(out)
      if (match) { clearTimeout(timer); resolve({ child, port: Number(match[2]), token: match[3], url: match[1], stderr: () => err }) }
    })
    child.once('exit', (code) => { clearTimeout(timer); reject(Error(`UI exited ${code}: ${err}`)) })
  })
}
function setupUi(options: { git?: boolean; machine?: string; ttl?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ghostmem-ui-')), home = join(root, 'state'), project = join(root, 'project'), logs = join(root, 'logs')
  for (const dir of [home, project, logs]) mkdirSync(dir, { recursive: true })
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const real = realpathSync(project), machine = options.machine ?? uuid()
  writeFileSync(join(home, 'machine.json'), JSON.stringify({ version: 1, machine_id: machine, label: 'ui-machine', created_at: new Date().toISOString() }))
  chmodSync(join(home, 'machine.json'), 0o600)
  writeFileSync(join(home, 'config.yaml'), stringify({ projects: [], groups: [] }))
  const env = { ...process.env, HOME: root, GHOSTMEM_HOME: home, GHOSTMEM_CWD: '', GHOSTMEM_PROJECT: '', NODE_ENV: 'test' }
  if (options.git) {
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', real, ...args], { env, encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    git('init', '-b', 'main')
    const tree = git('write-tree')
    const initial = git('-c', 'user.email=ui@example.com', '-c', 'user.name=UI Test', 'commit-tree', tree, '-m', 'init')
    git('update-ref', 'HEAD', initial)
  }
  const start = (extra: Record<string,string> = {}) => startUiProcess(home, [root], extra)
  return { root, home, project: real, logs, machine, env, start }
}
interface Response { status: number; headers: http.IncomingHttpHeaders; body: string; json: any }
function request(port: number, method: string, path: string, options: { headers?: Record<string,string>; body?: string | Buffer; chunked?: boolean; cookie?: string; auth?: { proof: string; csrf?: string }; host?: string } = {}): Promise<Response> {
  return new Promise((resolve, reject) => {
    const headers: Record<string,string> = { Host: options.host ?? `127.0.0.1:${port}`, ...(options.headers ?? {}) }
    if (options.cookie) headers.Cookie = options.cookie
    if (options.auth) { headers['X-GhostMem-Session'] = options.auth.proof; if (options.auth.csrf) headers['X-GhostMem-CSRF'] = options.auth.csrf }
    const body = options.body === undefined ? undefined : Buffer.from(options.body)
    if (body && !options.chunked) headers['Content-Length'] = String(body.length)
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8'); let json: any; try { json = JSON.parse(text) } catch { /* non-json */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text, json })
      })
    })
    req.on('error', (error) => { if ((error as NodeJS.ErrnoException).code === 'EPIPE') resolve({ status: 413, headers: {}, body: '', json: undefined }); else reject(error) })
    if (body) {
      if (options.chunked) { for (let i = 0; i < body.length; i += 32768) req.write(body.subarray(i, i + 32768)) }
      else req.write(body)
    }
    req.end()
  })
}
function bootstrap(port: number, token: string) {
  return request(port, 'POST', '/api/auth/bootstrap', { headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })
}
interface Auth { cookie: string; proof: string; csrf: string; port: number }
async function auth(ui: Ui): Promise<Auth> {
  const res = await bootstrap(ui.port, ui.token); expect(res.status, res.body).toBe(200)
  const cookie = String(res.headers['set-cookie']).split(';')[0]
  return { cookie, proof: res.json.sessionProof, csrf: res.json.csrfToken, port: ui.port }
}
function api(a: Auth, method: string, path: string, body?: unknown) {
  const mutation = method !== 'GET'
  return request(a.port, method, path, {
    headers: mutation ? { Origin: `http://127.0.0.1:${a.port}`, 'Content-Type': 'application/json' } : {},
    body: mutation ? JSON.stringify(body ?? {}) : undefined,
    auth: { proof: a.proof, csrf: mutation ? a.csrf : undefined }, cookie: a.cookie,
  })
}
function cliRun(env: NodeJS.ProcessEnv, cwd: string, args: string[]) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8', timeout: 20000 }); expect(r.status, r.stderr).toBe(0); return r.stdout
}
function candidate(f: ReturnType<typeof setupUi>, content: string, sessionId = 'ui-session') {
  const path = join(f.logs, `${sessionId}.jsonl`); writeFileSync(path, JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n')
  cliRun(f.env, f.project, ['ingest', path, '--cwd', f.project, '--source', 'claude-code', '--session-id', sessionId])
}

test('A44 template API writes use config hashes and synchronize template memories, references and deletion', async () => {
  const f = setupUi()
  const project = JSON.parse(cliRun(f.env, f.project, ['link', '.', '--mode', 'projection-only']))
  const a = await auth(await f.start())
  const initial = (await api(a, 'GET', '/api/templates')).json
  expect(initial.templates).toEqual([])
  expect(initial.presets.map(({ slug }: { slug: string }) => slug)).toEqual(['frontend', 'backend', 'api-design', 'engineering-basics'])
  const create = await api(a, 'POST', '/api/templates', { name: 'Shared', slug: 'shared', expectedConfigHash: initial.configHash })
  expect(create.status, create.body).toBe(200)
  const id = create.json.result.id
  expect(create.json.projectionConflicts).toEqual([])
  const path = `/api/templates/${id}`
  const attach = { targetType: 'project', targetId: project.id, action: 'attach' }
  expect((await api(a, 'POST', `${path}/reference`, attach)).status).toBe(400)
  expect((await api(a, 'POST', `${path}/reference`, { ...attach, expectedConfigHash: initial.configHash })).status).toBe(409)
  const linked = await api(a, 'POST', `${path}/reference`, { ...attach, expectedConfigHash: create.json.configHash })
  expect(linked.status, linked.body).toBe(200)
  expect(existsSync(join(f.project, '.memory', 'templates'))).toBe(false)
  expect(readFileSync(join(f.project, '.memory', 'index.md'), 'utf8')).not.toContain('templates/')
  const destination = await api(a, 'POST', '/api/memory-taxonomy', { scopeType: 'template', scopeId: id, category: 'overview', title: 'Template API', content: 'Initial' })
  expect(destination.json.paths).toEqual(['.memory/index.md'])
  const memory = await api(a, 'POST', '/api/memories', { scope_type: 'template', scope_id: id, tier: 'core', category: 'overview', title: 'Template API', content: 'Initial' })
  expect(memory.status, memory.body).toBe(200)
  expect(memory.json.memory).toMatchObject({ tier: 'core', locality: 'portable' })
  const memoryPath = `/api/memories/${memory.json.memory.id}`
  const revision = await api(a, 'PATCH', memoryPath, { content: 'Revised', expectedVersion: memory.json.memory.version })
  expect(revision.status, revision.body).toBe(200)
  const aggregate = join(f.project, '.memory', 'index.md')
  expect(readFileSync(aggregate, 'utf8')).toMatch(/> 来自公共模板 · Shared[\s\S]*Revised/)
  expect(existsSync(join(f.project, '.memory', 'project', 'overview.md'))).toBe(false)
  expect((await api(a, 'GET', `/api/memories?projectId=${project.id}&scopeType=template&status=active`)).json.memories).toMatchObject([{ id: revision.json.memory.id }])
  const noTemplateInDefaultList = await api(a, 'GET', '/api/memories')
  expect(noTemplateInDefaultList.status, noTemplateInDefaultList.body).toBe(200)
  expect(noTemplateInDefaultList.json.memories.some((item: any) => item.scope_type === 'template')).toBe(false)
  const overviewCounts = await api(a, 'GET', '/api/overview')
  expect(overviewCounts.status, overviewCounts.body).toBe(200)
  expect(overviewCounts.json.memories).toBe(0)
  const templateList = await api(a, 'GET', '/api/memories?scopeType=template')
  expect(templateList.status, templateList.body).toBe(200)
  expect(templateList.json.memories.every((item: any) => item.scope_type === 'template')).toBe(true)
  expect(templateList.json.memories.some((item: any) => item.id === revision.json.memory.id && item.status === 'active')).toBe(true)
  const client = new Client({ name: 'auto-global-test', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', '--cwd', f.project],
    env: { ...f.env, GHOSTMEM_CWD: '', GHOSTMEM_PROJECT: '' } as Record<string, string>, cwd: f.project,
  })
  await client.connect(transport)
  try {
    const saved = await client.callTool({ name: 'memory_save', arguments: { scope_type: 'global', tier: 'core', category: 'conventions', title: 'Auto global candidate', content: 'AUTO_GLOBAL_MARKER', locality: 'portable' } })
    expect(saved.isError).not.toBe(true)
  } finally { await client.close() }
  const autoList = await api(a, 'GET', '/api/memories?origin=auto')
  expect(autoList.status, autoList.body).toBe(200)
  expect(autoList.json.memories.every((item: any) => ['mcp', 'heuristic'].includes(item.source) && ['project', 'group'].includes(item.scope_type))).toBe(true)
  expect(autoList.json.memories.some((item: any) => item.scope_type === 'global' || item.scope_type === 'template')).toBe(false)
  expect((await api(a, 'GET', '/api/memories?origin=auto&scopeType=global')).json.memories).toEqual([])
  expect((await api(a, 'GET', '/api/memories?origin=auto&scopeType=template')).json.memories).toEqual([])
  const changed = await api(a, 'PATCH', path, { slug: 'renamed', description: 'Revised description', expectedConfigHash: linked.json.configHash })
  expect(changed.status, changed.body).toBe(200)
  expect(existsSync(join(f.project, '.memory', 'templates'))).toBe(false)
  expect(readFileSync(aggregate, 'utf8')).toContain('Revised')
  const directory = await api(a, 'GET', '/api/templates')
  expect(directory.json.templates).toMatchObject([{ id, description: 'Revised description', memoryCount: 1, referenceCount: 1 }])
  expect((await api(a, 'DELETE', path, { expectedConfigHash: linked.json.configHash })).status).toBe(409)
  expect((await api(a, 'DELETE', path, { expectedConfigHash: changed.json.configHash })).status).toBe(200)
  expect(existsSync(join(f.project, '.memory', 'templates'))).toBe(false)
  expect(readFileSync(aggregate, 'utf8')).not.toMatch(/Template API|来自公共模板 · Shared|Revised/)
  expect((await api(a, 'GET', '/api/memories?scopeType=template')).json.memories).toEqual([])
  const empty = (await api(a, 'GET', '/api/templates')).json
  expect(empty.projects[0].templates).toEqual([])
  const installed = await api(a, 'POST', '/api/templates', { presets: ['frontend', 'api-design'], expectedConfigHash: empty.configHash })
  expect(installed.status, installed.body).toBe(200)
  expect(installed.json.result.installed.map(({ slug }: { slug: string }) => slug)).toEqual(['frontend', 'api-design'])
})

test('compact preview exposes the indexed entry and predicts the paths of draft creates and edits', async () => {
  const f = setupUi()
  const project = JSON.parse(cliRun(f.env, f.project, ['link', '.', '--mode', 'projection-only', '--projection-dir', '.notes']))
  const a = await auth(await f.start())
  const taxonomy = '/api/memory-taxonomy'
  const scope = { scopeType: 'project', scopeId: project.id, category: 'preferences' }
  const draft = { title: 'Review style', content: 'Include the full review context.' }
  const prediction = (fields: Record<string, unknown>) => api(a, 'POST', taxonomy, { ...scope, ...fields })
  const memoryPath = '/api/memories'
  const save = (fields: typeof draft) => api(a, 'POST', memoryPath, {
    scope_type: 'project', scope_id: project.id, tier: 'core', category: 'preferences', ...fields,
  })
  expect((await prediction({ category: 'ops' })).status).toBe(400)
  expect((await api(a, 'GET', `${taxonomy}?scopeType=project&scopeId=${project.id}&category=ops`)).status).toBe(400)
  expect((await prediction(draft)).json.paths).toEqual(['.notes/index.md'])
  const created = await save(draft)
  expect(created.status, created.body).toBe(200)
  const { id, version } = created.json.memory
  const get = await api(a, 'GET', `/api/projection-preview?projectId=${project.id}`)
  expect(get.status, get.body).toBe(200)
  expect(get.json.root).toBe('.notes')
  const disk = readFileSync(join(f.project, '.notes/index.md'), 'utf8')
  expect(get.json.files).toMatchObject([{ path: 'index.md', title: '核心记忆', count: 1, content: disk, entries: [{ id, ...draft }] }])
  expect((await api(a, 'GET', `/api/projection-preview?projectId=${project.id}`)).json.files[0].content).toBe(disk)
  expect(existsSync(join(f.project, '.notes/project/preferences.md'))).toBe(false)
  expect((await prediction({ ...draft, locality: 'machine' })).json.paths).toEqual(['.notes/local/project.md'])

  const long = { ...draft, content: '完整审查上下文。'.repeat(180) }
  expect((await prediction({ ...long, replacesId: id })).json.paths).toEqual(['.notes/project/preferences.md'])
  const edited = await api(a, 'PATCH', `${memoryPath}/${id}`, { ...long, expectedVersion: version })
  expect(edited.status, edited.body).toBe(200)
  expect(readFileSync(join(f.project, '.notes/project/preferences.md'), 'utf8')).toContain(long.content)
  const revision = edited.json.memory
  expect((await prediction({ ...draft, replacesId: revision.id })).json.paths).toEqual(['.notes/index.md'])
  const shortened = await api(a, 'PATCH', `${memoryPath}/${revision.id}`, { ...draft, expectedVersion: revision.version })
  expect(shortened.status, shortened.body).toBe(200)
  expect(existsSync(join(f.project, '.notes/project/preferences.md'))).toBe(false)

  for (let i = 1; i <= 5; i++) {
    const next = { title: `Another preference ${i}`, content: `Review context number ${i}.` }
    expect((await prediction(next)).json.paths).toEqual(['.notes/index.md'])
    expect((await save(next)).status).toBe(200)
  }
  const seventh = { title: 'Seventh preference', content: 'Triggers a split.' }
  expect((await prediction(seventh)).json.paths).toEqual(['.notes/project/preferences.md'])
  expect((await save(seventh)).status).toBe(200)
  expect(readFileSync(join(f.project, '.notes/project/preferences.md'), 'utf8')).toContain(seventh.content)

  const second = join(f.root, 'second')
  mkdirSync(second)
  cliRun(f.env, second, ['link', '.', '--mode', 'projection-only'])
  const global = { title: 'Global preference', content: 'Shared review context.' }
  expect((await prediction({ ...global, scopeType: 'global', scopeId: 'global' })).json.paths.sort())
    .toEqual(['.memory/index.md', '.notes/index.md'])
  expect((await api(a, 'POST', memoryPath, { ...global, scope_type: 'global', tier: 'core', category: 'preferences' })).status).toBe(200)
  expect(readFileSync(join(second, '.memory/index.md'), 'utf8')).toMatch(/## 全局[\s\S]*Shared review context/)
  expect(readFileSync(join(f.project, '.notes/index.md'), 'utf8')).toContain(global.content)
  expect(readFileSync(join(f.project, '.notes/project/preferences.md'), 'utf8')).not.toContain(global.content)
})

test('A47 projection preview renders project and group virtual .memory file trees without other machines local memories', async () => {
  const f = setupUi()
  const ui = await f.start(); const a = await auth(ui)
  let projects = await api(a, 'GET', '/api/projects'); let configHash = projects.json.configHash
  const linked = await api(a, 'POST', '/api/projects', { path: f.project, mode: 'mcp-only', expectedConfigHash: configHash })
  expect(linked.status, linked.body).toBe(200)
  projects = await api(a, 'GET', '/api/projects'); configHash = projects.json.configHash; const project = projects.json.projects[0]
  expect(project.name).toBeTruthy()
  let grants = await api(a, 'GET', '/api/groups'); configHash = grants.json.configHash
  const createdGroup = await api(a, 'POST', '/api/groups', { name: 'preview team', expectedConfigHash: configHash })
  expect(createdGroup.status, createdGroup.body).toBe(200)
  grants = await api(a, 'GET', '/api/groups'); configHash = grants.json.configHash
  const group = grants.json.groups.find((item: any) => item.name === 'preview team')
  const member = await api(a, 'POST', `/api/groups/${group.id}/membership`, { projectId: project.id, action: 'add', expectedConfigHash: configHash })
  expect(member.status, member.body).toBe(200)
  const templates = await api(a, 'GET', '/api/templates')
  const createdTemplate = await api(a, 'POST', '/api/templates', { name: 'Preview Template', slug: 'preview-template', description: 'preview', expectedConfigHash: templates.json.configHash })
  expect(createdTemplate.status, createdTemplate.body).toBe(200)
  const template = createdTemplate.json.result
  const attached = await api(a, 'POST', `/api/templates/${template.id}/reference`, { targetType: 'group', targetId: group.id, action: 'attach', expectedConfigHash: createdTemplate.json.configHash })
  expect(attached.status, attached.body).toBe(200)
  const groupMemory = await api(a, 'POST', '/api/memories', { scope_type: 'group', scope_id: group.id, tier: 'core', category: 'conventions', title: 'Group preview memory', content: 'GROUP_PREVIEW_BODY', locality: 'portable' })
  expect(groupMemory.status, groupMemory.body).toBe(200)
  const templateMemory = await api(a, 'POST', '/api/memories', { scope_type: 'template', scope_id: template.id, tier: 'core', category: 'conventions', title: 'Template preview memory', content: 'TEMPLATE_PREVIEW_BODY', locality: 'portable' })
  expect(templateMemory.status, templateMemory.body).toBe(200)
  const projectMemory = await api(a, 'POST', '/api/memories', { scope_type: 'project', scope_id: project.id, tier: 'core', category: 'conventions', title: 'Project preview memory', content: 'PROJECT_PREVIEW_BODY', locality: 'portable' })
  expect(projectMemory.status, projectMemory.body).toBe(200)
  const localCurrent = await api(a, 'POST', '/api/memories', { scope_type: 'group', scope_id: group.id, tier: 'core', category: 'conventions', title: 'Current local memory', content: 'CURRENT_LOCAL_BODY', locality: 'machine' })
  expect(localCurrent.status, localCurrent.body).toBe(200)
  const otherLocal = JSON.parse(cliRun({ ...f.env, GHOSTMEM_MACHINE_ID: 'other-machine' }, f.project, ['add', '--group', group.id, '--title', 'Other local memory', '--content', 'OTHER_MACHINE_LOCAL_BODY', '--locality', 'machine']))
  expect(otherLocal).toMatchObject({ scope_type: 'group', scope_id: group.id, locality: 'machine', status: 'active' })

  const projectPreview = await api(a, 'GET', `/api/projection-preview?projectId=${project.id}`)
  expect(projectPreview.status, projectPreview.body).toBe(200)
  expect(projectPreview.json).toMatchObject({ root: '.memory', scopeLabel: project.name })
  const projectFiles = projectPreview.json.files
  expect(projectFiles[0]).toMatchObject({ path: 'index.md', title: '知识地图', count: 0, entries: [] })
  const memberPath = `groups/${group.slug}/members.md`
  const projectGroupFiles = projectFiles.filter((file: any) => file.path.startsWith(`groups/${group.slug}/`))
  expect(projectGroupFiles[0]).toMatchObject({ path: memberPath, count: 1, entries: [], content: expect.stringContaining('（当前项目）') })
  const projectGroupFile = projectGroupFiles[1]
  expect(projectGroupFile).toMatchObject({
    path: `groups/${group.slug}/conventions.md`,
    title: '开发规范',
    count: 2,
    content: expect.stringContaining('GROUP_PREVIEW_BODY'),
    entries: expect.any(Array),
  })
  expect(projectGroupFile.content).toContain('TEMPLATE_PREVIEW_BODY')
  expect(projectGroupFile.entries.map((entry: any) => entry.id).sort()).toEqual([groupMemory.json.memory.id, templateMemory.json.memory.id].sort())
  const projectFile = projectFiles.find((file: any) => file.path === 'project/conventions.md')
  expect(projectFile).toMatchObject({
    path: 'project/conventions.md',
    title: '开发规范',
    count: 1,
    content: expect.stringContaining('PROJECT_PREVIEW_BODY'),
    entries: expect.any(Array),
  })
  expect(projectFile.content).not.toContain('TEMPLATE_PREVIEW_BODY')
  expect(projectFile.entries.map((entry: any) => entry.id)).toEqual([projectMemory.json.memory.id])
  expect(projectFiles.find((file: any) => file.path === `local/groups/${group.slug}.md`))
    .toMatchObject({
      title: 'preview team · 本机记忆',
      count: 1,
      content: expect.stringContaining('CURRENT_LOCAL_BODY'),
      entries: expect.any(Array),
    })
  expect(projectFiles.some((file: any) => file.path.includes(otherLocal.id))).toBe(false)
  expect(projectFiles.some((file: any) => file.path.startsWith('templates/'))).toBe(false)
  expect(JSON.stringify(projectFiles)).not.toContain('OTHER_MACHINE_LOCAL_BODY')
  expect(projectFiles.every((file: any) => file.path !== '.manifest.json' && file.path.endsWith('.md'))).toBe(true)

  const groupPreview = await api(a, 'GET', `/api/projection-preview?groupId=${group.id}`)
  expect(groupPreview.status, groupPreview.body).toBe(200)
  expect(groupPreview.json).toMatchObject({ root: '.memory', scopeLabel: 'preview team' })
  const groupFiles = groupPreview.json.files
  expect(groupFiles[0]).toMatchObject({ path: 'index.md', title: '知识地图', count: 0, entries: [], content: expect.stringContaining('preview team') })
  expect(groupFiles[1]).toMatchObject({ path: memberPath, count: 1, entries: [] })
  expect(groupFiles[1].content).not.toContain('（当前项目）')
  const groupFile = groupFiles[2]
  expect(groupFile).toMatchObject({
    path: `groups/${group.slug}/conventions.md`,
    title: '开发规范',
    count: 2,
    content: expect.stringContaining('GROUP_PREVIEW_BODY'),
    entries: expect.any(Array),
  })
  expect(groupFile.content).toContain('TEMPLATE_PREVIEW_BODY')
  expect(groupFile.entries.map((entry: any) => entry.id).sort()).toEqual([groupMemory.json.memory.id, templateMemory.json.memory.id].sort())
  expect(groupFiles.some((file: any) => file.path === 'project/conventions.md')).toBe(false)
  expect(JSON.stringify(groupFiles)).not.toContain('PROJECT_PREVIEW_BODY')
  expect(groupFiles.find((file: any) => file.path === `local/groups/${group.slug}.md`))
    .toMatchObject({
      title: 'preview team · 本机记忆',
      count: 1,
      content: expect.stringContaining('CURRENT_LOCAL_BODY'),
      entries: expect.any(Array),
    })
  expect(groupFiles.some((file: any) => file.path.includes(otherLocal.id))).toBe(false)
  expect(groupFiles.some((file: any) => file.path.startsWith('templates/'))).toBe(false)
  expect(JSON.stringify(groupFiles)).not.toContain('OTHER_MACHINE_LOCAL_BODY')
  expect(groupFiles.every((file: any) => file.path.endsWith('.md'))).toBe(true)
  expect((await api(a, 'GET', '/api/projection-preview')).status).toBe(400)
  expect((await api(a, 'GET', '/api/projection-preview?projectId=missing')).status).toBe(404)
  expect((await api(a, 'GET', '/api/projection-preview?groupId=missing')).status).toBe(404)
}, 30_000)

test('A31/A37 UI auth, bootstrap concurrency, headers, Host/Origin/CSRF, read-only overview, XSS and negative security', async () => {
  const f = setupUi()
  const ui = await f.start()
  expect(existsSync(join(f.home, 'coordination.db'))).toBe(false)
  const base = await request(ui.port, 'GET', '/')
  expect(base.status).toBe(200); expect(base.headers['content-security-policy']).toContain("form-action 'none'"); expect(base.headers['content-security-policy']).toContain("frame-ancestors 'none'"); expect(base.headers['x-content-type-options']).toBe('nosniff'); expect(base.headers['referrer-policy']).toBe('no-referrer')
  expect((await request(ui.port, 'GET', '/', { host: `evil:${ui.port}` })).status).toBe(403)
  expect((await request(ui.port, 'GET', '/api/overview', { host: 'localhost:37777' })).status).toBe(403)
  expect((await request(ui.port, 'POST', '/api/auth/bootstrap', { headers: { Origin: 'http://evil.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ token: ui.token }) })).status).toBe(403)
  expect((await request(ui.port, 'POST', '/api/auth/bootstrap', { headers: { Origin: `http://127.0.0.1:${ui.port}`, 'Content-Type': 'text/plain' }, body: JSON.stringify({ token: ui.token }) })).status).toBe(415)
  expect((await request(ui.port, 'GET', '/api/overview')).status).toBe(401)
  const exchanges = await Promise.all([bootstrap(ui.port, ui.token), bootstrap(ui.port, ui.token)])
  expect(exchanges.map((r) => r.status).sort()).toEqual([200, 401])
  const won = exchanges.find((r) => r.status === 200)!
  const a: Auth = { cookie: String(won.headers['set-cookie']).split(';')[0], proof: won.json.sessionProof, csrf: won.json.csrfToken, port: ui.port }
  expect(String(won.headers['set-cookie'])).toContain(`ghostmem_sid_`); expect(String(won.headers['set-cookie'])).toContain('HttpOnly'); expect(String(won.headers['set-cookie'])).toContain('SameSite=Strict')
  const overview = await api(a, 'GET', '/api/overview'); expect(overview.status).toBe(200); expect(overview.headers['cache-control']).toBe('no-store'); expect(overview.headers['access-control-allow-origin']).toBeUndefined()
  expect(existsSync(join(f.home, 'coordination.db'))).toBe(false)
  expect((await request(ui.port, 'GET', '/api/session', { cookie: a.cookie })).status).toBe(401)
  expect((await request(ui.port, 'GET', '/api/session', { cookie: a.cookie, auth: { proof: a.proof } })).status).toBe(200)
  expect((await api({ ...a, csrf: 'bad' }, 'POST', '/api/actions/sync')).status).toBe(403)
  expect((await api(a, 'GET', '/api/session')).headers['cache-control']).toBe('no-store')
  const created = await api(a, 'POST', '/api/memories', { scope_type: 'project', scope_id: 'none', tier: 'episodic', category: 'x', title: '<script>alert(1)</script>', content: '<img src=x onerror=alert(1)>' })
  expect(created.status).toBe(400) // no project yet; create through safe path below after linking in A32
  const scripts = await request(ui.port, 'GET', '/app.js'); expect(scripts.body).not.toContain('innerHTML'); expect(scripts.body).toContain('textContent'); expect(scripts.body).toContain('history.replaceState'); expect(scripts.body).toContain('showReauth'); expect(scripts.body).not.toContain('document.cookie')
  // Unauthorized filesystem writes and symlink escape.
  const outside = mkdtempSync(join(tmpdir(), 'ghostmem-outside-')); cleanups.push(() => rmSync(outside, { recursive: true, force: true }))
  const hash0 = hash(readFileSync(join(f.home, 'config.yaml')))
  const projects0 = await api(a, 'GET', '/api/projects'); const h0 = projects0.json.configHash
  expect((await api(a, 'POST', '/api/projects', { path: outside, expectedConfigHash: h0 })).status).toBe(400)
  const link = join(f.root, 'escape'); symlinkSync(outside, link)
  expect((await api(a, 'POST', '/api/projects', { path: link, expectedConfigHash: h0 })).status).toBe(400)
  expect(hash(readFileSync(join(f.home, 'config.yaml')))).toBe(hash0)
  const huge = Buffer.alloc(1024 * 1024 + 10, 65)
  const oversized = await request(ui.port, 'POST', '/api/actions/sync', { chunked: true, body: huge, headers: { Origin: `http://127.0.0.1:${ui.port}`, 'Content-Type': 'application/json' }, cookie: a.cookie, auth: { proof: a.proof, csrf: a.csrf } })
  expect(oversized.status).toBe(413)
  expect((await request(ui.port, 'GET', '/../package.json')).status).toBe(404)
  // Expired token and restart invalidate sessions/tokens.
  const short = setupUi({ ttl: 25 }); const expiredUi = await short.start({ GHOSTMEM_UI_BOOTSTRAP_TTL_MS: '25' })
  await new Promise((resolve) => setTimeout(resolve, 80)); expect((await bootstrap(expiredUi.port, expiredUi.token)).status).toBe(401)
  await ui.child.kill('SIGTERM'); await new Promise((resolve) => ui.child.once('close', resolve))
  const restarted = await f.start()
  expect((await request(restarted.port, 'GET', '/api/session', { cookie: a.cookie, auth: { proof: a.proof } })).status).toBe(401)
  expect((await bootstrap(restarted.port, ui.token)).status).toBe(401)
}, 30_000)

test('search test matches live MCP recall and enforces project, status and machine isolation', async () => {
  const f = setupUi()
  const other = join(f.root, 'other')
  mkdirSync(other)
  const projectId = uuid(), otherId = uuid(), groupId = uuid(), otherGroup = uuid(), remoteMachine = uuid()
  const templateIds = { direct: uuid(), inherited: uuid(), global: uuid(), other: uuid() }
  const templates = Object.entries(templateIds).map(([name, id]) => ({ id, name, slug: name }))
  const groups = [
    { id: groupId, name: 'Platform', slug: 'platform', description: '', templates: [templateIds.inherited] },
    { id: otherGroup, name: 'Private', slug: 'private', description: '', templates: [templateIds.other] },
  ]
  const projects = [
    { id: projectId, name: 'Recall Project', description: '', groups: [groupId], templates: [templateIds.direct], bindings: [{ id: uuid(), path: f.project }] },
    { id: otherId, name: 'Other Project', description: '', groups: [otherGroup], bindings: [{ id: uuid(), path: other }] },
  ]
  const config = { projects, groups, templates, projection: { inline_doc_max_entries: 0 }, scopes: { templates: [templateIds.global], allow_global_read: true } }
  const configFile = join(f.home, 'config.yaml')
  writeFileSync(configFile, stringify(config))
  const ui = await f.start()
  const a = await auth(ui)
  const db = new DatabaseSync(join(f.home, 'memory.db'))
  cleanups.push(() => db.close())
  const time = '2026-01-02T12:00:00.000Z'
  const phrase = 'cx2 模拟器', content = `${phrase}\n${'完整正文和更多内容。'.repeat(34)}`
  const insertMemory = db.prepare(`INSERT INTO memories
    (id,scope_type,scope_id,tier,category,title,content,status,content_hash,fingerprint,search_text,created_at,updated_at,locality,machine_id,topic)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  function memory(title: string, scope: string, owner: string, options: { tier?: string; status?: string; machine?: string; topic?: string; category?: string } = {}) {
    const id = uuid()
    insertMemory.run(id, scope, owner, options.tier ?? 'core', options.category ?? 'conventions', title, content,
      options.status ?? 'active', hash(content), hash(title), tokenizeForFtsIndex(content), time, time,
      options.machine ? 'machine' : 'portable', options.machine ?? null, options.topic ?? null)
    return id
  }
  const topicMemory = memory('Topic memory', 'project', projectId, { topic: 'servers' })
  const localMemory = memory('Local memory', 'project', projectId, { machine: f.machine, category: 'pitfalls' })
  const episode = memory('Episodic memory', 'project', projectId, { tier: 'episodic' })
  const groupMemory = memory('Group memory', 'group', groupId)
  const globalMemory = memory('Global memory', 'global', 'global')
  const direct = memory('Direct template', 'template', templateIds.direct)
  const inherited = memory('Group template', 'template', templateIds.inherited)
  const globalTemplate = memory('Global template', 'template', templateIds.global)
  const privateMemory = memory('Other project', 'project', otherId)
  const privateGroup = memory('Unrelated group', 'group', otherGroup)
  const privateTemplate = memory('Unreferenced template', 'template', templateIds.other)
  memory('Foreign machine', 'project', projectId, { machine: remoteMachine })
  for (const status of ['candidate', 'rejected', 'archived', 'superseded']) memory(status, 'project', projectId, { status })
  const identity = db.prepare('INSERT OR IGNORE INTO project_identities(id,name,created_at) VALUES (?,?,?)')
  for (const project of projects) identity.run(project.id, project.name, time)
  function turn(project: string, machine: string) {
    const session = uuid(), id = uuid()
    db.prepare(`INSERT INTO sessions (id,source_agent,external_session_id,project_id,machine_id,cwd,title,turn_count,started_at,last_event_at)
      VALUES (?,'claude-code',?,?,?,?,?,1,?,?)`).run(session, session, project, machine, f.project, 'Archived recall session', time, time)
    db.prepare(`INSERT INTO session_turns (id,session_id,machine_id,turn_index,role,content,content_hash,search_text,ts)
      VALUES (?,?,?,0,'user',?,?,?,?)`).run(id, session, machine, content, hash(content), tokenizeForFtsIndex(content), time)
    return { id, session }
  }
  const transcript = turn(projectId, f.machine)
  turn(projectId, remoteMachine)
  turn(otherId, f.machine)
  const client = new Client({ name: 'search-test-parity', version: '1' })
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', '--project', projectId], env: f.env as Record<string, string>, cwd: f.project,
  }))
  cleanups.push(() => client.close())
  const before = db.prepare('PRAGMA data_version').get()
  const query = `  ${phrase}  `
  const layers = ['core', 'episodic', 'transcript']
  async function search(params: Record<string, string> = {}) {
    const response = await api(a, 'GET', `/api/search-test?${new URLSearchParams({ projectId, query, layers: layers.join(','), ...params })}`)
    expect(response.status, response.body).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
    return response.json
  }
  const ids = (result: { results: { id: string }[] }) => result.results.map(({ id }) => id).sort()
  const hits = [topicMemory, localMemory, episode, groupMemory, globalMemory, direct, inherited, globalTemplate, transcript.id]
  const data = await search()
  expect(data).toMatchObject({
    query, ftsQuery: '"cx2" AND "模拟" AND "拟器"', mode: 'project_mcp', total: hits.length,
    params: { layers, scopes: [], category: null, topic: null, compact: false, limit: 20 },
    context: { project: { id: projectId, name: 'Recall Project' }, groups: [{ id: groupId, name: 'Platform', slug: 'platform' }],
      templates: templates.slice(0, 3).map(({ id, name }) => ({ id, name })), allowGlobalRead: true, machine: { machine_id: f.machine, label: 'ui-machine' } },
  })
  expect(data.durationMs).toBeGreaterThanOrEqual(0)
  expect(ids(data)).toEqual(hits.sort())
  expect(data.results).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: topicMemory, document_path: 'project/topics/servers.md', content }),
    expect.objectContaining({ id: localMemory, document_path: 'local/project.md', locality: 'machine' }),
    expect.objectContaining({ id: episode, tier: 'episodic', document_path: null }),
    expect.objectContaining({ id: transcript.id, session_id: transcript.session, layer: 'transcript', content }),
  ]))
  const mcp = await client.callTool({ name: 'memory_search', arguments: { query, layers, compact: false, limit: 20 } })
  expect(mcp.isError).not.toBe(true)
  const [{ text }] = mcp.content as { text: string }[]
  const fingerprints = (rows: { id: string; document_path?: string | null; scope_type?: string; tier?: string; layer?: string }[]) =>
    rows.map(({ id, document_path, scope_type, tier, layer }) => ({ id, document_path, scope_type, tier, layer }))
  expect(fingerprints(data.results)).toEqual(fingerprints(JSON.parse(text)))
  const compact = await search({ layers: 'core,transcript', scopes: 'project', compact: 'true', limit: '3' })
  expect(ids(compact)).toEqual([topicMemory, localMemory, transcript.id].sort())
  for (const row of compact.results) {
    expect(row).not.toHaveProperty('content')
    expect(row.summary).toBe(content.slice(0, 240))
  }
  const byCategory = await search({ category: 'pitfalls' })
  expect(byCategory.params.category).toBe('pitfalls')
  expect(ids(byCategory)).toEqual([localMemory])
  expect(ids(await search({ category: 'conventions', topic: 'servers' }))).toEqual([topicMemory])
  expect(ids(await search({ topic: 'Servers' }))).toEqual([])
  const noTopic = await search({ topic: '', scopes: 'project' })
  expect(noTopic.params.topic).toBe('')
  expect(ids(noTopic)).toEqual([localMemory])
  expect(ids(await search({ topic: '__none__', scopes: 'project' }))).toEqual([localMemory])
  expect(ids(await search({ scopes: 'group,template' }))).toEqual([groupMemory, direct, inherited, globalTemplate].sort())
  expect((await search({ limit: '1' })).results).toEqual(data.results.slice(0, 1))
  const partial = await search({ query: 'cx2 and absentword', category: 'pitfalls' })
  expect(partial).toMatchObject({ ftsQuery: '"cx2" OR "absentword"', params: { match: 'auto' } })
  expect(ids(partial)).toEqual([localMemory])
  expect(await search({ query: 'cx2 and absentword', match: 'strict' })).toMatchObject({
    ftsQuery: '"cx2" AND "and" AND "absentword"', total: 0,
  })
  expect(await search({ query: 'cx2 absentword' })).toMatchObject({ ftsQuery: '"cx2" AND "absentword"', total: 0 })
  expect(await search({ query: '模拟器cx2 异常' })).toMatchObject({
    ftsQuery: '("模拟 拟器" AND "cx2") OR "异常"', total: hits.length,
  })
  const task = await search({ query: '请帮我检查 v1.2.3 模拟器', match: 'task', layers: 'transcript' })
  expect(task).toMatchObject({ params: { match: 'task' }, total: 1 })
  expect(task.ftsQuery).toContain('"模拟" OR "拟器"')
  expect(ids(task)).toEqual([transcript.id])
  expect(await search({ query: 'the and', match: 'task' })).toMatchObject({ ftsQuery: '', total: 0 })
  expect(await search({ query: '…' })).toMatchObject({ ftsQuery: '', total: 0 })
  expect(await search({ query: '' })).toMatchObject({ ftsQuery: '', total: hits.length })
  const all = await search({ projectId: '', scopes: '' })
  expect(all).toMatchObject({ mode: 'workspace_all', context: { project: null, allowGlobalRead: true } })
  expect(ids(all)).toEqual([...hits.filter((id) => id !== transcript.id), privateMemory, privateGroup, privateTemplate].sort())
  expect(db.prepare('PRAGMA data_version').get()).toEqual(before)
  expect(readFileSync(configFile, 'utf8')).toBe(stringify(config))
  expect(existsSync(join(f.project, '.memory'))).toBe(false)

  config.scopes.allow_global_read = false
  writeFileSync(configFile, stringify(config))
  const restricted = await search()
  expect(restricted.context.allowGlobalRead).toBe(false)
  expect(restricted.context.templates.map(({ id }: { id: string }) => id)).toEqual([templateIds.direct, templateIds.inherited])
  expect(ids(restricted)).toEqual(hits.filter((id) => id !== globalMemory && id !== globalTemplate).sort())
  expect(ids(await search({ projectId: '', scopes: 'global' }))).toEqual([globalMemory])
})

test('search test validates filters and reuses dashboard request security', async () => {
  const f = setupUi()
  const ui = await f.start()
  const path = '/api/search-test'
  expect((await request(ui.port, 'GET', path)).status).toBe(401)
  const a = await auth(ui)
  expect((await request(ui.port, 'GET', path, { cookie: a.cookie })).status).toBe(401)
  const proof = { cookie: a.cookie, auth: { proof: a.proof } }
  expect((await request(ui.port, 'GET', path, { ...proof, host: `localhost:${ui.port}` })).status).toBe(403)
  expect((await request(ui.port, 'GET', path, { ...proof, headers: { Origin: 'http://example.invalid' } })).status).toBe(403)
  expect((await request(ui.port, 'GET', path, { ...proof, headers: { Origin: `http://127.0.0.1:${ui.port}` } })).status).toBe(200)
  expect((await api(a, 'POST', path)).status).toBe(405)
  expect((await api(a, 'GET', `${path}?projectId=${uuid()}`))).toMatchObject({ status: 404, json: { error: 'Project not found' } })
  for (const param of ['layers=', 'layers=core,L4', 'layers=core,', 'scopes=project,', 'scopes=machine', 'category=', 'category=bogus', 'topic=a%2Fb', 'compact=', 'compact=0', 'match=', 'match=bogus', 'limit=', 'limit=0', 'limit=101', 'limit=1.2', 'limit=1e1', 'limit=5x']) {
    expect((await api(a, 'GET', `${path}?${param}`)).status, param).toBe(400)
  }
  expect((await api(a, 'GET', path)).json).toMatchObject({ query: '', mode: 'workspace_all', total: 0, results: [],
    params: { layers: ['core', 'episodic'], scopes: [], compact: false, limit: 20 } })
  const [js, css] = await Promise.all(['/app.js', '/app.css'].map((asset) => request(ui.port, 'GET', asset)))
  expect(js).toMatchObject({ status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' } })
  expect(js.body).toContain('/api/search-test')
  expect(js.body).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/)
  expect(css).toMatchObject({ status: 200, headers: { 'content-type': 'text/css; charset=utf-8' } })
})

test('A32 UI end-to-end link/group/memory/review/config/machine/export/sync against live SQLite and Git', async () => {
  const f = setupUi({ git: true })
  cliRun(f.env, f.project, ['config', 'set', 'projection.inline_doc_max_entries', '0'])
  const ui = await f.start(); const a = await auth(ui)
  let projects = await api(a, 'GET', '/api/projects'); let configHash = projects.json.configHash
  const linked = await api(a, 'POST', '/api/projects', { path: f.project, mode: 'full', expectedConfigHash: configHash }); expect(linked.status, linked.body).toBe(200)
  projects = await api(a, 'GET', '/api/projects'); configHash = projects.json.configHash; const project = projects.json.projects[0]; expect(project.bindings[0].projection_dir).toBe('.memory')
  const createdGroup = await api(a, 'POST', '/api/groups', { name: 'team', expectedConfigHash: configHash }); expect(createdGroup.status, createdGroup.body).toBe(200)
  projects = await api(a, 'GET', '/api/projects'); configHash = projects.json.configHash; const groups = await api(a, 'GET', '/api/groups'); const group = groups.json.groups[0]
  const member = await api(a, 'POST', `/api/groups/${group.id}/membership`, { projectId: project.id, action: 'add', expectedConfigHash: configHash }); expect(member.status, member.body).toBe(200)
  const portable = await api(a, 'POST', '/api/memories', { scope_type: 'project', scope_id: project.id, tier: 'core', category: 'conventions', title: 'Portable <script>x</script>', content: 'Portable <b>content</b>', locality: 'portable' }); expect(portable.status, portable.body).toBe(200)
  const machine = await api(a, 'POST', '/api/memories', { scope_type: 'project', scope_id: project.id, tier: 'core', category: 'conventions', title: 'Machine note', content: 'Machine note content', locality: 'machine' }); expect(machine.status, machine.body).toBe(200)
  const m = machine.json.memory; expect(m).toMatchObject({ locality: 'machine', machine_id: f.machine })
  const edited = await api(a, 'PATCH', `/api/memories/${m.id}`, { title: 'Machine note edited', expectedVersion: m.version }); expect(edited.status, edited.body).toBe(200)
  expect(edited.json.memory.version).toBe(2)
  const revised = edited.json.memory; const copied = await api(a, 'POST', `/api/memories/${revised.id}/copy-locality`, { targetLocality: 'portable', expectedVersion: revised.version }); expect(copied.status, copied.body).toBe(200); expect(copied.json.memory).toMatchObject({ locality: 'portable', supersedes_id: null })
  const archived = await api(a, 'DELETE', `/api/memories/${copied.json.memory.id}`, { expectedVersion: copied.json.memory.version }); expect(archived.status, archived.body).toBe(200)
  expect(readFileSync(join(f.project, '.memory/project/conventions.md'), 'utf8')).toContain('Portable')
  const localProject = join(f.project, '.memory/local/project.md')
  expect(existsSync(localProject)).toBe(true)
  expect(readFileSync(localProject, 'utf8')).toContain('Machine note edited')
  candidate(f, 'Always preserve UI candidate evidence')
  const list = await api(a, 'GET', '/api/candidates'); expect(list.status, list.body).toBe(200); expect(list.json.candidates.length).toBe(1); const c = list.json.candidates[0]; expect(c.evidence.length).toBe(1)
  const approved = await api(a, 'POST', `/api/candidates/${c.id}/review`, { action: 'approve', locality: 'portable', expectedVersion: c.version }); expect(approved.status, approved.body).toBe(200); expect(approved.json.candidate).toMatchObject({ locality: 'portable', evidence: [] })
  const memories = await api(a, 'GET', `/api/memories?projectId=${project.id}&query=Portable`); expect(memories.status).toBe(200); expect(memories.json.memories.length).toBeGreaterThan(0)
  const manualOnly = await api(a, 'GET', `/api/memories?projectId=${project.id}&origin=manual`); expect(manualOnly.status, manualOnly.body).toBe(200)
  expect(manualOnly.json.memories.length).toBeGreaterThan(0); expect(manualOnly.json.memories.every((item: any) => item.source === 'manual')).toBe(true)
  expect(manualOnly.json.memories.some((item: any) => item.title === 'Portable <script>x</script>')).toBe(true)
  const autoOnly = await api(a, 'GET', `/api/memories?projectId=${project.id}&origin=auto`); expect(autoOnly.status, autoOnly.body).toBe(200)
  expect(autoOnly.json.memories.some((item: any) => item.id === approved.json.candidate.id && item.source === 'heuristic')).toBe(true)
  expect(autoOnly.json.memories.every((item: any) => ['mcp', 'heuristic'].includes(item.source))).toBe(true)
  const badOrigin = await api(a, 'GET', '/api/memories?origin=unknown'); expect(badOrigin.status, badOrigin.body).toBe(400)
  expect(badOrigin.json.error).toBe('Invalid origin filter')
  const preview = await api(a, 'GET', `/api/projection-preview?projectId=${project.id}`); expect(preview.json.files[0].content).toContain('local/project.md'); expect(preview.json.files[0].content).toContain('project/conventions.md')
  const sessions = await api(a, 'GET', `/api/sessions?projectId=${project.id}`); expect(sessions.json.sessions.length).toBe(1)
  const detail = await api(a, 'GET', `/api/sessions/${sessions.json.sessions[0].id}`); expect(detail.json.turns.length).toBe(1); expect(detail.json.summary.content).toContain('UI candidate')
  const cfg = await api(a, 'GET', '/api/config'); configHash = cfg.json.configHash
  const patched = await api(a, 'PATCH', '/api/config', { hooks: { enabled: false }, scopes: { allow_global_read: false }, daemon: { retention_days: 14 }, extraction: { enabled: true }, expectedConfigHash: configHash }); expect(patched.status, patched.body).toBe(200); expect(patched.json.config).toMatchObject({ hooks: { enabled: false }, scopes: { allow_global_read: false }, daemon: { retention_days: 14 } })
  const agentPatched = await api(a, 'PATCH', '/api/config', { hooks: { agents: { 'claude-code': false } }, expectedConfigHash: patched.json.configHash }); expect(agentPatched.status, agentPatched.body).toBe(200); expect(agentPatched.json.config.hooks).toEqual({ enabled: false, agents: { 'claude-code': false, 'gemini-cli': true, 'codex-cli': true, opencode: true, pi: true, zcode: true, antigravity: true, cursor: true, vscode: true, 'deepseek-harness': true } })
  const machineHash = (await api(a, 'GET', '/api/session')).json.machine.hash
  const label = await api(a, 'PATCH', '/api/machine', { label: 'New UI Label', expectedMachineHash: machineHash }); expect(label.status, label.body).toBe(200); expect(label.json.machine.label).toBe('New UI Label')
  const exported = await api(a, 'GET', `/api/export?scope=workspace`); expect(exported.status).toBe(200); expect(exported.headers['content-disposition']).toContain('attachment'); expect(exported.json.memories.every((x: any) => !('machine_id' in x))).toBe(true)
  const clients = await api(a, 'GET', '/api/clients'); expect(clients.status).toBe(200); expect(clients.json.instructionSnippet).toContain('.memory/index.md')
  expect(clients.json.agents.map((item: any) => item.id)).toEqual(['claude-code', 'gemini-cli', 'codex-cli', 'opencode', 'pi', 'zcode', 'antigravity', 'cursor', 'vscode', 'claude-desktop', 'deepseek-harness'])
  expect(clients.json.agents.filter((item: any) => item.supportsHooks).map((item: any) => item.id)).toEqual(['claude-code', 'gemini-cli', 'codex-cli', 'opencode', 'pi', 'zcode', 'antigravity', 'cursor', 'vscode', 'deepseek-harness'])
  expect(clients.json.agents.every((item: any) => typeof item.detected === 'boolean' && typeof item.hooksInstalled === 'boolean' && typeof item.mcpInstalled === 'boolean' && typeof item.installCommand === 'string' && typeof item.mcpSnippet === 'object')).toBe(true)
  expect((await api(a, 'POST', '/api/actions/sync')).status).toBe(200)
  const status = spawnSync('git', ['-C', f.project, 'status', '--porcelain=v1', '-uall'], { encoding: 'utf8' }); expect(status.stdout).toBe('')
}, 30_000)

test('A38 concurrency conflicts, stale config protection, committed projection conflicts and process independence', async () => {
  const f = setupUi({ git: true })
  const ui = await f.start(); const a = await auth(ui)
  let projects = await api(a, 'GET', '/api/projects'); const h0 = projects.json.configHash
  expect((await api(a, 'POST', '/api/projects', { path: f.project, expectedConfigHash: h0 })).status).toBe(200)
  projects = await api(a, 'GET', '/api/projects'); const project = projects.json.projects[0]
  candidate(f, 'Always race approval')
  const candidates = await api(a, 'GET', '/api/candidates'); const c = candidates.json.candidates[0]
  const results = await Promise.all([api(a, 'POST', `/api/candidates/${c.id}/review`, { action: 'approve', expectedVersion: c.version }), api(a, 'POST', `/api/candidates/${c.id}/review`, { action: 'approve', expectedVersion: c.version })])
  expect(results.map((r) => r.status).sort()).toEqual([200, 409])
  const before = (await api(a, 'GET', '/api/config')).json.configHash
  cliRun(f.env, f.project, ['config', 'set', 'hooks.enabled', 'false'])
  const stale = await api(a, 'PATCH', '/api/config', { hooks: { enabled: true }, expectedConfigHash: before }); expect(stale.status).toBe(409)
  expect(JSON.parse(cliRun(f.env, f.project, ['config', 'get', 'hooks.enabled']))).toBe(false)
  const memory = await api(a, 'POST', '/api/memories', { scope_type: 'project', scope_id: project.id, tier: 'core', category: 'conventions', title: 'projected', content: 'projected content', locality: 'portable' }); expect(memory.status).toBe(200)
  const file = join(f.project, '.memory/index.md'); chmodSync(file, 0o644); writeFileSync(file, 'user conflict')
  const currentHash = (await api(a, 'GET', '/api/config')).json.configHash
  const committed = await api(a, 'PATCH', '/api/config', { daemon: { retention_days: 19 }, expectedConfigHash: currentHash })
  expect(committed.status, committed.body).toBe(200); expect(committed.json.committed).toBe(true); expect(committed.json.projectionConflicts.length).toBeGreaterThan(0)
  // UI exit does not stop daemon, and daemon stop does not stop UI.
  cliRun(f.env, f.project, ['daemon', 'start'])
  expect(JSON.parse(cliRun(f.env, f.project, ['daemon', 'status'])).running).toBe(true)
  const ui2 = await f.start(); const a2 = await auth(ui2)
  await ui.child.kill('SIGTERM'); await new Promise((resolve) => ui.child.once('close', resolve))
  expect(JSON.parse(cliRun(f.env, f.project, ['daemon', 'status'])).running).toBe(true)
  cliRun(f.env, f.project, ['daemon', 'stop'])
  expect((await api(a2, 'GET', '/api/overview')).status).toBe(200)
  for (let i = 0; i < 30 && JSON.parse(cliRun(f.env, f.project, ['daemon', 'status'])).running; i++) await new Promise((resolve) => setTimeout(resolve, 100))
  expect(JSON.parse(cliRun(f.env, f.project, ['daemon', 'status'])).running).toBe(false)
}, 35_000)

test('A42 human UI creates global/empty-group memories, moves scope with projection sync, overrides review scope safely and MCP scope changes stay denied', async () => {
  const f = setupUi({ git: true })
  cliRun(f.env, f.project, ['config', 'set', 'projection.inline_doc_max_entries', '0'])
  const ui = await f.start(); const a = await auth(ui)
  let grants = await api(a, 'GET', '/api/groups'); const hash0 = grants.json.configHash
  const createdGroup = await api(a, 'POST', '/api/groups', { name: 'empty-team', expectedConfigHash: hash0 })
  expect(createdGroup.status, createdGroup.body).toBe(200)
  grants = await api(a, 'GET', '/api/groups')
  const group = grants.json.groups.find((item: any) => item.name === 'empty-team')
  expect(group).toMatchObject({ name: 'empty-team', slug: 'empty-team' })

  const globalCreated = await api(a, 'POST', '/api/memories', { scope_type: 'global', scope_id: 'global', tier: 'core', category: 'conventions', title: 'Global zero project', content: 'GLOBALSCOPEMARKER', locality: 'portable' })
  expect(globalCreated.status, globalCreated.body).toBe(200)
  const globalMemory = globalCreated.json.memory
  expect(globalMemory).toMatchObject({ scope_type: 'global', scope_id: 'global', tier: 'core', status: 'active' })
  const globalDetail = await api(a, 'GET', `/api/memories/${globalMemory.id}`)
  expect(globalDetail.status, globalDetail.body).toBe(200); expect(globalDetail.json.memory.scope_type).toBe('global')
  const globalEdited = await api(a, 'PATCH', `/api/memories/${globalMemory.id}`, { title: 'Global zero project edited', expectedVersion: globalMemory.version })
  expect(globalEdited.status, globalEdited.body).toBe(200); expect(globalEdited.json.memory.title).toBe('Global zero project edited')

  const groupCreated = await api(a, 'POST', '/api/memories', { scope_type: 'group', scope_id: group.id, tier: 'core', category: 'conventions', title: 'Empty group memory', content: 'EMPTYGROUPMARKER', locality: 'portable' })
  expect(groupCreated.status, groupCreated.body).toBe(200)
  const groupMemory = groupCreated.json.memory
  expect(groupMemory).toMatchObject({ scope_type: 'group', scope_id: group.id, tier: 'core', status: 'active' })
  const groupDetail = await api(a, 'GET', `/api/memories/${groupMemory.id}`)
  expect(groupDetail.status, groupDetail.body).toBe(200); expect(groupDetail.json.memory.scope_id).toBe(group.id)
  const groupEdited = await api(a, 'PATCH', `/api/memories/${groupMemory.id}`, { content: 'EMPTYGROUPMARKER edited', expectedVersion: groupMemory.version })
  expect(groupEdited.status, groupEdited.body).toBe(200)
  const groupArchived = await api(a, 'DELETE', `/api/memories/${groupEdited.json.memory.id}`, { expectedVersion: groupEdited.json.memory.version })
  expect(groupArchived.status, groupArchived.body).toBe(200); expect(groupArchived.json.memory.status).toBe('archived')

  let projects = await api(a, 'GET', '/api/projects'); let configHash = projects.json.configHash
  const linked = await api(a, 'POST', '/api/projects', { path: f.project, mode: 'full', expectedConfigHash: configHash })
  expect(linked.status, linked.body).toBe(200)
  projects = await api(a, 'GET', '/api/projects'); configHash = projects.json.configHash; const project = projects.json.projects[0]
  const attached = await api(a, 'POST', `/api/groups/${group.id}/membership`, { projectId: project.id, action: 'add', expectedConfigHash: configHash })
  expect(attached.status, attached.body).toBe(200)

  const projectCreated = await api(a, 'POST', '/api/memories', { scope_type: 'project', scope_id: project.id, tier: 'core', category: 'overview', title: 'Project scope source', content: 'MOVESCOPEMARKER', locality: 'portable' })
  expect(projectCreated.status, projectCreated.body).toBe(200)
  const projectMemory = projectCreated.json.memory
  expect(projectMemory).toMatchObject({ scope_type: 'project', scope_id: project.id, tier: 'core', status: 'active' })
  const projectFile = join(f.project, '.memory', 'project', 'overview.md')
  expect(existsSync(projectFile)).toBe(true)
  const conflict = await api(a, 'POST', `/api/memories/${projectMemory.id}/move-scope`, { scope_type: 'group', scope_id: group.id, expectedVersion: projectMemory.version + 99 })
  expect(conflict.status).toBe(409)

  const movedGroupRes = await api(a, 'POST', `/api/memories/${projectMemory.id}/move-scope`, { scope_type: 'group', scope_id: group.id, expectedVersion: projectMemory.version })
  expect(movedGroupRes.status, movedGroupRes.body).toBe(200)
  const movedGroup = movedGroupRes.json.memory
  expect(movedGroup.id).not.toBe(projectMemory.id)
  expect(movedGroup).toMatchObject({ scope_type: 'group', scope_id: group.id, tier: 'core', status: 'active', supersedes_id: null, locality: 'portable' })
  expect((await api(a, 'GET', `/api/memories/${projectMemory.id}`)).json.memory.status).toBe('archived')
  expect(existsSync(projectFile)).toBe(false)
  const groupFile = join(f.project, '.memory', 'groups', group.slug, 'overview.md')
  expect(existsSync(groupFile)).toBe(true)
  expect(readFileSync(groupFile, 'utf8')).toContain('Project scope source')

  const movedGlobalRes = await api(a, 'POST', `/api/memories/${movedGroup.id}/move-scope`, { scope_type: 'global', scope_id: 'global', expectedVersion: movedGroup.version })
  expect(movedGlobalRes.status, movedGlobalRes.body).toBe(200)
  const movedGlobal = movedGlobalRes.json.memory
  expect(movedGlobal.id).not.toBe(movedGroup.id)
  expect(movedGlobal).toMatchObject({ scope_type: 'global', scope_id: 'global', tier: 'core', status: 'active', supersedes_id: null })
  expect((await api(a, 'GET', `/api/memories/${movedGroup.id}`)).json.memory.status).toBe('archived')
  expect(existsSync(groupFile)).toBe(false)

  const episodicCreated = await api(a, 'POST', '/api/memories', { scope_type: 'project', scope_id: project.id, tier: 'episodic', category: 'note', title: 'Project episodic source', content: 'EPISODICMOVEMARKER', locality: 'portable' })
  expect(episodicCreated.status, episodicCreated.body).toBe(200)
  const movePath = `/api/memories/${episodicCreated.json.memory.id}/move-scope`
  const move = { scope_type: 'group', scope_id: group.id, expectedVersion: episodicCreated.json.memory.version }
  expect((await api(a, 'POST', movePath, move)).status).toBe(400)
  expect((await api(a, 'POST', movePath, { ...move, category: 'ops' })).status).toBe(400)
  const episodicMoved = await api(a, 'POST', `/api/memories/${episodicCreated.json.memory.id}/move-scope`, { scope_type: 'group', scope_id: group.id, expectedVersion: episodicCreated.json.memory.version, category: 'operations' })
  expect(episodicMoved.status, episodicMoved.body).toBe(200)
  expect(episodicMoved.json.memory).toMatchObject({ category: 'operations', scope_type: 'group', scope_id: group.id, tier: 'core', status: 'active', supersedes_id: null })
  expect((await api(a, 'GET', `/api/memories/${episodicCreated.json.memory.id}`)).json.memory.status).toBe('archived')

  candidate(f, 'Always group scope candidate marker', 'scope-group-session')
  candidate(f, 'Always global scope candidate marker', 'scope-global-session')
  const listed = await api(a, 'GET', '/api/candidates'); expect(listed.status, listed.body).toBe(200)
  const groupCandidate = listed.json.candidates.find((item: any) => item.content.includes('group scope candidate marker'))
  const globalCandidate = listed.json.candidates.find((item: any) => item.content.includes('global scope candidate marker'))
  expect(groupCandidate.evidence.length).toBeGreaterThan(0)
  expect(globalCandidate.evidence.length).toBeGreaterThan(0)
  const approvedGroup = await api(a, 'POST', `/api/candidates/${groupCandidate.id}/review`, { action: 'approve', locality: 'machine', scope_type: 'group', scope_id: group.id, expectedVersion: groupCandidate.version })
  expect(approvedGroup.status, approvedGroup.body).toBe(200)
  expect(approvedGroup.json.candidate).toMatchObject({ scope_type: 'group', scope_id: group.id, locality: 'machine', source_session_id: null, evidence: [] })
  const approvedGlobal = await api(a, 'POST', `/api/candidates/${globalCandidate.id}/review`, { action: 'approve', locality: 'machine', scope_type: 'global', scope_id: 'global', expectedVersion: globalCandidate.version })
  expect(approvedGlobal.status, approvedGlobal.body).toBe(200)
  expect(approvedGlobal.json.candidate).toMatchObject({ scope_type: 'global', scope_id: 'global', locality: 'machine', source_session_id: null, evidence: [] })

  const sessions = (await api(a, 'GET', '/api/sessions')).json.sessions
  const summary = (await api(a, 'GET', `/api/sessions/${sessions[0].id}`)).json.summary
  expect(summary.memory_kind).toBe('session_summary')
  const blocked = await api(a, 'POST', `/api/memories/${summary.id}/move-scope`, {
    scope_type: 'global', scope_id: 'global', category: 'operations', expectedVersion: summary.version,
  })
  expect(blocked.status).toBe(400)
  expect(blocked.json.error).toContain('session summary')
  const copy = await api(a, 'POST', `/api/memories/${summary.id}/copy-locality`, {
    targetLocality: 'portable', archiveOriginal: true, expectedVersion: summary.version,
  })
  expect(copy.status).toBe(400)
  expect(copy.json.error).toContain('session summary')
  const original = (await api(a, 'GET', `/api/memories/${summary.id}`)).json.memory
  expect(original).toMatchObject({ status: 'active', locality: 'machine', version: summary.version, machine_id: f.machine })
  const other = await auth(await f.start({ GHOSTMEM_MACHINE_ID: uuid() }))
  const visible = await api(other, 'GET', '/api/memories?tier=episodic')
  expect(visible.status).toBe(200)
  expect(visible.json.memories.some((item: any) => item.memory_kind === 'session_summary')).toBe(false)
  const client = new Client({ name: 'scope-negative', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', '--cwd', f.project],
    env: { ...f.env, GHOSTMEM_CWD: '', GHOSTMEM_PROJECT: '' } as Record<string, string>, cwd: f.project,
  })
  await client.connect(transport)
  try {
    const result = await client.callTool({ name: 'memory_update', arguments: { id: movedGlobal.id, scope_type: 'project', scope_id: project.id } })
    expect(result.isError).toBe(true)
    expect((result.content as any)[0].text).toMatch(/denied|Invalid arguments/i)
  } finally { await client.close() }
}, 45_000)

test('UI auth defaults to enabled and can be disabled via config ui.auth or --no-auth while preserving Host/Origin checks', async () => {
  const f = setupUi({ git: true })
  const startCustom = (extraArgs: string[] = []) => new Promise<{ child: ChildProcess; port: number; url: string; stderr: () => string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'ui', '--port', '0', '--no-open', '--allow-root', f.root, ...extraArgs], {
      env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    cleanups.push(async () => { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((r) => child.once('close', r)) } })
    let out = '', err = ''
    child.stderr.on('data', (d) => (err += d))
    const timer = setTimeout(() => reject(Error('UI start timeout: ' + err)), 8000)
    child.stdout.on('data', (d) => {
      out += d
      const m = /GhostMem UI: (http:\/\/127\.0\.0\.1:(\d+)\/[^\s]*)/.exec(out)
      if (m) { clearTimeout(timer); resolve({ child, port: Number(m[2]), url: m[1], stderr: () => err }) }
    })
    child.once('exit', (code) => { clearTimeout(timer); reject(Error(`UI exited ${code}: ${err}`)) })
  })

  // 1. CLI --no-auth works without token/cookie/CSRF, still enforces Host/Origin
  const noAuth = await startCustom(['--no-auth'])
  expect(noAuth.url).not.toContain('#token=')
  const session = await request(noAuth.port, 'GET', '/api/session')
  expect(session.status).toBe(200)
  expect(session.json.authDisabled).toBe(true)
  expect((await request(noAuth.port, 'GET', '/api/overview')).status).toBe(200)
  const badHost = await request(noAuth.port, 'GET', '/api/session', { host: `evil.test:${noAuth.port}` })
  expect(badHost.status).toBe(403)
  const badOrigin = await request(noAuth.port, 'POST', '/api/groups', {
    headers: { Origin: 'http://evil.test', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'x', expectedConfigHash: 'h' }),
  })
  expect(badOrigin.status).toBe(403)
  const cfgRes = await request(noAuth.port, 'GET', '/api/config')
  const created = await request(noAuth.port, 'POST', '/api/groups', {
    headers: { Origin: `http://127.0.0.1:${noAuth.port}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'NoAuth Group', expectedConfigHash: cfgRes.json.configHash }),
  })
  expect(created.status, created.body).toBe(200)

  // 2. config set ui.auth false disables auth by default, and --auth overrides it back on
  expect(spawnSync(process.execPath, [cli, 'config', 'set', 'ui.auth', 'false'], { env: f.env, encoding: 'utf8' }).status).toBe(0)
  const cfgNoAuth = await startCustom()
  expect(cfgNoAuth.url).not.toContain('#token=')
  expect((await request(cfgNoAuth.port, 'GET', '/api/session')).json.authDisabled).toBe(true)

  const forcedAuth = await startCustom(['--auth'])
  expect(forcedAuth.url).toContain('#token=')
  expect((await request(forcedAuth.port, 'GET', '/api/session')).status).toBe(401)
}, 30_000)

test('UI defaults allowRoots to HOME when --allow-root is omitted while blocking outside paths and GHOSTMEM_HOME', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-default-root-')))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  const userHome = join(root, 'user-home')
  const state = join(userHome, '.ghostmem')
  const repoInHome = join(userHome, 'workspace', 'demo-app')
  const outside = join(root, 'outside-home')
  mkdirSync(repoInHome, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const ui = await startUiProcess(state, [], { HOME: userHome, USERPROFILE: userHome })
  const a = await auth(ui)

  const session = await api(a, 'GET', '/api/session')
  expect(session.status).toBe(200)
  expect(session.json.allowRoots).toEqual([realpathSync(userHome)])

  const proj0 = await api(a, 'GET', '/api/projects')
  expect(proj0.json.allowRoots).toEqual([realpathSync(userHome)])

  // Linking a directory inside HOME succeeds out of the box.
  const ok = await api(a, 'POST', '/api/projects', {
    path: repoInHome,
    mode: 'projection-only',
    expectedConfigHash: proj0.json.configHash,
  })
  expect(ok.status, ok.body).toBe(200)

  // Linking outside HOME or linking GHOSTMEM_HOME is still rejected.
  const proj1 = await api(a, 'GET', '/api/projects')
  expect((await api(a, 'POST', '/api/projects', {
    path: outside,
    mode: 'projection-only',
    expectedConfigHash: proj1.json.configHash,
  })).status).toBe(400)
  const blockedState = await api(a, 'POST', '/api/projects', {
    path: state,
    mode: 'projection-only',
    expectedConfigHash: proj1.json.configHash,
  })
  expect(blockedState.status).toBe(400)
  expect(blockedState.json.error).toContain('GhostMem state directory')
}, 30_000)
