import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dist = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
const reportPath = fileURLToPath(new URL('../artifacts/verification.json', import.meta.url))
const hostHome = homedir()
const openCodeBin = process.env.OPENCODE_BIN
  || [join(hostHome, '.opencode', 'bin', 'opencode'), ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'opencode'))]
    .find((candidate) => existsSync(candidate))
  || join(hostHome, '.opencode', 'bin', 'opencode')
const node = process.execPath
const hostPaths = ['.claude', '.gemini', '.codex', '.config', '.pi', '.ghostmem', '.local/share', '.cache', '.npmrc', '.ssh',
  '.opencode/opencode.json', '.opencode/auth.json', 'Library/Application Support', 'Library/Preferences']
const sandboxProfile = `(version 1) (allow default) (deny file-read* file-write* ${hostPaths.map((path) =>
  `(subpath ${JSON.stringify(join(hostHome, path))})`).join(' ')})`
function executable(bin, args) {
  return process.platform === 'darwin' ? ['/usr/bin/sandbox-exec', ['-p', sandboxProfile, bin, ...args]] : [bin, args]
}

export function isolatedEnv(root) {
  const home = join(root, 'home'), xdg = join(root, 'xdg')
  const env = {
    PATH: `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(xdg, 'config'), XDG_DATA_HOME: join(xdg, 'data'), XDG_CACHE_HOME: join(xdg, 'cache'),
    XDG_STATE_HOME: join(xdg, 'state'), XDG_RUNTIME_DIR: join(xdg, 'runtime'), XDG_CONFIG_DIRS: join(xdg, 'config'),
    XDG_DATA_DIRS: join(xdg, 'data'), TMPDIR: join(root, 'tmp'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), GEMINI_CLI_HOME: home, CODEX_HOME: join(home, '.codex'),
    OPENCODE_CONFIG: join(xdg, 'config/opencode/opencode.json'), OPENCODE_CONFIG_DIR: join(xdg, 'config/opencode'),
    PI_CODING_AGENT_DIR: join(home, '.pi/agent'), GHOSTMEM_HOME: join(root, 'ghostmem'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_TERMINAL_PROMPT: '0',
    NO_COLOR: '1', TERM: 'dumb', LANG: 'en_US.UTF-8', NODE_ENV: 'test',
    OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_CLAUDE_CODE: 'true', OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
  }
  for (const path of [home, env.TMPDIR, env.XDG_RUNTIME_DIR, env.XDG_CONFIG_HOME, env.OPENCODE_CONFIG_DIR,
    env.XDG_DATA_HOME, env.XDG_CACHE_HOME, env.XDG_STATE_HOME]) mkdirSync(path, { recursive: true, mode: 0o700 })
  return env
}

function command(bin, args, env, cwd, timeout = 20_000) {
  const [program, argv] = executable(bin === 'git' && process.platform === 'darwin' ? '/usr/bin/git' : bin, args)
  return spawnSync(program, argv, { env, cwd, timeout, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
}
function run(bin, args, env, cwd) {
  const result = command(bin, args, env, cwd)
  if (result.error || result.status !== 0) throw Error(`${basename(bin)} ${bin === node ? args[1] : args[0]} failed (${result.error?.code ?? result.signal ?? result.status})`)
  return result.stdout
}
function cli(env, cwd, ...args) { return run(node, [dist, ...args], env, cwd) }
function json(env, cwd, ...args) { return JSON.parse(cli(env, cwd, ...args)) }
function repo(root, name, env, origin) {
  const cwd = join(root, name)
  mkdirSync(cwd, { recursive: true })
  run('git', ['init', '-b', 'main', '--quiet'], env, cwd)
  if (origin) run('git', ['remote', 'add', 'origin', origin], env, cwd)
  return cwd
}
function database(env, fn, readOnly = false) {
  const db = new DatabaseSync(join(env.GHOSTMEM_HOME, 'memory.db'), { readOnly })
  try { return fn(db) } finally { db.close() }
}
function history(env) {
  return database(env, (db) => ({ rows: db.prepare('SELECT * FROM memories ORDER BY id').all(),
    revision: db.prepare("SELECT value FROM meta WHERE key='memory_revision'").get().value }), true)
}
function markdown(path) {
  return readdirSync(path, { withFileTypes: true }).map((entry) => {
    const file = join(path, entry.name)
    return entry.isDirectory() ? markdown(file) : entry.name.endsWith('.md') ? readFileSync(file, 'utf8') : ''
  }).join('\n')
}

async function withMcp(env, cwd, callback) {
  const [program, args] = executable(node, [dist, 'mcp', '--cwd', cwd])
  const child = spawn(program, args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = once(child, 'close')
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  let id = 0
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line)
      pending.get(message.id)?.resolve(message)
    } catch { /* each request has a bounded timeout */ }
  })
  const stop = () => { for (const { reject } of pending.values()) reject(Error('MCP process exited')) }
  child.on('error', stop)
  child.on('close', stop)
  function send(message) { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`) }
  async function ask(method, params) {
    const key = ++id
    let timer
    try {
      const response = await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(Error(`MCP ${method} timed out`)), 12_000)
        pending.set(key, { resolve, reject })
        send({ id: key, method, params })
      })
      assert.ok(response.result, `MCP ${method} failed`)
      return response.result
    } finally { clearTimeout(timer); pending.delete(key) }
  }
  try {
    const handshake = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'workspace-verifier', version: '1' } })
    assert.equal(handshake.serverInfo.name, 'ghostmem')
    send({ method: 'notifications/initialized' })
    return await callback(async (name, args = {}, denied = false) => {
      const result = await ask('tools/call', { name, arguments: args })
      assert.equal(Boolean(result.isError), denied, `${name} unexpected MCP result status`)
      const text = result.content[0].text
      return denied ? text : JSON.parse(text)
    })
  } finally {
    lines.close()
    child.stdin.end()
    child.kill()
    await closed
  }
}

const marker = () => `Canary${randomBytes(12).toString('hex')}`
const projectNames = ['demo-web', 'demo-api']
const origin = ['https://example.invalid/Acme/Demo-Web.git', 'git@example.invalid:acme/demo-api.git']
const alternateOrigin = ['git@example.invalid:acme/demo-web.git', 'ssh://git@example.invalid:22/Acme/Demo-Api.git']
const roles = ['Browser application and client workflows', 'HTTP API and domain contracts']

export async function verifyWorkspaceRoundTrip(root, mark = () => {}) {
  const source = isolatedEnv(join(root, 'source')), target = isolatedEnv(join(root, 'target'))
  const from = projectNames.map((name, i) => repo(join(root, 'source'), name, source, origin[i]))
  const projects = from.map((path, i) => json(source, root, 'link', path, '--description', roles[i]))
  const group = json(source, root, 'group', 'create', 'Demo Platform', '--slug', 'demo-platform', '--description', 'Client and API service agreements')
  for (const project of projects) cli(source, root, 'group', 'add', group.id, '--project', project.id)
  const template = ['Global Playbook', 'Platform Playbook', 'Web Playbook'].map((name) =>
    json(source, root, 'template', 'create', name, '--description', `${name} procedures`).result)
  const templateScopes = [['--global'], ['--group', group.id], ['--project', projects[0].id]]
  template.forEach(({ id }, i) => cli(source, root, 'template', 'attach', id, ...templateScopes[i]))
  function add(label, scope, extra = []) {
    const token = marker()
    const row = json(source, root, 'add', ...scope, '--title', label, '--content', token, '--summary', `${label} summary`, '--tags', 'demo,workspace', ...extra)
    return { id: row.id, token }
  }
  const profile = add('Global owner profile', ['--global'], ['--category', 'overview'])
  const preference = add('Global preference', ['--global'], ['--category', 'preferences', '--topic', 'Team Workflow'])
  const shared = add('Platform contract', ['--group', group.id], ['--category', 'contracts', '--topic', 'HTTP Interface'])
  const templates = template.map(({ id }, i) => add(`Playbook item ${i}`, ['--template', id]))
  const owned = projects.map((project, i) => [add(`${projectNames[i]} implementation`, ['--project', project.id], ['--topic', 'Local Design']),
    add(`${projectNames[i]} history`, ['--project', project.id], ['--tier', 'episodic'])])
  const web = ['--project', projects[0].id]
  const machine = add('Machine-only', web, ['--locality', 'machine'])
  const candidate = add('Review-only', web), superseded = add('Historical version', web)
  const summary = add('Session summary', web, ['--tier', 'episodic', '--locality', 'machine'])
  const sessionToken = marker(), sessionId = 'synthetic-session-id'
  database(source, (db) => {
    db.prepare("UPDATE memories SET status='candidate' WHERE id=?").run(candidate.id)
    db.prepare("UPDATE memories SET status='superseded' WHERE id=?").run(superseded.id)
    const { machine_id } = db.prepare('SELECT machine_id FROM memories WHERE id=?').get(machine.id)
    const time = new Date().toISOString()
    db.prepare(`INSERT INTO sessions(id,source_agent,external_session_id,project_id,machine_id,cwd,title,started_at,last_event_at)
      VALUES(?,'synthetic',?,?,?,?,?,?,?)`).run(sessionId, sessionId, projects[0].id, machine_id, from[0], sessionToken, time, time)
    db.prepare("UPDATE memories SET memory_kind='session_summary',category='session_summary',source_session_id=? WHERE id=?").run(sessionId, summary.id)
  })
  const excluded = [machine, candidate, superseded, summary, { id: sessionId, token: sessionToken }]
  const file = join(root, 'workspace.json')
  cli(source, root, 'export', file, '--all')
  const wire = readFileSync(file, 'utf8'), bundle = JSON.parse(wire)
  assert.equal(bundle.bundle_version, 1)
  assert.deepEqual(bundle.workspace, { id: 'default', name: 'default' })
  assert.equal(bundle.memories.length, 10)
  assert.equal(bundle.memories.find(({ id }) => id === preference.id).topic, 'Team Workflow')
  assert.deepEqual(bundle.memories.find(({ id }) => id === shared.id).tags, ['demo', 'workspace'])
  for (const value of [...from, ...excluded.flatMap(({ id, token }) => [id, token]), 'bindings', 'machine_id', 'source_session_id', 'evidence_json', 'supersedes_id'])
    assert.ok(!wire.includes(value), 'Excluded state appeared in export')
  const preview = json(target, root, 'import', file, '--dry-run')
  assert.equal(preview.canApply, true)
  assert.equal(preview.memories.created, bundle.memories.length)
  assert.ok(!existsSync(target.GHOSTMEM_HOME))
  const imported = json(target, root, 'import', file)
  assert.equal(imported.committed, true)
  const config = () => json(target, root, 'config', 'show')
  assert.ok(config().projects.every(({ bindings }) => bindings.length === 0))
  assert.equal(json(target, root, 'doctor').fts5, 'ok')
  const before = history(target)
  const initialYaml = readFileSync(join(target.GHOSTMEM_HOME, 'config.yaml'), 'utf8')
  const repeated = json(target, root, 'import', file)
  assert.equal(repeated.committed, false)
  assert.equal(repeated.memories.unchanged, bundle.memories.length)
  assert.deepEqual(history(target), before)
  assert.equal(readFileSync(join(target.GHOSTMEM_HOME, 'config.yaml'), 'utf8'), initialYaml)
  mark('portableRoundTrip')

  const repos = projectNames.map((name, i) => repo(join(root, 'target'), name, target, alternateOrigin[i]))
  for (const [i, cwd] of repos.entries()) await withMcp(target, cwd, async (call) => {
    const context = await call('memory_context')
    assert.equal(context.project.id, projects[i].id)
    assert.equal(context.project.repo_identity, `example.invalid/acme/${projectNames[i]}`)
    assert.deepEqual(context.workspace, { id: 'default', name: 'default' })
  })
  const bindings = config().projects
  assert.equal(bindings.length, 2)
  for (const [i, cwd] of repos.entries()) assert.deepEqual(bindings.find(({ id }) => id === projects[i].id).bindings.map(({ path }) => path), [cwd])
  assert.equal(json(target, root, 'import', file, '--on-conflict', 'update').committed, false)
  assert.deepEqual(config().projects, bindings)
  assert.deepEqual(history(target), before)
  mark('repositoryBindings')

  async function verifyContext(i, globalRead) {
    const peer = 1 - i, cwd = repos[i]
    const allowed = [shared, templates[1], ...owned[i], ...(i === 0 ? [templates[2]] : []),
      ...(globalRead ? [profile, preference, templates[0]] : [])]
    const denied = [...owned[peer], ...excluded, ...(i === 1 ? [templates[2]] : []),
      ...(!globalRead ? [profile, preference, templates[0]] : [])]
    await withMcp(target, cwd, async (call) => {
      const context = await call('memory_context')
      assert.equal(context.policies.allow_global_read, globalRead)
      assert.equal(context.project.id, projects[i].id)
      const [platform] = context.groups
      assert.equal(platform.id, group.id)
      assert.ok(platform.description.includes(group.description))
      assert.deepEqual(platform.members.map(({ id, current, paths }) => [id, current, paths]),
        [[projects[i].id, true, [cwd]], [projects[peer].id, false, [repos[peer]]]])
      for (const [index, member] of platform.members.entries()) assert.ok(member.description.includes(roles[index === 0 ? i : peer]))
      assert.deepEqual(new Set(context.templates.map(({ id }) => id)), new Set([
        template[1].id, ...(i === 0 ? [template[2].id] : []), ...(globalRead ? [template[0].id] : []),
      ]))
      const results = await call('memory_read', { ids: allowed.map(({ id }) => id) })
      assert.equal(results.length, allowed.length)
      for (const [index, result] of results.entries()) assert.ok(result.content.includes(allowed[index].token))
      for (const { id, token } of allowed) {
        const hits = await call('memory_search', { query: token, compact: false, layers: ['core', 'episodic', 'transcript'] })
        assert.deepEqual(hits.map((hit) => hit.id), [id])
      }
      for (const { id, token } of denied) {
        assert.deepEqual(await call('memory_search', { query: token, layers: ['core', 'episodic', 'transcript'] }), [])
        assert.match(await call('memory_read', { ids: [id] }, true), /denied/i)
      }
      assert.match(await call('memory_read', { session_id: sessionId }, true), /denied/i)
      for (const [tool, args] of [['memory_context', {}], ['memory_search', { query: owned[peer][0].token }], ['memory_read', { ids: [owned[peer][0].id] }]])
        assert.match(await call(tool, { ...args, cwd: repos[peer] }, true), /outside authorized boundary/)
    })
    const projection = join(cwd, '.memory'), documents = markdown(projection)
    const members = readFileSync(join(projection, 'groups/demo-platform/members.md'), 'utf8')
    const index = readFileSync(join(projection, 'index.md'), 'utf8')
    assert.ok(index.includes('groups/demo-platform/members.md'))
    assert.ok(members.includes(`${projectNames[i]}（当前项目）`))
    for (const text of [...roles, ...repos, group.description]) assert.ok(members.includes(text))
    for (const item of allowed.filter(({ id }) => id !== owned[i][1].id)) assert.ok(documents.includes(item.token), 'Expected projected memory is missing')
    for (const item of denied) assert.ok(!documents.includes(item.token), 'Unexpected private memory in projection')
  }
  for (const i of repos.keys()) await verifyContext(i, true)
  mark('stdioMcpIsolation')
  mark('projectionIsolation')
  cli(target, root, 'config', 'set', 'scopes.allow_global_read', 'false')
  for (const i of repos.keys()) await verifyContext(i, false)
  assert.equal(json(target, root, 'import', file).committed, false)
  assert.equal(config().scopes.allow_global_read, false)
  const fallback = repo(join(root, 'target'), 'explicit-fallback', target)
  cli(target, root, 'config', 'set', 'integration.auto_register', 'false')
  await withMcp(target, fallback, async (call) => assert.notEqual((await call('memory_context')).status, 'linked'))
  cli(target, root, 'link', fallback, '--project', projects[0].id, '--mode', 'mcp-only')
  await withMcp(target, fallback, async (call) => assert.equal((await call('memory_context')).project.id, projects[0].id))
  cli(target, root, 'config', 'set', 'scopes.allow_global_read', 'true')
  mark('localPolicyAndExplicitLink')
  return { target, repos, privateMemories: owned.map(([core]) => core), projectNames }
}

function hostMetadata() {
  function metadata(path, identityOnly = false) {
    try {
      const stat = lstatSync(join(hostHome, path), { bigint: true })
      return identityOnly ? [stat.ino, stat.mode] : [stat.ino, stat.size, stat.mode, stat.mtimeNs, stat.ctimeNs]
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return null
    }
  }
  return {
    config: ['.config/opencode/opencode.json', '.ghostmem/config.yaml', '.ghostmem/machine.json'].map((path) => metadata(path)),
    stateDirectory: metadata('.ghostmem', true),
    state: ['memory.db', 'memory.db-wal', 'memory.db-shm', 'coordination.db'].map((file) => metadata(`.ghostmem/${file}`)),
  }
}

function writeOpenCodeConfig(env, cwd, majorVersion, provider) {
  const ghostmem = { type: 'local', command: [node, dist, 'mcp', '--cwd', cwd] }
  const config = { $schema: 'https://opencode.ai/config.json', autoupdate: false, share: 'disabled',
    mcp: majorVersion >= 2 ? { servers: { ghostmem } } : { ghostmem: { ...ghostmem, enabled: true } },
    permission: { '*': 'deny', ghostmem_memory_search: 'allow' }, ...(provider ? { provider } : {}),
  }
  writeFileSync(env.OPENCODE_CONFIG, JSON.stringify(config), { mode: 0o600 })
}

async function localModel() {
  // Query only an Ollama process on loopback, with no authorization headers.
  try {
    const response = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1500), redirect: 'error' })
    if (!response.ok) return
    const { models } = await response.json()
    const model = models?.[0]?.name
    if (typeof model === 'string' && /^[\w./:-]{1,120}$/.test(model)) return model
  } catch { /* no isolated local provider */ }
}

async function withPrivateOpenCode(env, cwd, verify) {
  const [program, args] = executable(openCodeBin, ['serve', '--hostname', '127.0.0.1', '--port', '0'])
  const child = spawn(program, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  const closed = new Promise((resolve) => child.once('close', resolve))
  let output = '', started
  const deadline = Date.now() + 10_000
  const collect = (chunk) => {
    output = (output + chunk.toString('utf8')).slice(-8192)
    started ??= /server listening on (http:\/\/127\.0\.0\.1:\d+)[\r\n]+server password ([\w-]+)/i.exec(output)
  }
  child.stdout.on('data', collect)
  child.stderr.on('data', collect)
  let error
  child.on('error', (failure) => { error = failure })
  try {
    while (!started && !error && child.exitCode === null && Date.now() < deadline) await delay(50)
    if (!started) throw Error('Isolated OpenCode server did not start')
    const [, url, password] = started
    await verify({ ...env, OPENCODE_PASSWORD: password }, ['--server', url])
  } finally {
    child.kill()
    const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
    try { await closed } finally { clearTimeout(kill) }
  }
}

async function connected(env, cwd, connectionArgs) {
  const deadline = Date.now() + 10_000
  do {
    const output = run(openCodeBin, ['mcp', 'list', ...connectionArgs], env, cwd).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    if (/✓\s+ghostmem\s+connected\b/.test(output)) return
    await delay(200)
  } while (Date.now() < deadline)
  throw Error(`${basename(cwd)}: OpenCode did not report GhostMem connected`)
}

async function verifyRealOpenCode(roundTrip, report) {
  const { target, repos, privateMemories } = roundTrip
  const version = run(openCodeBin, ['--version'], target, repos[0]).trim()
  const semver = /^(?:opencode\s+v?)?(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)$/i.exec(version)?.[1]
  assert.ok(semver, 'Unrecognized OpenCode version output')
  report.openCode.version = semver
  const majorVersion = Number(semver.split('.')[0])
  const help = run(openCodeBin, ['run', '--help'], target, repos[0])
  const model = help.includes('--format') && help.includes('--model') ? await localModel() : undefined
  const provider = model ? { ollama: { npm: '@ai-sdk/openai-compatible', name: 'Local Ollama', options: { baseURL: 'http://127.0.0.1:11434/v1' }, models: { [model]: { name: model, tool_call: true } } } } : undefined
  for (const [i, cwd] of repos.entries()) {
    const env = { ...target, OPENCODE_CONFIG: join(target.OPENCODE_CONFIG_DIR, `${projectNames[i]}.json`) }
    writeOpenCodeConfig(env, cwd, majorVersion, provider)
    const verify = async (env, connectionArgs) => {
      await connected(env, cwd, connectionArgs)
      report.openCode.connections[projectNames[i]] = 'PASS'
      if (!model) return
      const { token, id } = privateMemories[i]
      const prompt = `Call ghostmem_memory_search exactly once with query ${token} and compact false. Return the memory ID. Do not use other tools.`
      const result = command(openCodeBin, ['run', ...connectionArgs, '--format', 'json', '--model', `ollama/${model}`, prompt], env, cwd, 55_000)
      const events = result.stdout?.split('\n').flatMap((line) => {
        try { return [JSON.parse(line)] } catch { return [] }
      }) ?? []
      if (result.error || result.status !== 0 || events.some(({ type }) => type === 'error')) return
      const used = events.some(({ type, part }) => type === 'tool_use' && part?.tool === 'ghostmem_memory_search' &&
        part.state?.status === 'completed' && JSON.stringify(part.state?.output).includes(id))
      assert.ok(used, `${projectNames[i]}: OpenCode completed without a verified GhostMem tool result`)
      report.openCode.toolRepos[projectNames[i]] = 'PASS'
    }
    // OpenCode 2 starts its MCP clients asynchronously. Keep the isolated server alive between status checks.
    if (majorVersion >= 2) await withPrivateOpenCode(env, cwd, verify)
    else await verify(env, [])
  }
  report.openCode.toolExecution = Object.keys(report.openCode.toolRepos).length === repos.length ? 'PASS' : 'SKIPPED_PROVIDER_UNAVAILABLE'
}

async function main() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-opencode-verify-')))
  const report = { schemaVersion: 1, result: 'FAIL', deterministic: {},
    openCode: { version: null, connections: {}, toolExecution: 'NOT_RUN', toolRepos: {} },
    hostAccess: process.platform === 'darwin' ? 'OS_SANDBOX' : 'ISOLATED_ENVIRONMENT',
    hostConfigMetadata: 'NOT_CHECKED', hostDbMetadata: 'NOT_CHECKED' }
  let stage = 'deterministic workspace round-trip'
  try {
    const hostBefore = hostMetadata()
    try {
      const roundTrip = await verifyWorkspaceRoundTrip(root, (name) => { report.deterministic[name] = 'PASS' })
      stage = 'real OpenCode verification'
      await verifyRealOpenCode(roundTrip, report)
    } finally {
      const hostAfter = hostMetadata()
      report.hostConfigMetadata = 'FAIL'
      assert.deepEqual(hostAfter.config, hostBefore.config, 'Host config metadata changed during verification')
      assert.deepEqual(hostAfter.stateDirectory, hostBefore.stateDirectory, 'Host state directory identity changed')
      report.hostConfigMetadata = 'UNCHANGED'
      try {
        assert.deepEqual(hostAfter.state, hostBefore.state)
        report.hostDbMetadata = 'UNCHANGED'
      } catch {
        report.hostDbMetadata = 'EXTERNAL_ACTIVITY_OBSERVED'
        assert.equal(report.hostAccess, 'OS_SANDBOX', 'Host database changed while using environment-only isolation')
      }
    }
    report.result = 'PASS'
  } catch (error) {
    report.failedStage = report.hostConfigMetadata === 'FAIL' ? 'host config metadata' : stage
    if (error instanceof Error && !('actual' in error)) console.error(error.message)
    process.exitCode = 1
  } finally {
    rmSync(root, { recursive: true, force: true })
    mkdirSync(dirname(reportPath), { recursive: true })
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
    console.table({ ...report.deterministic, ...report.openCode.connections, openCodeVersion: report.openCode.version,
      openCodeTools: report.openCode.toolExecution, hostConfigMetadata: report.hostConfigMetadata,
      hostDbMetadata: report.hostDbMetadata, result: report.result })
    if (report.failedStage) console.error(`Verification failed during ${report.failedStage}.`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main()
