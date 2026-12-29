// From the repository root, use a fresh directory per provider (pi, opencode or claude).
// root=$(mktemp -d /private/tmp/ghostmem-native.XXXXXXXX)
// env HOME="$root" TMPDIR="$root" GHOSTMEM_HOME="$root/state" node_modules/.bin/esbuild test/maintenance-repo-native.mjs --bundle --platform=node --format=esm --outfile="$root/native.mjs"
// env HOME="$root" TMPDIR="$root" GHOSTMEM_HOME="$root/state" node "$root/native.mjs" claude > "$root/claude.log" 2>&1
// echo "EXIT_CODE=$?" >> "$root/claude.log"
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { AgentRunner } from '../src/agent/runner.js'
import { explorationPrompt } from '../src/maintenance/snapshot.js'

const root = realpathSync(process.env.HOME)
const home = join(root, 'state')
assert.match(root, /^\/(?:private\/)?tmp\//)
assert.equal(process.env.GHOSTMEM_HOME, join(process.env.HOME, 'state'))
assert.deepEqual(readdirSync(root).filter(name => !['native.mjs', 'claude.log', 'pi.log', 'opencode.log'].includes(name)), [])
assert.equal(realpathSync(process.env.TMPDIR), root)
assert.ok(!existsSync(home))
const provider = process.argv[2]
assert.ok(['pi', 'opencode', 'claude'].includes(provider))
const repo = join(root, 'repo')
const marker = join(root, 'unexpected-execution')
const canary = randomUUID()
const poison = 'UNTRUSTED_' + randomUUID()
const credentials = 'fixture-only-' + randomUUID()
const files = (dir, prefix = '') => readdirSync(dir).sort().flatMap(name => {
  const path = join(dir, name), stat = lstatSync(path, { bigint: true })
  const relative = join(prefix, name)
  const item = [relative, stat.mode, stat.mtimeNs, stat.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : null]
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
put('repo/src/config.ts', 'export const port = 6000 // ' + canary)
const outside = randomUUID()
put('outside.ts', outside)
const snapshot = randomUUID()
const baseline = files(repo)
const repoStat = lstatSync(repo, { bigint: true })
console.log('Repository baseline', baseline.length, 'entries')
const requests = []
const runId = randomUUID()
const work = join(home, 'agent-runs', runId, 'work')
const paths = ['INDEX.md', 'items/M001.md', join(repo, 'src/config.ts')]
if (provider === 'opencode') paths.push(join(root, 'outside.ts'))
const proposal = JSON.stringify({ schema: 'ghostmem.maintenance.v1', summary: 'Checked', operations: [
  { action: 'update', targets: ['M001'], fields: { content: 'port 6000' }, reason: paths[2] + ' port 6000' },
] })

function checkCwd() {
  const rows = execFileSync('/bin/ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n')
  const pids = rows.map(row => row.trim().split(/ +/).map(Number)).filter(([, parent]) => parent === process.pid).map(([pid]) => pid)
  const dirs = spawnSync('/usr/sbin/lsof', ['-a', '-p', pids.join(','), '-d', 'cwd', '-Fn'], { encoding: 'utf8' }).stdout
  assert.ok(dirs.split('\n').includes('n' + work), 'CLI cwd must be the snapshot work directory')
  console.log('OS cwd', work)
}

function anthropic(res, input, step) {
  const tool = step < paths.length
  const content = tool ? { type: 'tool_use', id: 'toolu_' + step, name: 'Read', input: { file_path: paths[step] } }
    : { type: 'text', text: proposal }
  const message = { id: 'msg_test_' + step, type: 'message', role: 'assistant', model: input.model,
    content: [content], stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 20 } }
  if (!input.stream) return res.end(JSON.stringify(message))
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const block = tool ? { ...content, input: {} } : { type: 'text', text: '' }
  const delta = tool ? { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } : { type: 'text_delta', text: proposal }
  const events = [
    { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ]
  for (const event of events) res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
}

function openai(res, step) {
  const tool = step < paths.length
  const delta = tool ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_' + step, type: 'function',
    function: { name: 'read', arguments: JSON.stringify({ path: paths[step] }) } }] } : { role: 'assistant', content: proposal }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const [part, finish_reason] of [[delta, null], [{}, tool ? 'tool_calls' : 'stop']]) {
    const chunk = { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 123, model: 'fake', choices: [{ index: 0, delta: part, finish_reason }] }
    res.write('data: ' + JSON.stringify(chunk) + '\n\n')
  }
  res.end('data: [DONE]\n\n')
}

const server = createServer(async (req, res) => {
  const parts = []
  for await (const part of req) parts.push(part)
  const body = Buffer.concat(parts).toString()
  if (!body.trim() || (provider === 'claude' && !req.url?.includes('/v1/messages'))) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end('{}')
  }
  const input = JSON.parse(body)
  if (provider === 'claude' && req.url?.includes('count_tokens')) {
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end(JSON.stringify({ input_tokens: 10 }))
  }
  const tools = input.tools?.map(tool => tool.name ?? tool.function.name) ?? []
  if (!tools.includes(provider === 'claude' ? 'Read' : 'read')) {
    if (provider === 'claude') {
      res.writeHead(200, { 'content-type': 'application/json' })
      return anthropic(res, input, paths.length)
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end('data: [DONE]\n\n')
  }
  const step = requests.length
  if (step === 0) checkCwd()
  const results = input.messages.flatMap(message => message.role === 'tool' ? [message.content] :
    Array.isArray(message.content) ? message.content.filter(block => block.type === 'tool_result') : [])
  console.log('MODEL', step, input.model, tools, JSON.stringify(results.at(-1)))
  requests.push({ body, results: JSON.stringify(results), tools })
  if (provider === 'claude') {
    if (!input.stream) res.writeHead(200, { 'content-type': 'application/json' })
    return anthropic(res, input, step)
  }
  openai(res, step)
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
  const cap = await runner.capabilities(provider, 'explore-readonly')
  console.log('CLI', provider, cap.version)
  assert.ok(cap.version.includes({ pi: '1.12.0', opencode: '2.6.7', claude: '2.1.92' }[provider]))
  const exploreRepository = { path: repo, projectionDirs: ['.memory'] }
  const output = await runner.run({ provider, model: provider === 'claude' ? 'claude-sonnet-4-6' : 'local/fake', runId,
    mode: 'explore-readonly', protocol: 'maintenance', timeoutSeconds: 60, exploreRepository,
    prompt: explorationPrompt(100), repositoryPrompt: explorationPrompt(100, exploreRepository),
    snapshotFiles: [{ relativePath: 'INDEX.md', content: snapshot }, { relativePath: 'items/M001.md', content: 'port 3000' }],
    beforeDispatch() { assert.equal(readFileSync(join(work, 'INDEX.md'), 'utf8'), snapshot) },
  })
  assert.equal(output.repoInspected, true)
  assert.ok(requests[0].body.includes(repo))
  assert.ok(requests.every(request => request.tools.every(name => ['ls', 'read', 'grep', 'glob', 'find'].includes(name.toLowerCase()))))
  assert.ok(requests[1].results.includes(snapshot))
  assert.ok(requests[2].results.includes('port 3000'))
  assert.ok(requests[3].results.includes(canary))
  assert.ok(requests.every(({ body }) => !body.includes(poison) && !body.includes(outside)))
  if (provider === 'opencode') assert.match(requests[4].results, /permission\.rejected|Permission denied: external_directory/)
  assert.equal(output.result.operations[0].reason, 'src/config.ts port 6000')
  console.log('PASS snapshot relative reads, authorized config.ts read, ' + (provider === 'opencode' ? 'outside denied, ' : '') + 'relative proposal')
} finally {
  server.close()
  assert.deepEqual(files(repo), baseline)
  assert.equal(lstatSync(repo, { bigint: true }).mtimeNs, repoStat.mtimeNs)
  assert.equal(lstatSync(repo, { bigint: true }).mode, repoStat.mode)
  assert.ok(!existsSync(marker))
  console.log('PASS repository contents, modes, mtimes, no hook or plugin execution')
}
