#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const args = process.argv.slice(2)
const arg = name => args[args.indexOf(name) + 1]
const env = process.env
const provider = args.includes('--print') ? 'pi' : args.includes('-p') ? 'claude' : 'opencode'
const root = env.HOME.slice(0, env.HOME.lastIndexOf('/agent-runs/'))
const flags = '--print --mode json --tools --no-extensions --no-skills --no-prompt-templates --no-context-files --no-mcp --no-approve --session-dir --session-id -p --output-format --allowedTools --strict-mcp-config --mcp-config --setting-sources --disable-slash-commands --resume --standalone --format --agent --archived --file --session --model'
if (args.includes('--version')) { console.log('1.0'); process.exit() }
if (args.includes('--help')) {
  const omitted = join(root, 'omit')
  console.log(flags.split(' ').filter(flag => !existsSync(omitted) || readFileSync(omitted, 'utf8') !== flag).join(' '))
  process.exit()
}
const repo = process.cwd()
const prompt = readFileSync(provider === 'opencode' ? arg('--file') : 0, 'utf8')
const data = join(env.XDG_DATA_HOME, 'opencode')
const auth = provider === 'pi' ? join(env.PI_CODING_AGENT_DIR, 'auth.json') : provider === 'claude'
  ? join(env.CLAUDE_CONFIG_DIR, '.credentials.json') : join(data, 'auth.json')
const id = provider === 'opencode' ? 'ses_test123' : arg(args.includes('--resume') ? '--resume' : '--session-id')
let previous = 0
if (provider === 'opencode') {
  const db = new DatabaseSync(join(data, 'opencode.db'))
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS session_v2(id TEXT PRIMARY KEY, directory TEXT, version TEXT, model TEXT); CREATE TABLE IF NOT EXISTS session_message(session_id TEXT, data TEXT); CREATE TABLE IF NOT EXISTS session_part(session_id TEXT, data TEXT)')
  const [providerID, modelId] = arg('--model').split('/')
  db.prepare('INSERT OR IGNORE INTO session_v2 VALUES (?,?,?,?)').run(id, repo, '2.6.7', JSON.stringify({ providerID, id: modelId }))
  previous = db.prepare('SELECT count(*) AS count FROM session_message WHERE session_id=?').get(id).count
  db.prepare('INSERT INTO session_message VALUES (?,?)').run(id, '{}')
  if (existsSync(join(root, 'extra.sql'))) db.exec(readFileSync(join(root, 'extra.sql'), 'utf8'))
  // Leave the WAL for the runner to consolidate.
} else {
  const dir = provider === 'pi' ? arg('--session-dir') : join(env.CLAUDE_CONFIG_DIR, 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(dir, { recursive: true })
  const restored = join(dir, id + '.jsonl')
  const path = provider === 'pi' && !existsSync(restored) ? join(dir, '2026-01-01_' + id + '.jsonl') : restored
  previous = existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').length - Number(provider === 'pi') : 0
  if (provider === 'pi' && !previous) appendFileSync(path, JSON.stringify({ type: 'session', id, cwd: repo }) + '\n')
  const model = args.includes('--model') ? arg('--model') : 'fixture/default'
  const message = { role: 'assistant', content: [], model: provider === 'pi' ? model.split('/')[1] : model, provider: model.split('/')[0] }
  const entry = provider === 'pi' ? { type: 'message', id: String(previous + 1), parentId: previous ? String(previous) : null, timestamp: new Date().toISOString(), message }
    : { type: 'assistant', sessionId: id, cwd: repo, message }
  appendFileSync(path, JSON.stringify(entry) + '\n')
  for (const name of ['auth.json', 'settings.json', '.credentials.json']) writeFileSync(join(dir, name), 'private')
}
const log = join(dirname(repo), 'advisory.log')
appendFileSync(log, JSON.stringify({ provider, args, prompt, repo, id, previous, home: env.HOME, tmp: env.TMPDIR,
  authMode: existsSync(auth) ? statSync(auth).mode & 0o777 : null }) + '\n')
if (existsSync(log + '.pause')) await new Promise(resolve => setTimeout(resolve, 30000))
if (existsSync(log + '.delay')) await new Promise(resolve => setTimeout(resolve, Number(readFileSync(log + '.delay', 'utf8'))))
const result = JSON.stringify({ schema: 'ghostmem.advisory.v1', verdict: 'supported', confidence: 'high',
  summary: 'Checked ' + previous + ' token=secret', recommended_action: 'update', suggested_fields: { category: 'operations' },
  findings: [{ path: 'code.ts', lines: { start: 1, end: 1 }, note: 'Confirmed' }],
  ...(existsSync(log + '.response') ? JSON.parse(readFileSync(log + '.response', 'utf8')) : {}) })
if (existsSync(log + '.bad-id')) console.log(JSON.stringify({ type: 'session', id: 'different' }))
if (provider === 'opencode') console.log(JSON.stringify({ type: 'text', sessionID: id, part: { type: 'text', text: result } }))
else if (provider === 'claude') console.log(JSON.stringify({ type: 'result', session_id: id, result }))
else console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: result }] } }))
