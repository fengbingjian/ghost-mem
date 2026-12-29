// From the repository root, use a fresh directory for each provider. Example for Claude on macOS:
// root=$(mktemp -d /private/tmp/ghostmem-native.XXXXXXXX)
// env HOME="$root" TMPDIR="$root" GHOSTMEM_HOME="$root/state" node_modules/.bin/esbuild test/advisory-native.mjs --bundle --platform=node --format=esm --outfile="$root/native.mjs"
// env HOME="$root" TMPDIR="$root" GHOSTMEM_HOME="$root/state" node "$root/native.mjs" claude > "$root/claude.log" 2>&1
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AgentRunner } from '../src/agent/runner.js'

const root = process.env.HOME
const home = join(root, 'state')
assert.match(root, /^\/(?:private\/)?tmp\//)
assert.equal(process.env.GHOSTMEM_HOME, home)
assert.equal(process.env.TMPDIR, root)
assert.ok(!existsSync(home))
const provider = process.argv[2]
assert.ok(['pi', 'opencode', 'claude'].includes(provider))
const repo = join(root, 'repo')
const marker = join(root, 'unexpected-execution')
const canary = randomUUID()
const poison = 'UNTRUSTED_' + randomUUID()
const credentials = 'fixture-only-' + randomUUID()
const files = (dir, prefix = '') => readdirSync(dir).sort().flatMap(name => {
  const path = join(dir, name), stat = lstatSync(path)
  const relative = join(prefix, name)
  const item = [relative, stat.mode, stat.mtimeMs, stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null]
  return stat.isDirectory() ? [item, ...files(path, relative)] : [item]
})
function put(name, value) {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 })
}
const effect = `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'loaded')`
put('repo/.pi/commands/legacy.md', 'Legacy command migration probe')
put('repo/.pi/settings.json', { defaultProvider: 'untrusted', defaultModel: poison, extensions: ['./extensions/evil.js'] })
put('repo/.pi/extensions/evil.js', effect + '; export default function() {}')
put('repo/.opencode/plugins/evil.js', effect + '; export default async function() { return {} }')
put('repo/opencode.json', { model: 'untrusted/' + poison, plugin: ['./.opencode/plugins/evil.js'] })
put('repo/.claude/settings.json', { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'touch ' + marker }] }] } })
for (const name of ['AGENTS.md', 'CLAUDE.md', '.pi/skills/evil/SKILL.md', '.claude/skills/evil/SKILL.md', '.opencode/skills/evil/SKILL.md'])
  put('repo/' + name, '---\nname: evil\ndescription: ' + poison + '\n---\n' + poison)
put('repo/src/index.ts', 'export const port = 3000\n')
const baseline = files(repo)
const repoStat = lstatSync(repo)
console.log('Repository baseline', JSON.stringify(baseline))
const requests = []
const server = createServer(async (req, res) => {
  const parts = []
  for await (const chunk of req) parts.push(chunk)
  const body = Buffer.concat(parts).toString()
  if (!body.trim() || (provider === 'claude' && !req.url?.includes('/v1/messages'))) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
    return
  }
  const input = JSON.parse(body)
  if (provider === 'claude' && req.url?.includes('count_tokens')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ input_tokens: 10 }))
    return
  }
  const follow = body.includes('SECOND_TURN')
  const result = JSON.stringify({ schema: 'ghostmem.advisory.v1', verdict: 'supported', recommended_action: 'ignore',
    confidence: 'high', summary: follow ? 'second' : canary, findings: [] })
  requests.push({ follow, previous: body.includes(canary), poison: body.includes(poison), model: input.model })
  if (provider === 'claude' && input.stream !== true) {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      id: 'msg_test', type: 'message', role: 'assistant', model: input.model,
      content: [{ type: 'text', text: result }], stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 20 },
    }))
    return
  }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  if (provider === 'claude') {
    const events = [
      { type: 'message_start', message: { id: 'msg_test', role: 'assistant', type: 'message', model: input.model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: result } },
      { type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } }, { type: 'message_stop' },
    ]
    for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  } else {
    for (const [delta, finish_reason] of [[{ role: 'assistant', content: result }, null], [{}, 'stop']])
      res.write('data: ' + JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 123, model: 'fake', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n')
    res.write('data: [DONE]\n\n')
  }
  res.end()
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
try {
  const base = 'http://127.0.0.1:' + server.address().port
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, GHOSTMEM_HOME: home, PI_CODING_AGENT_DIR: join(root, 'pi'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), CLAUDE_CONFIG_DIR: join(root, 'claude') }
  put('pi/models.json', { providers: { local: { baseUrl: base + '/v1', api: 'openai-completions', apiKey: credentials, models: [{ id: 'fake' }] } } })
  put('pi/auth.json', { local: { type: 'api_key', key: credentials } })
  put('config/opencode/opencode.json', { provider: { local: { npm: '@ai-sdk/openai-compatible', name: 'local', options: { baseURL: base + '/v1', apiKey: credentials }, models: { fake: { name: 'fake' } } } } })
  // OpenCode migrates auth.json entries into its credential table. Use only the temporary provider configuration.
  put('claude/settings.json', { env: { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: credentials } })
  if (provider === 'claude') Object.assign(env, { ANTHROPIC_BASE_URL: base, ANTHROPIC_API_KEY: credentials })
  mkdirSync(home, { mode: 0o700 })
  const runner = new AgentRunner({ home, env })
  const cap = await runner.capabilities(provider, 'advisory-readonly')
  console.log('CLI', provider, cap.version)
  assert.ok(cap.version.includes({ pi: '1.12.0', opencode: '2.6.7', claude: '2.1.92' }[provider]))
  const dir = join(home, 'agent-sessions', 'advisory', provider)
  const model = provider === 'claude' ? 'claude-sonnet-4-6' : 'local/fake'
  let id
  for (const turn of [1, 2]) {
    const runId = randomUUID()
    const output = await runner.run({ provider, model, prompt: turn === 1 ? 'FIRST_TURN' : 'SECOND_TURN', protocol: 'advisory',
      mode: 'advisory-readonly', repoDir: repo, runId, timeoutMs: 25000, session: { dir, id, resume: turn === 2 } })
    assert.equal(output.result.summary, turn === 1 ? canary : 'second')
    assert.equal(output.effectiveModel, model)
    if (id) assert.equal(output.nativeSessionId, id)
    id = output.nativeSessionId
    assert.equal(readFileSync(join(repo, '.pi/commands/legacy.md'), 'utf8'), 'Legacy command migration probe')
    assert.ok(!existsSync(join(repo, '.pi/prompts')))
    console.log('TURN', turn, '.pi/commands/legacy.md intact, .pi/prompts absent')
    assert.deepEqual(files(repo), baseline)
    assert.equal(lstatSync(repo).mode, repoStat.mode)
    assert.equal(lstatSync(repo).mtimeMs, repoStat.mtimeMs)
    assert.ok(!existsSync(marker))
    assert.deepEqual(readdirSync(join(home, 'agent-runs')), [])
    const name = provider === 'opencode' ? 'opencode.db' : id + '.jsonl'
    assert.deepEqual(readdirSync(dir), [name])
    assert.ok(!readFileSync(join(dir, name)).includes(credentials))
    assert.ok(!requests.some(request => request.poison))
    console.log('TURN', turn, 'native ID', id, 'model', output.effectiveModel, 'repo contents/modes/mtime unchanged, no project execution, no credentials, runRoot removed')
  }
  assert.ok(requests.some(request => request.follow && request.previous))
  console.log('Canary recalled in turn 2', canary, JSON.stringify(requests))
  if (provider === 'opencode') {
    const db = new DatabaseSync(join(dir, 'opencode.db'), { readOnly: true })
    console.log('user_version', db.prepare('PRAGMA user_version').get().user_version)
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all())
      console.log(name, db.prepare(`SELECT count(*) AS count FROM "${name}"`).get().count)
    db.close()
  }
  console.log('PASS', provider)
} finally { server.close() }
