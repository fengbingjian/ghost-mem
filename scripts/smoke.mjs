import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  rmSync,
  readFileSync,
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
