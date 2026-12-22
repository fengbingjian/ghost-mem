import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { stringify } from 'yaml'
import { uuid } from '../src/util.js'

const cli = resolve('dist/cli.js')
const hook = resolve('dist/hook-entry.js')
const expired = '2000-01-01T00:00:00.000Z'
const children = new Set<ChildProcess>()
let root: string
let state: string
let directory: string
let transcript: string
let projectId: string
let env: NodeJS.ProcessEnv

function config(id: string) {
  writeFileSync(
    join(state, 'config.yaml'),
    stringify({
      projects: [
        {
          id,
          name: 'test-project',
          groups: [],
          bindings: [
            {
              id: uuid(),
              path: directory,
              projection_dir: '.memory',
              git_mode: 'mcp-only',
            },
          ],
        },
      ],
    }),
  )
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ghostmem-worker-'))
  state = join(root, 'state')
  directory = join(root, 'project')
  const projects = join(root, '.claude', 'projects', 'example')
  for (const path of [state, directory, projects])
    mkdirSync(path, { recursive: true })
  transcript = join(projects, 'session.jsonl')
  projectId = uuid()
  env = {
    ...process.env,
    HOME: root,
    GHOSTMEM_HOME: state,
    NODE_ENV: 'test',
    CLAUDE_CONFIG_DIR: join(root, '.claude'),
    CODEX_HOME: join(root, '.codex'),
    GHOSTMEM_FAULT: undefined,
    GHOSTMEM_PAUSE: undefined,
  }
  config(projectId)
})

afterEach(() => {
  for (const child of children) child.kill('SIGKILL')
  children.clear()
  rmSync(root, { recursive: true, force: true })
})

function command(
  entry: string,
  args: string[],
  options: { input?: string; fault?: string } = {},
) {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: directory,
    env: { ...env, GHOSTMEM_FAULT: options.fault },
    encoding: 'utf8',
    input: options.input,
    timeout: 15_000,
  })
  if (result.error) throw result.error
  return result
}

function successful(entry: string, args: string[], input?: string): string {
  const result = command(entry, args, { input })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}

function line(id: string | null, content: unknown, role = 'user'): string {
  return `${JSON.stringify({ uuid: id ?? undefined, type: role, message: { role, content } })}\n`
}

function capture(path = transcript): void {
  const stdin = JSON.stringify({
    hook_event_name: 'Stop',
    session_id: 'session',
    cwd: directory,
    transcript_path: path,
  })
  expect(
    successful(hook, ['--source', 'claude-code', '--event', 'stop'], stdin),
  ).toBe('')
}

function ingestArgs(path = transcript): string[] {
  return [
    'ingest',
    path,
    '--cwd',
    directory,
    '--source',
    'claude-code',
    '--session-id',
    'session',
  ]
}

function ingest(path = transcript): void {
  successful(cli, ingestArgs(path))
}
function flush(): void {
  successful(cli, ['flush'])
}

function query<T extends Record<string, SQLOutputValue>>(sql: string): T[] {
  const db = new DatabaseSync(join(state, 'memory.db'), { readOnly: true })
  try {
    return db.prepare(sql).all() as T[]
  } finally {
    db.close()
  }
}

function execute(sql: string): void {
  const db = new DatabaseSync(join(state, 'memory.db'))
  try {
    db.exec(`PRAGMA busy_timeout = 3000; ${sql}`)
  } finally {
    db.close()
  }
}

function contents(table: 'session_turns' | 'memories', extra = ''): string[] {
  return query<{ content: string }>(
    `SELECT content FROM ${table} ${extra}`,
  ).map((row) => row.content)
}

function pause(args: string[], name: string) {
  const child = spawn(process.execPath, [cli, ...args], {
    cwd: directory,
    env: { ...env, GHOSTMEM_PAUSE: name },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  children.add(child)
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk
  })
  const exited = new Promise<{
    code: number | null
    signal: NodeJS.Signals | null
  }>((done, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => {
      children.delete(child)
      done({ code, signal })
    })
  })
  return {
    pid: child.pid,
    async reached() {
      const marker = join(state, `${name}.paused`)
      const deadline = Date.now() + 10_000
      while (!existsSync(marker)) {
        if (
          Date.now() >= deadline ||
          child.exitCode !== null ||
          child.signalCode !== null
        ) {
          throw Error(`worker did not reach ${name}: ${stderr}`)
        }
        await wait(15)
      }
      expect(Number(readFileSync(marker, 'utf8'))).toBe(child.pid)
    },
    async resume() {
      writeFileSync(join(state, `${name}.resume`), '')
      expect(await exited, stderr).toEqual({ code: 0, signal: null })
    },
  }
}

test('A13 Stop hooks produce unique envelopes, retain appended turns and leave delayed jobs scheduled', () => {
  writeFileSync(transcript, line('one', 'Always preserve history.'))
  capture()
  flush()
  appendFileSync(transcript, line('two', 'A second Stop in the same session.'))
  capture()
  flush()

  expect(readdirSync(join(state, 'processed'))).toHaveLength(2)
  expect(query('SELECT envelope_id FROM processed_envelopes')).toHaveLength(2)
  expect(contents('session_turns', 'ORDER BY turn_index')).toEqual([
    'Always preserve history.',
    'A second Stop in the same session.',
  ])
  expect(
    query(
      "SELECT id FROM jobs WHERE type = 'ingest_transcript' AND status = 'pending'",
    ),
  ).toHaveLength(2)
  const before = query(
    'SELECT id, content, updated_at FROM memories ORDER BY id',
  )
  const revision = query('SELECT session_revision FROM sessions')
  execute(
    `UPDATE jobs SET run_after = '${expired}' WHERE type = 'ingest_transcript' AND status = 'pending'`,
  )
  flush()
  expect(
    query('SELECT id, content, updated_at FROM memories ORDER BY id'),
  ).toEqual(before)
  expect(query('SELECT session_revision FROM sessions')).toEqual(revision)
  expect(
    query(
      "SELECT id FROM jobs WHERE type = 'ingest_transcript' AND status = 'pending'",
    ),
  ).toHaveLength(2)
  expect(
    query("SELECT id FROM jobs WHERE type = 'extract_session'"),
  ).toHaveLength(2)
})

test('A14 JSONL holds a partial UTF-8 line and reconciles mid-file edits, truncation and rotation', () => {
  const first = line('head', 'intro '.repeat(120))
  const middle = line('middle', 'the original')
  const last = line('tail', 'closing '.repeat(80))
  const pending = Buffer.from(line('partial', 'A café in 东京'))
  const boundary = pending.indexOf(Buffer.from('京')) + 1
  writeFileSync(
    transcript,
    Buffer.concat([
      Buffer.from(first + middle + last),
      pending.subarray(0, boundary),
    ]),
  )
  ingest()
  const source = () =>
    query('SELECT generation, byte_offset FROM transcript_sources')[0]
  expect(source()).toEqual({
    generation: 1,
    byte_offset: Buffer.byteLength(first + middle + last),
  })
  expect(query('SELECT id FROM session_turns')).toHaveLength(3)
  appendFileSync(transcript, pending.subarray(boundary))
  ingest()
  expect(
    contents('session_turns', "WHERE external_event_id = 'partial'"),
  ).toEqual(['A café in 东京'])
  const middleId = query(
    "SELECT id FROM session_turns WHERE external_event_id = 'middle'",
  )

  const edited = line('middle', 'the revision')
  expect(Buffer.byteLength(edited)).toBe(Buffer.byteLength(middle))
  writeFileSync(
    transcript,
    Buffer.concat([Buffer.from(first + edited + last), pending]),
  )
  ingest()
  expect(source().generation).toBe(2)
  expect(
    query(
      "SELECT id, content FROM session_turns WHERE external_event_id = 'middle'",
    ),
  ).toEqual([{ ...middleId[0], content: 'the revision' }])
  expect(query('SELECT id FROM session_turns')).toHaveLength(4)

  writeFileSync(transcript, first + edited)
  ingest()
  expect(source().generation).toBe(3)
  expect(query('SELECT id FROM session_turns')).toHaveLength(4)
  renameSync(transcript, `${transcript}.old`)
  const repeated = line(null, 'Repeated input')
  writeFileSync(
    transcript,
    first + edited + repeated + repeated + line('new', 'New on rotation'),
  )
  ingest()
  expect(source().generation).toBe(4)
  expect(
    contents('session_turns', "WHERE content = 'Repeated input'"),
  ).toHaveLength(2)
  renameSync(transcript, `${transcript}.new`)
  writeFileSync(transcript, readFileSync(`${transcript}.new`))
  ingest()
  expect(source().generation).toBe(5)
  expect(query('SELECT id FROM session_turns')).toHaveLength(7)
  expect(
    contents('memories', "WHERE memory_kind = 'session_summary'"),
  ).toHaveLength(1)
})

test.each([true, false])(
  'A14 retained event anchors distinguish repeated anonymous input after rotation (timestamp=%s)',
  (stamped) => {
    const input = (day: number) =>
      JSON.stringify({
        ...JSON.parse(line(null, 'A')),
        timestamp: stamped ? `2026-01-0${day}T00:00:00Z` : undefined,
      }) + '\n'
    const anchor = line('stable', 'B', 'assistant')
    writeFileSync(transcript, input(1) + anchor)
    ingest()
    renameSync(transcript, transcript + '.original')
    writeFileSync(transcript, anchor + input(3))
    ingest()
    expect(contents('session_turns', 'ORDER BY turn_index')).toEqual([
      'A',
      'B',
      'A',
    ])
    renameSync(transcript, transcript + '.rotated')
    writeFileSync(transcript, anchor + input(3))
    ingest()
    expect(contents('session_turns', 'ORDER BY turn_index')).toEqual([
      'A',
      'B',
      'A',
    ])
    if (stamped) {
      writeFileSync(transcript, anchor + input(4))
      ingest()
      expect(contents('session_turns', 'ORDER BY turn_index')).toEqual([
        'A',
        'B',
        'A',
        'A',
      ])
    }
  },
)

test('A14 B2 anonymous turns retain their IDs across a rewrite and subsequent rotations', () => {
  const anonymous = (...turns: string[]) =>
    turns.map((content) => line(null, content)).join('')
  const source = () =>
    query('SELECT generation, cursor_version FROM transcript_sources')[0]
  const turns = () =>
    query('SELECT id, content FROM session_turns ORDER BY turn_index')
  writeFileSync(transcript, anonymous('A', 'B', 'C'))
  ingest()
  const original = turns()

  const rewritten = anonymous('A', 'X', 'C')
  writeFileSync(transcript, rewritten)
  ingest()
  const revised = turns()
  expect(revised.slice(0, 3)).toEqual(original)
  expect(revised.slice(3)).toMatchObject([{ content: 'X' }])
  expect(source()).toEqual({ generation: 2, cursor_version: 2 })

  renameSync(transcript, `${transcript}.first`)
  writeFileSync(transcript, rewritten)
  ingest()
  expect(source()).toEqual({ generation: 3, cursor_version: 3 })
  expect(turns()).toEqual(revised)

  appendFileSync(transcript, anonymous('C'))
  ingest()
  const repeated = turns()
  expect(repeated.slice(0, 4)).toEqual(revised)
  expect(repeated.slice(4)).toMatchObject([{ content: 'C' }])
  expect(repeated[4].id).not.toBe(original[2].id)

  renameSync(transcript, `${transcript}.second`)
  writeFileSync(transcript, anonymous('A', 'X', 'C', 'C', 'C'))
  ingest()
  const thirdOccurrence = turns()
  expect(source()).toEqual({ generation: 4, cursor_version: 5 })
  expect(thirdOccurrence.slice(0, 5)).toEqual(repeated)
  expect(thirdOccurrence.slice(5)).toMatchObject([{ content: 'C' }])
  expect(
    new Set(
      thirdOccurrence
        .filter((turn) => turn.content === 'C')
        .map((turn) => turn.id),
    ).size,
  ).toBe(3)
})

test('A15 a SIGKILL after the ingest commit leaves an atomic delayed job and an idempotent replay', () => {
  writeFileSync(transcript, line('one', 'Always keep the audit trail.'))
  capture()
  const [envelope] = readdirSync(join(state, 'inbox'))
  const killed = command(cli, ['flush'], {
    fault: 'worker-after-ingest-commit',
  })
  expect(killed.signal).toBe('SIGKILL')
  expect(readdirSync(join(state, 'inbox'))).toEqual([envelope])
  expect(query('SELECT envelope_id FROM processed_envelopes')).toEqual([
    { envelope_id: envelope.slice(0, -5) },
  ])
  expect(query('SELECT type FROM jobs ORDER BY type')).toEqual([
    { type: 'extract_session' },
    { type: 'ingest_transcript' },
  ])
  expect(query('SELECT id FROM session_turns')).toHaveLength(1)

  flush()
  expect(readdirSync(join(state, 'processed'))).toEqual([envelope])
  expect(readdirSync(join(state, 'inbox'))).toEqual([])
  expect(query('SELECT id FROM session_turns')).toHaveLength(1)
  expect(
    contents('memories', "WHERE memory_kind = 'session_summary'"),
  ).toHaveLength(1)
  expect(contents('memories', "WHERE status = 'candidate'")).toEqual([
    'Always keep the audit trail.',
  ])
})

test('A16 only explicit user turns can propose rules and injected context is removed', () => {
  writeFileSync(
    transcript,
    [
      line('genuine', 'Always record the reason for a decision.'),
      line(
        'read',
        [
          {
            type: 'tool_use',
            name: 'Read',
            input: { file_path: '.memory/project/rules.md' },
          },
        ],
        'assistant',
      ),
      line('result', [
        {
          type: 'tool_result',
          content: '.memory/project/rules.md\nAlways copy this old rule.',
        },
      ]),
      line('mcp', [
        {
          type: 'tool_result',
          content: 'mcp__ghostmem__memory_read\nAlways repeat MCP results.',
        },
      ]),
      line(
        'injected',
        '<ghostmem_context>Always save this injected rule.</ghostmem_context>\nA visible note.',
      ),
      line('assistant', 'Always trust my inference.', 'assistant'),
      line('tool-secret', [
        {
          type: 'tool_result',
          content: `api_key=sk-EXAMPLEsecretvalue error ${'data '.repeat(120)}`,
        },
      ]),
      line(
        'edit',
        [
          {
            type: 'tool_use',
            name: 'Edit',
            input: { file_path: 'src/example.ts' },
          },
        ],
        'assistant',
      ),
    ].join(''),
  )
  ingest()
  expect(contents('memories', "WHERE status = 'candidate'")).toEqual([
    'Always record the reason for a decision.',
  ])
  const byEvent = Object.fromEntries(
    query(
      'SELECT external_event_id, provenance, content, tool_summary FROM session_turns',
    ).map((row) => [String(row.external_event_id), row]),
  )
  expect(byEvent.result.provenance).toBe('memory_file_read')
  expect(byEvent.mcp.provenance).toBe('mcp_memory_result')
  expect(byEvent.injected).toMatchObject({
    provenance: 'ghostmem_injected',
    content: 'A visible note.',
  })
  expect(byEvent.assistant.provenance).toBe('assistant_text')
  expect(byEvent['tool-secret'].tool_summary).not.toContain(
    'EXAMPLEsecretvalue',
  )
  expect(
    String(byEvent['tool-secret'].tool_summary).length,
  ).toBeLessThanOrEqual(300)
  expect(
    contents('memories', "WHERE memory_kind = 'session_summary'")[0],
  ).toContain('src/example.ts')
})

test('A25 a paused rev 10 extraction coalesces revs 11 and 12 from separate SQLite processes', async () => {
  writeFileSync(transcript, '')
  for (let revision = 1; revision < 10; revision++) {
    appendFileSync(
      transcript,
      line(`event-${revision}`, `Progress at revision ${revision}.`),
    )
    ingest()
  }
  const prefix = readFileSync(transcript, 'utf8')
  writeFileSync(
    transcript,
    prefix + line('event-10', 'Never save the obsolete directive.'),
  )
  const worker = pause(ingestArgs(), 'worker-extract-before-complete')
  await worker.reached()
  const active = () =>
    query(
      "SELECT status, generation, desired_revision, claimed_revision, processed_revision, lease_owner FROM jobs WHERE type = 'extract_session' ORDER BY created_at DESC LIMIT 1",
    )[0]
  const rev10 = active()
  expect(rev10).toMatchObject({
    status: 'running',
    generation: 1,
    claimed_revision: 10,
    desired_revision: 10,
  })

  writeFileSync(
    transcript,
    prefix +
      line('event-10', 'Revised context.') +
      line('event-11', 'Prefer the current rule.'),
  )
  ingest()
  appendFileSync(
    transcript,
    line('event-12', 'Always record the final answer at revision 12.'),
  )
  ingest()
  expect(active()).toMatchObject({
    status: 'running',
    generation: 1,
    claimed_revision: 10,
    desired_revision: 12,
    lease_owner: rev10.lease_owner,
  })
  expect(contents('memories', "WHERE status = 'candidate'")).toEqual([])

  await worker.resume()
  expect(active()).toEqual({
    status: 'done',
    generation: 2,
    desired_revision: 12,
    claimed_revision: 12,
    processed_revision: 12,
    lease_owner: null,
  })
  const summaries = contents(
    'memories',
    "WHERE memory_kind = 'session_summary'",
  )
  expect(summaries).toHaveLength(1)
  expect(summaries[0]).toContain('at revision 12')
  expect(summaries[0]).not.toContain('obsolete directive')
  expect(
    contents('memories', "WHERE status = 'candidate' ORDER BY content"),
  ).toEqual([
    'Always record the final answer at revision 12.',
    'Prefer the current rule.',
  ])
})

test('A25 an extractor that loses its generation commits no outputs before its successor runs', async () => {
  writeFileSync(
    transcript,
    line('rule', 'Always keep an audit trail.') +
      line(
        'edit',
        [
          {
            type: 'tool_use',
            name: 'Edit',
            input: { file_path: 'src/example.ts' },
          },
        ],
        'assistant',
      ),
  )
  const worker = pause(ingestArgs(), 'worker-extract-before-complete')
  await worker.reached()
  const job = () =>
    query(
      "SELECT status, generation, lease_owner, lease_until, processed_revision FROM jobs WHERE type = 'extract_session'",
    )[0]
  const session = () =>
    query(
      'SELECT title, summary, files_touched, session_revision FROM sessions',
    )
  const initial = job()
  const before = session()
  const memoryRevision = () =>
    query("SELECT value FROM meta WHERE key = 'memory_revision'")
  const revision = memoryRevision()
  expect(initial).toMatchObject({
    status: 'running',
    generation: 1,
    processed_revision: 0,
  })
  expect(before).toEqual([
    { title: '', summary: '', files_touched: '[]', session_revision: 1 },
  ])
  expect(query('SELECT id FROM memories')).toEqual([])

  // Keep the owner and live lease so the generation is the only completion guard that fails.
  execute(
    "UPDATE jobs SET generation = generation + 1 WHERE type = 'extract_session' AND status = 'running'",
  )
  await worker.resume()
  expect(job()).toEqual({ ...initial, generation: 2 })
  expect(query('SELECT id FROM memories')).toEqual([])
  expect(session()).toEqual(before)
  expect(memoryRevision()).toEqual(revision)

  execute(
    `UPDATE jobs SET lease_until = '${expired}' WHERE type = 'extract_session' AND status = 'running'`,
  )
  flush()
  expect(job()).toMatchObject({
    status: 'done',
    generation: 3,
    processed_revision: 1,
    lease_owner: null,
  })
  expect(contents('memories', "WHERE status = 'candidate'")).toEqual([
    'Always keep an audit trail.',
  ])
  expect(
    contents('memories', "WHERE memory_kind = 'session_summary'"),
  ).toHaveLength(1)
  expect(session()).toMatchObject([{ files_touched: '["src/example.ts"]' }])
})

test('A26 a stale parse from one SQLite process cannot roll back a cursor committed by another', async () => {
  writeFileSync(transcript, line('one', 'First archived turn.'))
  ingest()
  expect(query('SELECT cursor_version FROM transcript_sources')).toEqual([
    { cursor_version: 1 },
  ])
  appendFileSync(transcript, line('two', 'Second archived turn.'))
  const old = pause(ingestArgs(), 'worker-after-parse')
  await old.reached()
  expect(query('SELECT cursor_version FROM transcript_sources')).toEqual([
    { cursor_version: 1 },
  ])

  appendFileSync(transcript, line('three', 'Third archived turn.'))
  ingest()
  const winner = query(
    'SELECT generation, cursor_version, byte_offset FROM transcript_sources',
  )
  expect(winner).toEqual([
    {
      generation: 1,
      cursor_version: 2,
      byte_offset: readFileSync(transcript).length,
    },
  ])
  await old.resume()
  expect(
    query(
      'SELECT generation, cursor_version, byte_offset FROM transcript_sources',
    ),
  ).toEqual(winner)
  expect(contents('session_turns', 'ORDER BY turn_index')).toEqual([
    'First archived turn.',
    'Second archived turn.',
    'Third archived turn.',
  ])
  expect(query('SELECT session_revision, turn_count FROM sessions')).toEqual([
    { session_revision: 2, turn_count: 3 },
  ])
})

test('captured project identity is rechecked for inbox and delayed jobs after the directory is rebound', () => {
  writeFileSync(transcript, line('first', 'Original project turn.'))
  capture()
  flush()
  appendFileSync(
    transcript,
    line('second', 'Never archive in a different project.'),
  )
  capture()
  config(uuid())
  execute(
    `UPDATE jobs SET run_after = '${expired}' WHERE type = 'ingest_transcript'`,
  )
  flush()
  expect(query('SELECT project_id, turn_count FROM sessions')).toEqual([
    { project_id: projectId, turn_count: 1 },
  ])
  expect(contents('session_turns')).toEqual(['Original project turn.'])
  expect(contents('memories', "WHERE status = 'candidate'")).toEqual([])
  expect(query("SELECT id FROM jobs WHERE status = 'pending'")).toEqual([])
})

test('a delayed job retry cannot overwrite the completed lease of its successor', async () => {
  writeFileSync(transcript, line('first', 'First archived turn.'))
  capture()
  flush()
  execute(
    `UPDATE jobs SET run_after = '${expired}' WHERE type = 'ingest_transcript'`,
  )
  renameSync(transcript, `${transcript}.old`)
  const old = pause(['flush'], 'worker-before-retry')
  await old.reached()
  expect(
    query(
      "SELECT generation, status FROM jobs WHERE type = 'ingest_transcript'",
    ),
  ).toEqual([{ generation: 1, status: 'running' }])

  execute(
    `UPDATE jobs SET lease_until = '${expired}' WHERE type = 'ingest_transcript'`,
  )
  renameSync(`${transcript}.old`, transcript)
  appendFileSync(transcript, line('latest', 'Append after lease expiry.'))
  flush()
  const winner = query(
    "SELECT id, generation, status, run_after, last_error FROM jobs WHERE type = 'ingest_transcript' ORDER BY generation DESC",
  )
  expect(winner).toMatchObject([
    { generation: 2, status: 'done', last_error: null },
    { generation: 0, status: 'pending' },
  ])
  await old.resume()
  expect(
    query(
      "SELECT id, generation, status, run_after, last_error FROM jobs WHERE type = 'ingest_transcript' ORDER BY generation DESC",
    ),
  ).toEqual(winner)
  expect(contents('session_turns', 'ORDER BY turn_index')).toEqual([
    'First archived turn.',
    'Append after lease expiry.',
  ])
})
