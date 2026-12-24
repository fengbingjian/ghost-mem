import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import http from 'node:http'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  readdirSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'
const cwd = mkdtempSync(join(tmpdir(), 'ghostmem-pack-'))
try {
  const tarball = process.argv[2]
    ? resolve(process.argv[2])
    : join(
        cwd,
        JSON.parse(
          execFileSync('npm', ['pack', '--json', '--pack-destination', cwd], {
            encoding: 'utf8',
          }),
        )[0].filename,
      )
  // Keep npm from selecting a parent package when the temporary root contains a project.
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ private: true }))
  const env = {
    ...process.env,
    GHOSTMEM_HOME: join(cwd, 'state'),
    GHOSTMEM_PROJECT: '',
    GHOSTMEM_CWD: '',
  }
  const exec = (bin, args, input = '') =>
    execFileSync(bin, args, {
      cwd,
      encoding: 'utf8',
      env,
      input,
      timeout: 90000,
    })
  exec('npm', [
    'install',
    '--prefer-offline',
    '--no-audit',
    '--no-fund',
    '--registry=https://registry.npmjs.org',
    tarball,
  ])
  const cli = join(cwd, 'node_modules/.bin/ghostmem'),
    hook = join(cwd, 'node_modules/ghostmem/dist/hook-entry.js')
  assert.match(exec(cli, ['--help']), /Usage: ghostmem/)
  console.log('ghostmem --help OK')
  for (const file of ['dist/ui/index.html', 'dist/ui/app.js', 'dist/ui/app.css']) assert.ok(existsSync(join(cwd, 'node_modules/ghostmem', file)), `packed UI asset missing: ${file}`)
  const ui = spawn(cli, ['ui', '--port', '0', '--no-open'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const launch = await new Promise((resolve, reject) => { let out = ''; const timer = setTimeout(() => reject(Error('UI launch timeout')), 10000); ui.stdout.on('data', (d) => { out += d; const m = /GhostMem UI: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(out); if (m) { clearTimeout(timer); resolve(m[1]) } }); ui.once('exit', (code) => reject(Error('UI exited ' + code))) })
  const status = await new Promise((resolve, reject) => http.get(launch, (res) => { res.resume(); resolve(res.statusCode) }).on('error', reject))
  assert.equal(status, 200); ui.kill('SIGTERM'); console.log('packed ghostmem ui OK', launch)
  const report = JSON.parse(exec(cli, ['doctor']))
  assert.equal(report.fts5, 'ok')
  console.log('ghostmem doctor', report)
  const msg = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'smoke', version: '1' },
    },
  }
  const lines = exec(cli, ['mcp'], JSON.stringify(msg) + '\n')
    .trim()
    .split('\n')
    .map((x) => JSON.parse(x))
  assert.equal(lines[0].result.serverInfo.name, 'ghostmem')
  console.log('ghostmem mcp initialize OK')
  const project = join(cwd, 'project')
  mkdirSync(project)
  exec(cli, ['link', project, '--mode', 'mcp-only'])
  assert.doesNotMatch(
    readFileSync(hook, 'utf8'),
    /node:sqlite|@modelcontextprotocol|commander/,
  )
  const data = JSON.stringify({
    cwd: project,
    session_id: 'smoke',
    transcript_path: join(cwd, 'session.jsonl'),
  })
  assert.equal(
    exec(
      process.execPath,
      [hook, '--source', 'claude-code', '--event', 'Stop'],
      data,
    ),
    '',
  )
  assert.equal(readdirSync(join(env.GHOSTMEM_HOME, 'inbox')).length, 1)
  console.log('hook-entry.js isolated capture OK')
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
