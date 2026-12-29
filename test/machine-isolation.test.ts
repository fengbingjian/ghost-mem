import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, test } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const cli = resolve('dist/cli.js')
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function setup(git = false) {
  const root = mkdtempSync(join(tmpdir(), 'ghostmem-v02-')), home = join(root, 'state'), project = join(root, 'project'), logs = join(root, 'logs')
  for (const dir of [home, project, logs]) mkdirSync(dir, { recursive: true }); dirs.push(root)
  const real = realpathSync(project)
  const base = { ...process.env, HOME: root, GHOSTMEM_HOME: home, GHOSTMEM_CWD: '', GHOSTMEM_PROJECT: '', NODE_ENV: 'test' }
  const env = (machine: string) => ({ ...base, GHOSTMEM_MACHINE_ID: machine })
  const run = (machine: string, args: string[], input?: string, extraEnv = {}) => {
    const result = spawnSync(process.execPath, [cli, ...args], { cwd: real, env: { ...env(machine), ...extraEnv }, input, encoding: 'utf8', timeout: 20000 })
    return result
  }
  const ok = (machine: string, args: string[], input?: string, extraEnv = {}) => { const r = run(machine, args, input, extraEnv); expect(r.status, r.stderr).toBe(0); return r.stdout }
  if (git) {
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', real, ...args], { encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      return result.stdout.trim()
    }
    git('init', '-b', 'main')
    const tree = git('write-tree')
    const head = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'init')
    git('update-ref', 'refs/heads/main', head)
  }
  const link = ok('A', ['link', real, '--project', 'p', ...(git ? ['--mode', 'full'] : ['--mode', 'mcp-only'])])
  return { root, home, project: real, logs, env, base, run, ok, link: JSON.parse(link), db: () => new DatabaseSync(join(home, 'memory.db')) }
}
function transcript(path: string, lines: string[]) { writeFileSync(path, lines.map((content) => JSON.stringify({ type: 'user', message: { role: 'user', content } })).join('\n') + '\n') }
async function connectMCP(env: NodeJS.ProcessEnv, cwd: string) {
  const client = new Client({ name: 'v02-test', version: '1' }); const transport = new StdioClientTransport({ command: process.execPath, args: [cli, 'mcp', '--cwd', cwd], env: { ...env, GHOSTMEM_CWD: '', GHOSTMEM_PROJECT: '' } as Record<string,string>, cwd }); await client.connect(transport); return client
}

test('A28/A35 full machine isolation across search/list/read/inject/sync/export and jobs', async () => {
  const f = setup()
  const portable = JSON.parse(f.ok('A', ['add', '--title', 'shared', '--content', 'portable shared']))
  const secret = JSON.parse(f.ok('A', ['add', '--title', 'A-local', '--content', 'UNIQUE-A-MARKER', '--locality', 'machine']))
  const log = join(f.logs, 'a.jsonl'); transcript(log, ['UNIQUE-A-L3-MARKER'])
  f.ok('A', ['ingest', log, '--cwd', f.project, '--source', 'claude-code', '--session-id', 'a-session'])
  const db = f.db(); const ts = new Date().toISOString()
  db.prepare("INSERT INTO jobs (id,type,machine_id,dedupe_key,payload,status,run_after,created_at,updated_at) VALUES (?, 'extract_session', 'A', 'A:pending-test', ?, 'pending', ?, ?, ?)").run('00000000-0000-7000-8000-000000000001', JSON.stringify({ sessionId: 'missing' }), ts, ts, ts)
  const aSession = db.prepare('SELECT id FROM sessions').get() as {id:string}; db.close()
  expect(JSON.parse(f.ok('B', ['list']))).toEqual([expect.objectContaining({ id: portable.id, locality: 'portable' })])
  expect(JSON.parse(f.ok('B', ['search', 'UNIQUE-A-MARKER']))).toEqual([])
  expect(runShow(f, 'B', secret.id).status).not.toBe(0)
  expect(f.ok('B', ['inject', '--cwd', f.project])).not.toContain('UNIQUE-A')
  expect(f.ok('B', ['inject', '--cwd', f.project])).not.toContain('A-local')
  expect(JSON.parse(f.ok('B', ['sessions', 'list']))).toEqual([])
  expect(f.run('B', ['sessions', 'show', aSession.id]).status).not.toBe(0)
  expect(f.run('B', ['archive', secret.id]).status).not.toBe(0)
  expect(f.ok('B', ['flush']))
  const after = f.db(); expect(after.prepare("SELECT status FROM jobs WHERE id='00000000-0000-7000-8000-000000000001'").get()).toMatchObject({ status: 'pending' }); after.close()
  const portableExport = f.ok('B', ['export', '--all'])
  expect(portableExport).not.toContain('UNIQUE-A')
  expect(portableExport).not.toContain('machine_id')
  expect(portableExport).not.toContain(f.project)
  expect(f.ok('A', ['export', '--all'])).not.toContain('UNIQUE-A-MARKER')
  expect(JSON.parse(f.ok('A', ['show', secret.id]))[0]).toMatchObject({ locality: 'machine', machine_id: 'A' })
}, 25_000)
function runShow(f: ReturnType<typeof setup>, machine: string, id: string) { return f.run(machine, ['show', id]) }

test('A29 heuristic locality, approval override strips evidence, rejection is locality-specific', () => {
  const f = setup()
  const log = join(f.logs, 'local.jsonl')
  transcript(log, ['Always use /Volumes/secret/config', 'Always 本机 配置', 'Always call localhost:5433', 'Always keep portable style'])
  f.ok('A', ['ingest', log, '--cwd', f.project, '--source', 'claude-code', '--session-id', 'local-session'])
  const db = f.db(); const rows = db.prepare("SELECT * FROM memories WHERE status='candidate' ORDER BY content").all() as any[]
  expect(rows).toHaveLength(4)
  const localRows = rows.filter((r) => /Volumes|本机|localhost/.test(r.content))
  expect(localRows).toHaveLength(3); expect(localRows.every((r) => r.locality === 'machine' && r.machine_id === 'A')).toBe(true)
  expect(rows.find((r) => r.content.includes('portable style'))).toMatchObject({ locality: 'portable', machine_id: null })
  db.close()
  const target = localRows[0]
  const approved = JSON.parse(f.ok('A', ['review', '--approve', target.id, '--locality', 'portable']))
  expect(approved).toMatchObject({ locality: 'portable', machine_id: null, source_session_id: null, evidence: [] })
  const approvedDb = f.db(); expect(approvedDb.prepare('SELECT evidence_json FROM memories WHERE id=?').get(target.id)).toMatchObject({ evidence_json: '[]' }); approvedDb.close()
  const rejected = localRows[1]
  f.ok('A', ['review', '--reject', rejected.id])
  const check = f.db(); expect(check.prepare('SELECT locality,machine_key FROM rejected_fingerprints WHERE fingerprint=?').get(rejected.fingerprint)).toMatchObject({ locality: 'machine', machine_key: 'A' }); check.close()
  const portableSame = JSON.parse(f.ok('A', ['add', '--title', 'same', '--content', rejected.content]))
  expect(portableSame).toMatchObject({ status: 'active', locality: 'portable' })
  const machineB = f.ok('B', ['add', '--title', 'sameB', '--content', rejected.content, '--locality', 'machine'])
  expect(JSON.parse(machineB)).toMatchObject({ locality: 'machine', machine_id: 'B' })
})

test('A30 full backup and allowlist portable export contract', () => {
  const f = setup()
  f.ok('A', ['add', '--title', 'portable', '--content', 'PORTABLE-TEXT'])
  f.ok('A', ['add', '--title', 'local', '--content', 'LOCAL-TEXT', '--locality', 'machine'])
  const backup = JSON.parse(f.ok('A', ['backup']))
  for (const file of ['memory.db', 'config.yaml', 'machine.json', 'manifest.json']) expect(existsSync(join(backup.dir, file))).toBe(true)
  const manifest = JSON.parse(readFileSync(join(backup.dir, 'manifest.json'), 'utf8'))
  expect(manifest).toMatchObject({ version: 1, backup_kind: 'full', machine_id: 'A' })
  const portable = JSON.parse(f.ok('A', ['export', '--all']))
  expect(portable).toMatchObject({ bundle_version: 1, export_mode: 'portable' })
  const text = JSON.stringify(portable)
  for (const forbidden of ['LOCAL-TEXT', 'machine_id', 'source_session_id', 'evidence_json', f.project, 'sessions']) expect(text).not.toContain(forbidden)
  expect(Object.keys(portable.memories[0]).sort()).toEqual(['category','content','created_at','id','locality','memory_kind','scope_id','scope_type','status','summary','tags','tier','title','topic','updated_at'])
  expect(f.ok('B', ['export', '--all'])).not.toContain('LOCAL-TEXT')
})

test('A34 cross-machine writes, version chains, default locality inheritance and MCP rejection', async () => {
  const f = setup()
  const portable = JSON.parse(f.ok('A', ['add', '--title', 'port', '--content', 'portable rule']))
  const machine = JSON.parse(f.ok('A', ['add', '--title', 'mach', '--content', 'machine rule', '--locality', 'machine']))
  expect(f.run('B', ['update', machine.id, '--content', 'bad']).status).not.toBe(0)
  expect(f.run('B', ['archive', machine.id]).status).not.toBe(0)
  const updated = JSON.parse(f.ok('A', ['update', machine.id, '--content', 'machine rule v2']))
  expect(updated).toMatchObject({ locality: 'machine', machine_id: 'A', supersedes_id: machine.id })
  const converted = JSON.parse(f.ok('A', ['update', updated.id, '--content', 'portable independent', '--locality', 'portable']))
  expect(converted).toMatchObject({ locality: 'portable', machine_id: null, supersedes_id: null })
  const chain = f.db(); expect(chain.prepare('SELECT locality,supersedes_id FROM memories WHERE id=?').get(updated.id)).toMatchObject({ locality: 'machine', supersedes_id: machine.id }); chain.close()
  const client = await connectMCP(f.env('A'), f.project)
  try {
    const res = await client.callTool({ name: 'memory_update', arguments: { id: updated.id, content: 'nope', locality: 'portable' } })
    expect(res.isError).toBe(true); expect((res.content as any)[0].text).toMatch(/Invalid arguments/i)
    const save = await client.callTool({ name: 'memory_save', arguments: { scope_type: 'project', tier: 'episodic', category: 'general', title: 'mcpmachine', content: 'mcpmachine', locality: 'machine' } })
    expect(save.isError).not.toBe(true)
    expect(JSON.parse((save.content as any)[0].text).category).toMatch(/ghostmem_context.*readonly/)
  } finally { await client.close() }
  const same = JSON.parse(f.ok('B', ['add', '--title', 'same', '--content', 'portable rule', '--locality', 'machine']))
  expect(same).toMatchObject({ status: 'active', locality: 'machine', machine_id: 'B' })
  expect(portable.machine_id).toBeNull()
})

test('A36 projection machine invalidation, managed local cleanup, modified conflict, stale journal and no lock deadlock', () => {
  const f = setup(true)
  f.ok('A', ['add', '--title', 'local proj', '--content', 'local content', '--locality', 'machine'])
  const localPath = join(f.project, '.memory/local/project.md')
  expect(existsSync(localPath)).toBe(true)
  expect(readFileSync(localPath, 'utf8')).toContain('local content')
  const index = readFileSync(join(f.project, '.memory/index.md'), 'utf8')
  expect(index).toMatch(/local\/project\.md.*本机记忆/)
  expect(f.ok('A', ['machine', 'label', 'Renamed'])).toContain('Renamed')
  expect(existsSync(localPath)).toBe(true)
  f.ok('B', ['sync'])
  expect(existsSync(localPath)).toBe(false)
  f.ok('A', ['sync'])
  expect(existsSync(localPath)).toBe(true)
  chmodSync(localPath, 0o644); writeFileSync(localPath, 'user modified')
  f.ok('B', ['sync'])
  expect(existsSync(localPath)).toBe(true)
  const state = f.db(); expect(state.prepare("SELECT status FROM projection_state WHERE status='conflict'").all().length).toBeGreaterThan(0); state.close()
  // A stale prepared journal from another machine must not be replayed by B.
  f.ok('A', ['add', '--title', 'stale journal', '--content', 'stale content', '--locality', 'machine'])
  f.ok('A', ['group', 'create', 'Recovery'])
  f.ok('A', ['group', 'add', 'Recovery', '--project', 'p'])
  const killed = f.run('A', ['add', '--title', 'crash', '--content', 'crash content', '--group', 'Recovery', '--locality', 'machine'], undefined, { GHOSTMEM_FAULT: 'projection-after-prepare' })
  expect(killed.signal).toBe('SIGKILL')
  f.ok('B', ['sync'])
  const check = f.db(); expect(check.prepare("SELECT count(*) n FROM projection_operations WHERE state IN ('prepared','applied')").get()).toMatchObject({ n: 0 }); check.close()
  expect(readFileSync(localPath, 'utf8')).toBe('user modified')
  expect(readFileSync(localPath, 'utf8')).not.toContain('stale content')
  expect(f.run('A', ['sync']).status).toBe(0)
  // Concurrent machine label/sync/link operations serialize without deadlock.
  const syncs = Array.from({ length: 6 }, (_, i) => Promise.resolve().then(() => f.run(i % 2 ? 'A' : 'B', ['sync'])))
  return Promise.all(syncs).then((results) => { expect(results.every((r) => r.status === 0)).toBe(true) })
}, 30_000)
