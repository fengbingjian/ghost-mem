import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { hash, uuid } from '../src/util.js'

let root: string, child: ChildProcess
const base = '/api/import'
const target = { scope_type: 'global', scope_id: 'global', locality: 'portable' }

afterEach(async () => {
  if (child?.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM')
    await new Promise(resolve => child.once('close', resolve))
  }
  rmSync(root, { recursive: true, force: true })
})

async function setup() {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ghostmem-import-ui-')))
  const docs = join(root, 'docs')
  mkdirSync(docs)
  child = spawn(process.execPath, [resolve('dist/cli.js'), 'ui', '--port', '0', '--no-open', '--allow-root', docs], {
    cwd: root, env: { HOME: root, GHOSTMEM_HOME: join(root, 'state'), NODE_ENV: 'test', PATH: dirname(process.execPath) + ':/usr/bin:/bin',
      GHOSTMEM_AGENT_BIN_PI: resolve('test/fixtures/import-agent.mjs'), TMPDIR: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const url = await new Promise<URL>((resolve, reject) => {
    child.once('exit', reject)
    child.stdout!.on('data', data => {
      const link = String(data).match(/http:\/\/127\.0\.0\.1:\d+\/#token=\S+/)
      if (link) resolve(new URL(link[0]))
    })
  })
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Origin: url.origin }
  function call(method: string, path: string, body: unknown = {}, override: Record<string, string> = {}) {
    return new Promise<{ status: number; json: any; cookie: string }>((resolve, reject) => {
      const req = request(new URL(path, url), { method, headers: { ...headers, ...override } }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('end', () => resolve({ status: res.statusCode!, json: JSON.parse(text), cookie: res.headers['set-cookie']?.[0].split(';')[0] ?? '' }))
      })
      req.on('error', reject)
      req.end(method === 'GET' ? undefined : JSON.stringify(body))
    })
  }
  const auth = await call('POST', '/api/auth/bootstrap', { token: url.hash.slice(7) })
  expect(auth.status).toBe(200)
  headers.Cookie = auth.cookie
  headers['X-GhostMem-Session'] = auth.json.sessionProof
  headers['X-GhostMem-CSRF'] = auth.json.csrfToken
  async function ok(method: string, path: string, body?: unknown) {
    const response = await call(method, path, body)
    expect(response.status, JSON.stringify(response.json)).toBe(200)
    return response.json
  }
  return { call, ok, docs }
}

test('all import routes enforce authentication, Host, Origin, CSRF, JSON and the 1 MiB cap', async () => {
  const { call } = await setup()
  const session = base + '/sessions/' + uuid()
  const paths = [base + '/staging', base + '/sessions', ...['files','chunks','text','scan','cancel','cleanup','open-folder','apply'].map(action => session + '/' + action), session + '/proposals/' + uuid()]
  for (const path of [base + '/options', base + '/sessions', session]) {
    expect((await call('GET', path, {}, { Cookie: '' })).status).toBe(401)
    expect((await call('GET', path, {}, { 'X-GhostMem-Session': '' })).status).toBe(401)
    expect((await call('GET', path, {}, { Host: 'invalid.example' })).status).toBe(403)
  }
  for (const path of paths) {
    const method = path.includes('/proposals/') ? 'PATCH' : 'POST'
    for (const [header, status] of [[{ Cookie: '' }, 401], [{ 'X-GhostMem-CSRF': '' }, 403], [{ Host: 'invalid.example' }, 403],
      [{ Origin: 'https://example.invalid' }, 403], [{ 'Content-Type': 'multipart/form-data' }, 415]] as const)
      expect((await call(method, path, {}, header)).status).toBe(status)
    expect((await call(method, path, { text: 'x'.repeat(1024 * 1024) })).status).toBe(413)
  }
})

test('settings, both source kinds, upload, paste, detached worker, stale writes and repeated apply', async () => {
  const { call, ok, docs } = await setup()
  const options = await ok('GET', base + '/options')
  expect(options.agent.current).toBe('pi')
  await ok('PATCH', '/api/config', { expectedConfigHash: options.configHash, imports: { default_directory: docs },
    background_agent: { provider: 'pi', model: 'mock', timeout_seconds: 30 } })
  writeFileSync(join(docs, 'README.md'), 'Directory source')
  const directory = await ok('POST', base + '/sessions', { target, sourceKind: 'directory' })
  expect(directory.source_root).toBe(docs)
  expect((await call('POST', base + '/sessions', { target, sourceKind: 'directory', directory: root })).status).toBe(400)
  const row = await ok('POST', base + '/staging', { target })
  const path = base + '/sessions/' + row.id
  expect((await ok('GET', base + '/sessions')).sessions).toHaveLength(2)
  expect((await ok('POST', path + '/open-folder')).intercepted).toBe(true)
  for (const action of ['cleanup','open-folder']) expect((await call('POST', path + '/' + action, { path: docs })).status).toBe(400)
  const data = Buffer.from('File upload')
  const file = await ok('POST', path + '/files', { name: 'notes.txt', size: data.length, sha256: hash(data) })
  await ok('POST', path + '/chunks', { fileId: file.fileId, offset: 0, data: data.toString('base64'), sha256: hash(data) })
  await ok('POST', path + '/text', { text: 'Paste' })
  expect((await call('POST', path + '/scan', { expectedVersion: row.version })).status).toBe(409)
  const draft = await ok('GET', path)
  await ok('POST', path + '/scan', { expectedVersion: draft.version })
  const review = await vi.waitFor(async () => {
    const result = await ok('GET', path)
    expect(result.status).toBe('review')
    return result
  }, { timeout: 8000 })
  expect(review.coverage.processed).toHaveLength(2)
  const item = review.proposals[0]
  const edit = { expectedSessionVersion: review.version, expectedVersion: item.version, title: 'Edited title' }
  const url = path + '/proposals/' + item.id
  const updated = await ok('PATCH', url, edit)
  expect((await call('PATCH', url, edit)).status).toBe(409)
  const apply = { expectedSessionVersion: updated.version, proposals: [{ id: item.id, expectedVersion: updated.proposals[0].version }] }
  expect((await ok('POST', path + '/apply', apply)).memoryIds).toHaveLength(1)
  expect((await call('POST', path + '/apply', apply)).status).toBe(409)
  expect((await ok('POST', path + '/cleanup')).cleaned).toBe(true)
})
