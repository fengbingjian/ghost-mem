import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { setup } from './fixtures/maintenance.js'

type Fixture = Awaited<ReturnType<typeof setup>>

async function enqueue(f: Fixture, body: object = {}, roots = [f.root]) {
  const { maintenanceApi } = await import('../src/maintenance/api.js')
  const result = maintenanceApi(f.db, '/api/maintenance/run', 'POST', body, new URLSearchParams(), undefined, roots)
  if (!('id' in result) || typeof result.id !== 'string') throw Error('Missing run ID')
  return result.id
}

function input(f: Fixture, id: string) {
  return JSON.parse(String(f.detail(id).input_json))
}

async function installAgent(f: Fixture, provider: 'pi' | 'claude' | 'opencode' = 'pi', missing = '') {
  const { requiredHelp, claudeRepositoryFlags } = await import('../src/agent/adapters.js')
  const flags = [...requiredHelp(provider, 'explore-readonly'), ...claudeRepositoryFlags]
  const binary = join(f.root, 'fixture.mjs')
  writeFileSync(binary, `#!/usr/bin/env node
import { readFileSync, appendFileSync, writeFileSync, existsSync } from 'node:fs'
const args = process.argv.slice(2)
if (args.includes('--version')) console.log('1.0')
else if (args.includes('--help')) console.log(${JSON.stringify(flags.filter(flag => flag !== missing).join(' '))})
else {
  const prompt = readFileSync(args.includes('--file') ? args[args.indexOf('--file') + 1] : 0, 'utf8')
  const cwd = process.cwd()
  const config = args.includes('--file') ? JSON.parse(readFileSync(process.env.OPENCODE_CONFIG)) : undefined
  const index = readFileSync('INDEX.md', 'utf8')
  const memory = readFileSync(index.includes('M001') ? 'items/M001.md' : 'items/M002.md', 'utf8')
  const operations = []
  let summary = '整理完成'
  if (memory.includes('port 3000') && prompt.includes(${JSON.stringify(f.project)})) {
    const file = ${JSON.stringify(join(f.project, 'src/config.ts'))}
    const source = readFileSync(file, 'utf8')
    const port = source.match(/port = ([0-9]+)/)[1]
    summary = file + ' token=fixture-secret'
    operations.push({ action: 'update', targets: ['M001'], reason: file + ' port ' + port + ' password=fixture-secret',
      fields: { title: file, content: 'port ' + port, summary: '见 ' + file, tags: ['config'] } })
    if (process.platform === 'darwin') {
      try { writeFileSync(file, 'unexpected write') } catch (error) { if (error.code !== 'EPERM') throw error }
    }
  }
  if (existsSync(${JSON.stringify(f.log + '.operations')})) {
    operations.splice(0, operations.length, ...JSON.parse(readFileSync(${JSON.stringify(f.log + '.operations')}, 'utf8')))
    summary = readFileSync(${JSON.stringify(f.log + '.summary')}, 'utf8')
  }
  appendFileSync(${JSON.stringify(f.log)}, JSON.stringify({ cwd, args, prompt, config, pwd: process.env.PWD,
    disabled: process.env.OPENCODE_DISABLE_PROJECT_CONFIG }) + '\\n')
  console.log(JSON.stringify({ schema: 'ghostmem.maintenance.v1', summary, operations }))
}
`, { mode: 0o700 })
  vi.stubEnv('GHOSTMEM_AGENT_BIN_' + provider.toUpperCase(), binary)
  f.updateConfig(f.db, { background_agent: { provider } }, f.snapshot().hash)
}

test('manual API defaults to one authorized project and revises a single outdated fact from source', async () => {
  const f = await setup()
  await installAgent(f)
  f.save('Port', 'port 3000')
  mkdirSync(join(f.project, 'src'))
  const file = join(f.project, 'src/config.ts')
  writeFileSync(file, 'export const port = 6000')
  const id = await enqueue(f, { projectId: f.projectId })
  expect(input(f, id).repoLookup).toMatchObject({ enabled: true, allowRoots: [f.root] })
  await f.execute()
  const [call] = f.prompts()
  expect(call.cwd).toMatch(/agent-runs\/[^/]+\/work$/)
  expect(call.pwd).toBe(call.cwd)
  expect(call.prompt).toContain(f.project)
  for (const term of ['INDEX.md', '记忆正文', '严禁全量扫描', '历史决策', '未来计划', '用户偏好', '.env*', '.memory', '.git', 'node_modules', '严禁修改'])
    expect(call.prompt).toContain(term)
  const run = f.detail(id)
  expect(run.error_message).toBeNull()
  const coverage = JSON.parse(String(run.coverage_json))
  expect(coverage.groupSummaries[0]).toMatchObject({ repoInspected: true, summary: 'src/config.ts token=[REDACTED]' })
  const [item] = f.proposals()
  expect(item.payload.fields).toEqual({ title: 'src/config.ts', content: 'port 6000', summary: '见 src/config.ts', tags: ['config'] })
  expect(item.rationale).toBe('src/config.ts port 6000 password=[REDACTED]')
  expect(JSON.stringify([coverage, item.payload, item.rationale])).not.toContain(f.root)
  expect(JSON.stringify([coverage, item.payload, item.rationale])).not.toContain('fixture-secret')
  expect(readFileSync(file, 'utf8')).toBe('export const port = 6000')
})

test('opt-out keeps the original prompt and rejects non-boolean values', async () => {
  const f = await setup()
  f.save('Note')
  await expect(enqueue(f, { inspectRepository: 'false' })).rejects.toThrow()
  const id = await enqueue(f, { inspectRepository: false })
  expect(input(f, id)).not.toHaveProperty('repoLookup')
  await f.execute()
  const { explorationPrompt } = await import('../src/maintenance/snapshot.js')
  expect(f.prompts()[0].prompt).toBe(explorationPrompt(100))
})

test('scheduled runs never acquire lookup even when a manual request reuses the queued run', async () => {
  const f = await setup()
  f.save('Note')
  f.updateConfig(f.db, { maintenance: { enabled: true, interval_hours: 1 } }, f.snapshot().hash)
  const { scheduleTick } = await import('../src/automation/schedule.js')
  scheduleTick(f.db)
  const id = scheduleTick(f.db, false, undefined, Date.now() + 7200000, undefined, [f.root])!
  const { maintenanceApi } = await import('../src/maintenance/api.js')
  expect(maintenanceApi(f.db, '/api/maintenance/run', 'POST', {}, new URLSearchParams(), undefined, [f.root]))
    .toMatchObject({ id, reused: true, inspectRepository: false })
  expect(input(f, id)).not.toHaveProperty('repoLookup')
  await f.execute()
  expect(f.prompts()[0].prompt).not.toContain(f.project)
})

test('only manual project scopes can resolve a repository, even with a valid fingerprint', async () => {
  const f = await setup()
  const { lookupRepository } = await import('../src/maintenance/scan.js')
  const data = input(f, await enqueue(f))
  const scope = { scope_type: 'project' as const, scope_id: f.projectId }
  expect(lookupRepository({ trigger: 'manual' }, data, scope)?.path).toBe(f.project)
  expect(lookupRepository({ trigger: 'scheduled' }, data, scope)).toBeUndefined()
  for (const scope_type of ['group', 'global', 'template'] as const)
    expect(lookupRepository({ trigger: 'manual' }, data, { ...scope, scope_type })).toBeUndefined()
  data.repoLookup.enabled = false
  expect(lookupRepository({ trigger: 'manual' }, data, scope)).toBeUndefined()
})

test('directory selection rejects empty, invalid, unauthorized, state, root and ambiguous bindings', async () => {
  const f = await setup()
  const { projectRepository } = await import('../src/maintenance/repository.js')
  const snap = f.snapshot()
  const project = snap.config.projects[0]
  const binding = project.bindings[0]
  const worktree = join(f.root, 'worktree')
  mkdirSync(worktree)
  const select = (paths: string[], roots = [f.root]) => {
    project.bindings = paths.map(path => ({ ...binding, path }))
    return projectRepository(snap, f.projectId, roots)
  }
  expect(select([])).toBeUndefined()
  expect(select([f.project], [])).toBeUndefined()
  expect(select([f.project], [worktree])).toBeUndefined()
  for (const path of [join(f.root, 'missing'), join(f.home, 'config.yaml'), f.home, f.root, join(f.home, 'child'), '/'])
    expect(select([path], ['/'])).toBeUndefined()
  expect(select([worktree, f.project])).toBeUndefined()
  expect(select([f.project, join(f.root, 'missing')])?.path).toBe(f.project)
})

test('aliases share one real path and exclude every configured projection', async () => {
  const f = await setup()
  const { projectRepository } = await import('../src/maintenance/repository.js')
  const { explorationPrompt } = await import('../src/maintenance/snapshot.js')
  const snap = f.snapshot()
  const bindings = snap.config.projects[0].bindings
  const alias = join(f.root, 'alias')
  symlinkSync(f.project, alias)
  bindings.push({ ...bindings[0], path: alias, projection_dir: '.notes' })
  const repo = projectRepository(snap, f.projectId, [f.root])
  expect(repo).toEqual({ path: f.project, projectionDirs: ['.memory', '.notes'] })
  expect(explorationPrompt(1, repo)).toContain('.notes')
})

test.each(['binding', 'symlink', 'replacement', 'removed'])('queued %s change falls back to the snapshot', async change => {
  const f = await setup()
  const { editConfig } = await import('../src/config.js')
  const other = join(f.root, 'other')
  mkdirSync(other)
  f.save('Note')
  const id = await enqueue(f)
  if (change === 'binding') editConfig(config => { config.projects[0].bindings[0].path = other })
  else if (change === 'removed') rmSync(f.project, { recursive: true })
  else {
    renameSync(f.project, join(f.root, 'original'))
    if (change === 'symlink') symlinkSync(other, f.project)
    else mkdirSync(f.project)
  }
  await f.execute()
  expect(f.prompts()[0].prompt).not.toContain(f.project)
  expect(f.prompts()[0].prompt).not.toContain(other)
  expect(JSON.parse(String(f.detail(id).coverage_json)).groupSummaries[0].repoInspected).toBe(false)
})

test.each(['pi', 'opencode', 'claude'] as const)('%s keeps snapshot cwd and uses only the requested read tools', async provider => {
  const f = await setup()
  await installAgent(f, provider)
  f.save('Note')
  await enqueue(f)
  await f.execute()
  const [call] = f.prompts()
  expect(call.cwd).toMatch(/agent-runs\/[^/]+\/work$/)
  expect(call.prompt).toContain(f.project)
  expect(call.disabled).toBe('1')
  if (provider === 'pi') expect(call.args).toEqual(expect.arrayContaining(['read,grep,find,ls', '--no-extensions', '--no-session', '--no-mcp', '--no-approve']))
  if (provider === 'claude') {
    expect(call.args).toEqual(expect.arrayContaining(['--add-dir', f.project, '--setting-sources', 'user', '--disable-slash-commands',
      '--no-session-persistence', '--strict-mcp-config', '--allowedTools', 'Read', 'Glob', 'Grep']))
  }
  if (provider === 'opencode') {
    expect(call.config).toMatchObject({ plugin: [], mcp: {} })
    expect(call.config.agent['ghostmem-readonly'].permission).toMatchObject({ bash: 'deny', edit: 'deny', write: 'deny', task: 'deny',
      external_directory: { '*': 'deny', [f.project]: 'allow', [f.project + '/**']: 'allow' } })
  }
})

test.each(['--add-dir', '--setting-sources', '--disable-slash-commands'])('Claude without %s silently uses the original prompt', async missing => {
  const f = await setup()
  await installAgent(f, 'claude', missing)
  f.save('Note')
  const id = await enqueue(f)
  await f.execute()
  const [call] = f.prompts()
  expect(call.args).not.toContain('--add-dir')
  expect(call.prompt).not.toContain(f.project)
  expect(JSON.parse(String(f.detail(id).coverage_json)).groupSummaries[0].repoInspected).toBe(false)
})

test('OpenCode rejects glob metacharacters and omits the path from TASK.md', async () => {
  const f = await setup()
  await installAgent(f, 'opencode')
  const { editConfig } = await import('../src/config.js')
  const { supportsRepository } = await import('../src/agent/adapters.js')
  for (const char of '*?[]{}!') expect(supportsRepository('opencode', f.project + char)).toBe(false)
  const path = f.project + '[1]'
  renameSync(f.project, path)
  editConfig(config => { config.projects[0].bindings[0].path = path })
  f.save('Note')
  await enqueue(f)
  await f.execute()
  const [call] = f.prompts()
  expect(call.prompt).not.toContain(path)
  expect(call.config.agent['ghostmem-readonly'].permission.external_directory).toBe('deny')
})

test.each(['title', 'summary', 'content', 'tags'])('redacted %s cannot be written through review', async name => {
  const f = await setup()
  f.save('Note')
  const fields = { [name]: name === 'tags' ? ['[REDACTED]'] : '[REDACTED]' }
  writeFileSync(f.log + '.operations', JSON.stringify([{ action: 'update', targets: ['M001'], reason: 'check', fields }]))
  await f.scan()
  const [item] = f.proposals()
  const action = name === 'tags' ? 'apply' : 'revise'
  expect(() => f.apply({ action, expectedVersion: 1 }, item.id)).toThrow(/Redacted/)
  expect(f.proposals()[0].version).toBe(1)
  if (name === 'tags') expect(item.safeBatchEligible).toBe(false)
})

test('maintenance output masks host paths and credentials in nested strings', async () => {
  const { parseAgentOutput } = await import('../src/agent/parse.js')
  const raw = JSON.stringify({ schema: 'ghostmem.maintenance.v1', summary: 'read /tmp/private/file', operations: [
    { action: 'update', targets: ['M001'], reason: 'password=fixture-secret', fields: { title: '/opt/app/file',
      summary: 'see /tmp/outside', content: 'token=fixture-secret', tags: ['/tmp/private'] } },
  ] })
  const output = parseAgentOutput('maintenance', raw, { refs: ['M001'], repositoryPath: '/opt/app' })
  expect(output.summary).toBe('read [REDACTED]')
  expect(output.operations[0]).toMatchObject({ reason: 'password=[REDACTED]', fields: { title: 'file', summary: 'see [REDACTED]',
    content: 'token=[REDACTED]', tags: ['[REDACTED]'] } })
})

const routes = 'GET /api/v1/users /health /login /api/maintenance/run https://example.org/api/v1/users src/config.ts'
const sensitive = [
  'path:' + join('/Users', 'alice', 'private/config.ts'),
  '文件:' + join('/Volumes', 'data', 'private/config.ts'),
  'file://' + join('/Users', 'alice', 'private/config.ts'),
  join('/Users', 'alice', 'My Project/config.ts'),
  'C:\\private\\config.ts', '~/private/config.ts',
  ...['AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_ACCESS_KEY_ID', 'CLIENT_SECRET', 'SECRET_ACCESS_KEY', 'PRIVATE_KEY']
    .map((key, index) => key + (index % 2 ? ': ' : '=') + 'fixture-secret'),
].join('，')

test('known roots respect path boundaries, spaces and encoded file URIs', async () => {
  const { maintenanceText } = await import('../src/agent/parse.js')
  const { pathToFileURL } = await import('node:url')
  const { homedir } = await import('node:os')
  const repo = '/opt/My Project'
  const state = '/tmp/State Folder'
  for (const root of [repo, state, homedir()]) {
    for (const prefix of [root, 'file://' + root, pathToFileURL(root).href]) {
      expect(maintenanceText('path:' + prefix + '/src/config.ts', repo, state)).toBe(root === repo ? 'path:src/config.ts' : 'path:[REDACTED]')
    }
  }
  expect(maintenanceText(repo, repo)).toBe('.')
  expect(maintenanceText(repo + '-other/file', repo)).toBe('[REDACTED]')
  expect(maintenanceText(routes, repo)).toBe(routes)
  const url = 'GET /health https://example.org' + join('/Users', 'abc') + ' /login'
  expect(maintenanceText(url, repo)).toBe(url)
  expect(maintenanceText('https://example.org/opt/My Project/src', repo)).toBe('https://example.org/opt/My Project/src')
  expect(maintenanceText(`gcc -I${repo}/include -L${repo}/lib`, repo)).toBe('gcc -Iinclude -Llib')
  const customMount = '/data/work/product'
  expect(maintenanceText(`gcc -I${customMount}/include -L${customMount}/lib`, undefined, undefined, [customMount]))
    .toBe('gcc -I[REDACTED] -L[REDACTED]')
  expect(maintenanceText(`see ${customMount}/src/app.ts and GET /api/v1/users`, undefined, undefined, [customMount]))
    .toBe('see [REDACTED] and GET /api/v1/users')
})

test('compiler-flag and custom-mount configured binding paths are stripped in SQLite even when lookup is disabled', async () => {
  const f = await setup()
  const custom = '/data/work/product'
  const { editConfig } = await import('../src/config.js')
  editConfig(cfg => {
    cfg.projects[0].bindings.push({ id: '01950000-0000-7000-8000-000000000099', path: custom, git_mode: 'full', projection_dir: '.memory' })
  })
  const flags = `gcc -I${custom}/include -L${custom}/lib -I${f.project}/inc`
  f.save('Flags', 'old')
  f.save('Dup 1', flags)
  f.save('Dup 2', flags.replace(' -L', '  -L'))
  const id = await enqueue(f, { inspectRepository: false })
  writeFileSync(f.log + '.summary', `checked ${flags} and GET /api/v1/users`)
  writeFileSync(f.log + '.operations', JSON.stringify([{
    action: 'update', targets: ['M001'], reason: `flags: ${flags}`,
    fields: { content: `${flags} -> /health https://example.org/api/v1/users` },
  }]))
  await f.execute()
  const rows = f.db.prepare('SELECT payload_json,rationale FROM maintenance_proposals WHERE run_id=?').all(id)
  const summaries = JSON.parse(String(f.detail(id).coverage_json)).groupSummaries
  const persisted = JSON.stringify([rows, summaries])
  expect(persisted).not.toContain(custom)
  expect(persisted).not.toContain(f.project)
  expect(persisted).toContain('GET /api/v1/users')
  expect(persisted).toContain('/health')
  expect(persisted).toContain('https://example.org/api/v1/users')
  const local = f.proposals().find(item => item.source === 'local')!
  expect(local.payload.fields?.content).not.toContain(custom)
  expect(local.payload.fields?.content).not.toContain(f.project)
})

test('SQLite proposals and group summaries mask host paths and credentials, including local duplicates', async () => {
  const f = await setup()
  await installAgent(f)
  const body = f.project + '/src/config.ts ' + sensitive
  f.save('Different', 'Another fact')
  f.save('Duplicate A', body)
  f.save('Duplicate B', body.replace('src/config.ts ', 'src/config.ts  '))
  const id = await enqueue(f)
  const fields = { title: 'AWS_SECRET_ACCESS_KEY=fixture-secret', summary: sensitive, content: body, tags: ['PRIVATE_KEY=fixture-secret'] }
  writeFileSync(f.log + '.operations', JSON.stringify([{ action: 'update', targets: ['M001'], reason: sensitive, fields }]))
  writeFileSync(f.log + '.summary', sensitive)
  await f.execute()
  const rows = f.db.prepare('SELECT payload_json,rationale FROM maintenance_proposals WHERE run_id=?').all(id)
  expect(f.detail(id).error_message).toBeNull()
  expect(rows).toHaveLength(2)
  const summaries = JSON.parse(String(f.detail(id).coverage_json)).groupSummaries
  expect(summaries[0].summary).toContain('AWS_SECRET_ACCESS_KEY=[REDACTED]')
  const persisted = JSON.stringify([rows, summaries])
  for (const secret of [f.project, 'alice', 'Volumes', 'private/config.ts', 'Project/config.ts', 'fixture-secret', 'C:\\', '~/'])
    expect(persisted).not.toContain(secret)
  const local = f.proposals().find(item => item.source === 'local')!
  expect(local.payload.fields?.content).toContain('src/config.ts')
  expect(local.payload.fields?.content).toContain('[REDACTED]')
  expect(() => f.apply({ action: 'merge', expectedVersion: 1, keep_id: local.target_ids[0] }, local.id)).toThrow(/Redacted/)
})

test.each(['scheduled', 'disabled'])('%s preserves route revisions and matched conflict quotes in SQLite', async mode => {
  const f = await setup()
  f.save('First', routes)
  f.save('Second', 'other')
  f.save('Third', 'old')
  // The fixture refers to M001–M003 in scan order. Saves can share a millisecond.
  const timestamp = f.db.prepare('UPDATE memories SET updated_at=? WHERE title=?')
  for (const [index, title] of ['First', 'Second', 'Third'].entries()) {
    timestamp.run(new Date(index).toISOString(), title)
  }
  writeFileSync(f.log + '.summary', routes)
  writeFileSync(f.log + '.operations', JSON.stringify([
    { action: 'conflict', targets: ['M001', 'M002'], reason: routes, evidence: [{ ref: 'M001', quote: routes }] },
    { action: 'update', targets: ['M003'], reason: routes, fields: { content: routes, title: routes, summary: routes } },
  ]))
  if (mode === 'scheduled') {
    const { scheduleTick } = await import('../src/automation/schedule.js')
    f.updateConfig(f.db, { maintenance: { enabled: true, interval_hours: 1 } }, f.snapshot().hash)
    scheduleTick(f.db)
    scheduleTick(f.db, false, undefined, Date.now() + 7200000)
  }
  const id = await enqueue(f, { inspectRepository: false })
  await f.execute()
  expect(JSON.parse(String(f.detail(id).coverage_json)).groupSummaries[0].summary).toBe(routes)
  const [conflict, revision] = f.proposals()
  expect(conflict.payload.evidence).toEqual([{ ref: 'M001', quote: routes, matched: true }])
  expect(revision.payload.fields).toEqual({ content: routes, title: routes, summary: routes })
  expect(revision.rationale).toBe(routes)
  f.apply({ action: 'revise', expectedVersion: 1 }, revision.id)
  expect(f.db.prepare('SELECT content FROM memories WHERE title=?').get(routes)?.content).toBe(routes)
})

test('topic redaction blocks individual and batch approval, including manual edits', async () => {
  const f = await setup()
  f.save('Note')
  writeFileSync(f.log + '.operations', JSON.stringify([{ action: 'update', targets: ['M001'], reason: 'check', fields: { topic: '[REDACTED]' } }]))
  await f.scan()
  const [item] = f.proposals()
  const choice = { action: 'apply', expectedVersion: 1 }
  expect(() => f.apply(choice, item.id)).toThrow(/Redacted/)
  expect(() => f.apply({ proposals: [{ id: item.id, expectedVersion: 1 }] })).toThrow(/eligible/)
  expect(() => f.apply({ ...choice, fields: { topic: 'edited [REDACTED]' } }, item.id)).toThrow(/Redacted/)
  expect(f.proposals()[0].version).toBe(1)
})

test('merge rejects any residual placeholder after manual editing', async () => {
  const f = await setup()
  f.save('A', 'same')
  f.save('B', 'same')
  await f.scan()
  const [item] = f.proposals()
  const choice = { action: 'merge', expectedVersion: 1, keep_id: item.target_ids[0], content: 'edited' }
  expect(() => f.apply({ ...choice, fields: { tags: ['[REDACTED]'] } }, item.id)).toThrow(/Redacted/)
  expect(() => f.apply({ ...choice, content: 'edited [REDACTED]' }, item.id)).toThrow(/Redacted/)
  expect(f.proposals()[0].version).toBe(1)
})

test.each(['snapshot', 'beforeDispatch'])('a repository change during %s prevents spawn after preflight', async phase => {
  const f = await setup()
  await installAgent(f, 'opencode')
  const { AgentRunner } = await import('../src/agent/runner.js')
  const { projectRepository, repositoryFingerprint } = await import('../src/maintenance/repository.js')
  const repo = projectRepository(f.snapshot(), f.projectId, [f.root])!
  const identity = repositoryFingerprint(repo)
  const runner = new AgentRunner({ env: { ...f.env, GHOSTMEM_AGENT_BIN_OPENCODE: join(f.root, 'fixture.mjs') } })
  const other = join(f.root, 'other')
  mkdirSync(other)
  const replace = () => {
    renameSync(f.project, join(f.root, 'original'))
    symlinkSync(other, f.project)
  }
  const beforeDispatch = vi.fn(() => { if (phase === 'beforeDispatch') replace() })
  const snapshot = { relativePath: 'items/M001.md', get content() {
    if (phase === 'snapshot' && existsSync(join(f.home, 'agent-runs', 'test-run', 'work', 'INDEX.md'))) replace()
    return 'Note'
  } }
  await expect(runner.run({ protocol: 'maintenance', mode: 'explore-readonly', provider: 'opencode', runId: 'test-run',
    prompt: 'snapshot', repositoryPrompt: repo.path, exploreRepository: repo, beforeDispatch,
    verifyExploreRepository: () => {
      const current = projectRepository(f.snapshot(), f.projectId, [f.root])
      return !!current && repositoryFingerprint(current) === identity
    },
    snapshotFiles: [{ relativePath: 'INDEX.md', content: 'M001' }, snapshot],
  })).rejects.toMatchObject({ code: 'repository_changed' })
  expect(beforeDispatch).toHaveBeenCalledTimes(phase === 'beforeDispatch' ? 1 : 0)
  expect(existsSync(f.log)).toBe(false)
  expect(existsSync(join(f.home, 'agent-runs', 'test-run'))).toBe(false)
})

test.each([true, false])('active run reuse reports original lookup choice %s across UI sessions', async enabled => {
  const f = await setup()
  const { maintenanceApi } = await import('../src/maintenance/api.js')
  const run = (inspectRepository: boolean) => maintenanceApi(f.db, '/api/maintenance/run', 'POST', { inspectRepository },
    new URLSearchParams(), undefined, [f.root])
  const original = run(enabled)
  expect(original).toMatchObject({ reused: false, inspectRepository: enabled })
  expect(run(!enabled)).toMatchObject({ reused: true, inspectRepository: enabled, id: await enqueue(f) })
  expect(f.api('status')).toMatchObject({ active: { inspectRepository: enabled } })
})

test('unreadable and unsearchable directories are excluded from project lookup', async () => {
  const f = await setup()
  const { projectRepository } = await import('../src/maintenance/repository.js')
  const snap = f.snapshot()
  const select = () => projectRepository(snap, f.projectId, [f.root])
  expect(select()?.path).toBe(f.project)
  try {
    for (const mode of [0o100, 0o400]) {
      chmodSync(f.project, mode)
      expect(select()).toBeUndefined()
    }
  } finally { chmodSync(f.project, 0o700) }
})

