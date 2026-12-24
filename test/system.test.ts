import { test, expect, beforeEach, afterEach } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  readdirSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  renameSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync, execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { parse, stringify } from 'yaml'
import { build } from 'tsup'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
let root: string,
  home: string,
  cwd: string,
  file: string,
  env: Record<string, string>,
  client: Client | undefined,
  daemon = false
import { uuid, hash } from '../src/util.js'
const cli = resolve('dist/cli.js'),
  node = process.execPath
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ghostmem-system-'))
  home = join(root, 'state')
  cwd = join(root, 'repo')
  mkdirSync(cwd)
  file = join(home, 'config.yaml')
  env = {
    ...process.env,
    HOME: root,
    XDG_CONFIG_HOME: join(root, '.config'),
    CLAUDE_CONFIG_DIR: join(root, '.claude'),
    CODEX_HOME: join(root, '.codex'),
    OPENCODE_CONFIG: join(root, '.config', 'opencode', 'opencode.json'),
    GHOSTMEM_HOME: home,
    GHOSTMEM_CWD: '',
    GHOSTMEM_PROJECT: '',
    NODE_ENV: 'test',
    GIT_CONFIG_NOSYSTEM: '1',
  }
})
async function until(fn: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return
    await wait(50)
  }
  throw Error('timeout waiting for condition')
}
afterEach(async () => {
  await client?.close()
  client = undefined
  if (daemon) {
    run('daemon', 'stop')
    await until(() => !existsSync(join(home, 'daemon.pid')))
    daemon = false
  }
  rmSync(root, { recursive: true, force: true })
})
const raw = (...args: string[]) =>
  execFileSync(node, [cli, ...args], {
    env,
    cwd,
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 15000,
  })
const run = (...args: string[]) => JSON.parse(raw(...args))
const read = () => readFileSync(file, 'utf8')
function rows(sql: string) {
  const db = new DatabaseSync(join(home, 'memory.db'))
  try {
    return db.prepare(sql).all()
  } finally {
    db.close()
  }
}
function git(dir: string, ...args: string[]) {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      '-c',
      'protocol.file.allow=always',
      ...args,
    ],
    { cwd: dir, env, stdio: 'pipe' },
  )
}
async function connect() {
  client = new Client({ name: 'system', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: node,
      args: [cli, 'mcp', '--cwd', cwd],
      env,
      cwd,
    }),
  )
}
const rpc = (name: string, args = {}) =>
  client!.callTool({ name, arguments: args })
const add = (title: string, ...args: string[]) =>
  run('add', '--title', title, '--content', title, ...args)
function attach() {
  run('group', 'create', 'foo')
  run('group', 'add', 'foo')
}
function session() {
  const path = join(root, 'log.jsonl')
  writeFileSync(
    path,
    JSON.stringify({ role: 'user', content: 'Please review the release' }) +
      '\n',
  )
  run('ingest', path)
}

test('A01 two CLI mutations serialize, AST preserves comments, manual edit wins conflict', async () => {
  run('link', '--mode', 'mcp-only')
  run('group', 'create', 'one')
  run('group', 'create', 'two')
  writeFileSync(file, '# keep\n' + read())
  await Promise.all(
    ['one', 'two'].map((g) =>
      promisify(execFile)(node, [cli, 'group', 'add', g], { cwd, env }),
    ),
  )
  expect(parse(read()).projects[0].groups).toHaveLength(2)
  expect(read()).toContain('# keep')
  const child = promisify(execFile)(node, [cli, 'group', 'create', 'three'], {
    cwd,
    env: { ...env, GHOSTMEM_PAUSE: 'config-before-rename' },
  }).catch((e) => String(e))
  await until(() => existsSync(join(home, 'config-before-rename.paused')))
  const changed = read() + '# external\n'
  writeFileSync(file, changed)
  writeFileSync(join(home, 'config-before-rename.resume'), '')
  expect(await child).toContain('config conflict')
  expect(read()).toBe(changed)
})
test('A02 manual edit observed by running daemon and MCP, YAML remains byte-identical', async () => {
  git(cwd, 'init')
  run('link')
  await connect()
  expect(run('daemon', 'start').running).toBe(true)
  daemon = true
  expect(JSON.stringify(await rpc('memory_context'))).toContain('repo')
  const c = parse(read())
  c.projects[0].name = 'NewProjectName'
  const yaml = '# do not rewrite\n' + stringify(c)
  writeFileSync(file, yaml)
  expect(JSON.stringify(await rpc('memory_context'))).toContain(
    'NewProjectName',
  )
  await until(() =>
    readFileSync(join(cwd, '.memory/index.md'), 'utf8').includes(
      'NewProjectName',
    ),
  )
  expect(read()).toEqual(yaml)
})
test('A03 malformed YAML fails closed on CLI and existing connection without DB changes', async () => {
  run('link')
  add('hidden')
  await connect()
  const before = rows('SELECT * FROM memories')
  writeFileSync(file, 'projects: [\n')
  expect(() => run('list')).toThrow(/config-invalid/)
  expect(() => add('oops')).toThrow(/config-invalid/)
  const r = await rpc('memory_search', { query: 'hidden' })
  expect(r.isError).toBe(true)
  expect(JSON.stringify(r)).not.toContain('hidden')
  expect(raw('inject')).toBe('')
  expect(rows('SELECT * FROM memories')).toEqual(before)
})
test('A04 unlink preserves previous project memories and session attribution', () => {
  const p = run('link')
  const a = add('remember')
  session()
  run('unlink')
  expect(() => run('show', a.id)).toThrow()
  expect(run('link', '--project', p.id).id).toBe(p.id)
  expect(run('show', a.id)[0].title).toBe('remember')
  expect(run('sessions', 'list')[0].project_id).toBe(p.id)
})
test('A05 new group named foo has a fresh identity', () => {
  run('link')
  attach()
  const a = add('private', '--group', 'foo')
  run('group', 'delete', 'foo')
  attach()
  expect(run('group', 'list')[0].id).not.toBe(a.scope_id)
  expect(() => run('show', a.id)).toThrow()
  expect(run('list')).toEqual([])
})
test('A06 20 independent SQLite writers blocked by a paused transaction, no lost or duplicate logical rows', async () => {
  run('link', '--mode', 'mcp-only')
  const outDir = join(root, 'dist')
  await build({
    entry: ['test/contention.ts'],
    config: false,
    removeNodeProtocol: false,
    silent: true,
    outDir,
    format: ['cjs'],
    outExtension: () => ({ js: '.cjs' }),
    noExternal: ['yaml', 'zod'],
  })
  const fixture = join(outDir, 'contention.cjs')
  const lock = promisify(execFile)(node, [fixture, 'hold'], {
    env: { ...env, GHOSTMEM_PAUSE: 'writer' },
  })
  await until(() => existsSync(join(home, 'writer.paused')))
  let ready = 0
  const results = Promise.all(
    Array.from(
      { length: 20 },
      (_, i) =>
        new Promise<string>((resolve) => {
          const child = spawn(node, [fixture, String(i)], { env })
          let err = ''
          child.stdout.once('data', () => ready++)
          child.stderr.on('data', (d) => (err += d))
          child.on('exit', (c) => resolve(c === 0 ? 'ok' : `${c} ${err}`))
        }),
    ),
  )
  try {
    await until(() => ready === 20)
  } finally {
    writeFileSync(join(home, 'writer.resume'), '')
  }
  await lock
  expect(await results).toEqual(Array(20).fill('ok'))
  expect(rows('SELECT * FROM processed_envelopes')).toHaveLength(20)
  expect(rows("SELECT * FROM memories WHERE status='candidate'")).toHaveLength(
    1,
  )
})
test('A03 CLI rejects a stale review list and a blocked write without side effects', async () => {
  run('link', '--mode', 'mcp-only')
  attach()
  await connect()
  const c = parse(read()),
    gid = c.groups[0].id
  const pending = await rpc('memory_save', {
    scope_type: 'group',
    scope_id: gid,
    tier: 'core',
    category: 'conventions',
    title: 'sensitive',
    content: 'private candidate',
    needs_review: true,
  })
  expect(pending.isError).not.toBe(true)
  expect(raw('review')).toContain('sensitive')
  const identity = rows('SELECT * FROM group_identities')
  for (const [checkpoint, args] of [
    ['memory-before-return', ['review']],
    [
      'memory-before-write',
      ['add', '--group', 'foo', '--title', 'bad', '--content', 'bad'],
    ],
  ] as const) {
    c.projects[0].groups = [gid]
    writeFileSync(file, stringify(c))
    const child = promisify(execFile)(node, [cli, ...args], {
      cwd,
      env: { ...env, GHOSTMEM_PAUSE: checkpoint },
    }).then(
      () => {
        throw Error('stale authorization accepted')
      },
      (e) => e,
    )
    await until(() => existsSync(join(home, checkpoint + '.paused')))
    const lock = new DatabaseSync(join(home, 'memory.db'))
    lock.exec('BEGIN IMMEDIATE')
    try {
      if (checkpoint === 'memory-before-write') {
        writeFileSync(join(home, checkpoint + '.resume'), '')
        await wait(100)
      }
      c.projects[0].groups = []
      writeFileSync(file, stringify(c))
      if (checkpoint === 'memory-before-return')
        writeFileSync(join(home, checkpoint + '.resume'), '')
    } finally {
      lock.exec('COMMIT')
      lock.close()
    }
    const error = await child
    expect(error.stdout).toBe('')
    expect(error.stderr).toMatch(/config conflict/)
    expect(rows('SELECT * FROM group_identities')).toEqual(identity)
    expect(rows('SELECT * FROM memories')).toHaveLength(1)
  }
})

test('daemon prunes only unchanged UUIDv7 receipts and never follows processed symlinks', async () => {
  run('link', '--mode', 'mcp-only')
  const outside = join(root, 'outside'),
    processed = join(home, 'processed')
  mkdirSync(outside)
  const trusted = uuid(),
    edited = uuid(),
    unknown = uuid(),
    alias = uuid()
  const db = new DatabaseSync(join(home, 'memory.db'))
  for (const id of [trusted, edited, alias])
    db.prepare('INSERT INTO processed_envelopes VALUES(?,?,?)').run(
      id,
      '2000-01-01',
      hash('original'),
    )
  db.close()
  for (const id of [trusted, edited, unknown, 'dead']) {
    const path = join(outside, id + '.json')
    writeFileSync(path, id === edited ? 'changed' : 'original')
    utimesSync(path, 1, 1)
  }
  symlinkSync(join(outside, unknown + '.json'), join(outside, alias + '.json'))
  symlinkSync(outside, processed, 'dir')
  daemon = true
  run('daemon', 'start')
  await wait(600)
  run('daemon', 'stop')
  await until(() => !existsSync(join(home, 'daemon.pid')))
  daemon = false
  expect(readdirSync(outside)).toHaveLength(5)
  unlinkSync(processed)
  renameSync(outside, processed)
  daemon = true
  run('daemon', 'start')
  await until(() => !existsSync(join(processed, trusted + '.json')))
  expect(readdirSync(processed).sort()).toEqual(
    [edited, unknown, alias, 'dead'].map((x) => x + '.json').sort(),
  )
  expect(rows('SELECT * FROM processed_envelopes')).toHaveLength(2)
})

test('CLI configuration, versioning, FTS maintenance, backup and workspace export', () => {
  run('link', '--mode', 'mcp-only')
  attach()
  run('group', 'create', 'second')
  run('group', 'add', 'second')
  run('group', 'add', 'foo')
  run('group', 'rename', 'foo', 'bar')
  run('config', 'set', 'scopes.allow_global_read', 'false')
  expect(run('config', 'get', 'scopes.allow_global_read')).toBe(false)
  const old = add('银河计划')
  const next = run('update', old.id, '--content', '星际计划')
  expect(run('show', old.id)[0].superseded_by).toBe(next.id)
  expect(run('doctor', '--rebuild').fts5).toBe('ok')
  expect(run('search', '星际')).toHaveLength(1)
  const { dir } = run('backup')
  const copy = new DatabaseSync(join(dir, 'memory.db'), { readOnly: true })
  expect(copy.prepare('SELECT * FROM memories').all()).toHaveLength(2)
  copy.close()
  expect(run('export', '--all').memories).toHaveLength(1)
  run('archive', next.id)
  expect(run('list')).toEqual([])
})

test('A11 nested repositories and submodules do not inherit parent access', () => {
  git(cwd, 'init')
  run('link')
  add('parent')
  const nested = join(cwd, 'nested')
  mkdirSync(nested)
  git(nested, 'init')
  const tree = git(nested, 'write-tree').toString().trim()
  const initial = git(nested, 'commit-tree', tree, '-m', 'initial').toString().trim()
  git(nested, 'update-ref', 'HEAD', initial)
  git(cwd, 'submodule', 'add', nested, 'child')
  for (const dir of [nested, join(cwd, 'child')]) {
    expect(() => run('list', '--cwd', dir)).toThrow(/unlinked/)
    expect(raw('inject', '--cwd', dir)).toBe('')
  }
})
test('A18 daemon stopped: CLI, MCP, capture, flush and searchable L3', async () => {
  run('link')
  expect(run('daemon', 'status').running).toBe(false)
  await connect()
  add('independent')
  expect(
    JSON.stringify(await rpc('memory_search', { query: 'independent' })),
  ).toContain('independent')
  const dir = join(root, '.claude/projects/test')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'run.jsonl')
  writeFileSync(
    path,
    '{"type":"user","message":{"role":"user","content":"check offline mode"}}\n',
  )
  execFileSync(
    node,
    [cli, 'hook', 'capture', '--source', 'claude-code', '--event', 'Stop'],
    {
      cwd,
      env: { ...env, CLAUDE_CONFIG_DIR: join(root, '.claude') },
      input: JSON.stringify({
        session_id: 'offline',
        cwd,
        transcript_path: path,
      }),
    },
  )
  expect(readdirSync(join(home, 'inbox'))).toHaveLength(1)
  run('flush')
  expect(run('search', 'offline', '--layers', 'transcript')).toHaveLength(1)
})
test('A20 npm pack and clean installation', () => {
  const output = execFileSync(node, ['scripts/smoke.mjs'], {
    encoding: 'utf8',
    timeout: 115000,
  })
  expect(output).toContain('hook-entry.js isolated capture OK')
}, 120000)
test('A22 Group revocation is immediate for MCP and live inject, sync cleans physical projections', async () => {
  git(cwd, 'init')
  run('link')
  attach()
  const a = add('SecretRule', '--group', 'foo')
  await connect()
  const rev = () => rows("SELECT value FROM meta WHERE key='memory_revision'")
  const before = rev()
  expect(raw('inject')).toContain('foo')
  expect(JSON.stringify(await rpc('memory_read', { ids: [a.id] }))).toContain(
    'SecretRule',
  )
  const c = parse(read())
  c.projects[0].groups = []
  writeFileSync(file, stringify(c))
  const dir = join(cwd, '.memory/groups/foo')
  expect(existsSync(dir)).toBe(true)
  expect(raw('inject')).not.toMatch(/foo|SecretRule/)
  expect((await rpc('memory_read', { ids: [a.id] })).isError).toBe(true)
  run('sync')
  expect(existsSync(dir)).toBe(false)
  expect(rev()).toEqual(before)
})
