import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  linkSync,
  unlinkSync,
} from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { resolveContext, snapshot, type ConfigSnapshot } from './config.js'
import { identities, transaction, type DB } from './db.js'
import { propose, summary } from './memory.js'
import { redact } from './security/redact.js'
import { loadMachine } from './machine.js'
import { fault, hash, home, now, uuid } from './util.js'
import {
  claim,
  complete,
  currentJob,
  enqueueDelayed,
  enqueueExtraction,
  retry,
  type DelayedIngest,
  type IngestRequest,
  type Job,
} from './worker/jobs.js'
import {
  sameCursor,
  saveTranscript,
  sourceRecord,
  type Session,
  type StoredTurn,
} from './worker/records.js'
import {
  readTranscript,
  transcriptFormat,
  transcriptPath,
} from './worker/transcript.js'

const safeText = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !/\p{Cc}/u.test(value) && redact(value) === value)
const absolutePath = safeText.refine((value) => isAbsolute(value))
const envelopeSchema = z.strictObject({
  id: z.uuidv7(),
  version: z.literal(1),
  source: z.enum(['claude-code', 'gemini-cli', 'codex-cli']),
  event: z.enum(['stop', 'session_end', 'pre_compact']),
  external_session_id: safeText,
  cwd: absolutePath,
  captured_project_id: z.uuidv7(),
  captured_machine_id: safeText.optional(),
  transcript_path: absolutePath,
  ts: z.iso.datetime(),
})

const inbox = join(home, 'inbox')
const processed = join(home, 'processed')
const envelopeName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.json$/i
const durableRule =
  /(?:^|[\s.?!])(?:always|never|remember(?: that)?|please (?:always|never|remember)|from now on|prefer|do not|don['’]t)\b|\b(?:must (?:always |never )?|should always )\S|(?:务必|始终|永远|记住|禁止|不要|必须|以后)/i

class IdentityChanged extends Error {
  constructor() {
    super('captured project no longer matches the transcript context')
  }
}

function authorize(cwd: string, projectId: string): ConfigSnapshot {
  const config = snapshot()
  let context: ReturnType<typeof resolveContext>
  try {
    context = resolveContext(cwd, config)
  } catch {
    throw new IdentityChanged()
  }
  if (context.status !== 'linked' || context.project.id !== projectId)
    throw new IdentityChanged()
  return config
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}

function configInvalid(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith('config-invalid:')
}

function markProcessed(db: DB, id: string): void {
  db.prepare(
    'INSERT OR IGNORE INTO processed_envelopes (envelope_id, processed_at) VALUES (?, ?)',
  ).run(id, now())
}

function alreadyProcessed(db: DB, id: string): boolean {
  return Boolean(
    db
      .prepare('SELECT 1 FROM processed_envelopes WHERE envelope_id = ?')
      .get(id),
  )
}

function delayedNext(
  db: DB,
  delayed: DelayedIngest | undefined,
  request: IngestRequest,
  envelopeId: string | undefined,
  partial: boolean,
): void {
  if (envelopeId || delayed || partial) {
    const round = (delayed?.round ?? 0) + 1
    if (round <= 2) {
      enqueueDelayed(db, {
        request,
        trigger: delayed?.trigger ?? envelopeId ?? uuid(),
        round,
      })
    }
  }
}

function excerpt(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 500)
}

function extract(turns: StoredTurn[]) {
  const goals = turns.filter(
    (turn) => turn.role === 'user' && turn.provenance === 'user_explicit',
  )
  const replies = turns.filter(
    (turn) => turn.role === 'assistant' && turn.provenance === 'assistant_text',
  )
  const files = new Set(
    turns.flatMap((turn) =>
      turn.tool_summary
        .split('\n')
        .filter((line) => line.startsWith('Edited file '))
        .map((line) => line.slice('Edited file '.length)),
    ),
  )
  const errors = [...goals, ...replies]
    .sort((a, b) => a.turn_index - b.turn_index)
    .flatMap((turn) => turn.content.split('\n'))
    .filter((line) =>
      /\b(?:error|failed|fixed|resolved|exception)\b/i.test(line),
    )
  const candidates = goals.flatMap((turn) =>
    turn.content
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length <= 1000 && durableRule.test(line))
      .map((content) => ({
        content,
        evidence: [{ turn_id: turn.id, turn_index: turn.turn_index }],
      })),
  )
  const sections = [
    ['User goals', goals.slice(-6).map((turn) => excerpt(turn.content))],
    ['Files edited', [...files].slice(-20)],
    ['Errors and resolutions', errors.slice(-6).map(excerpt)],
    [
      'Latest conclusions',
      replies.slice(-3).map((turn) => excerpt(turn.content)),
    ],
  ] as const
  const content = sections
    .filter(([, items]) => items.length > 0)
    .map(
      ([heading, items]) =>
        `${heading}\n${items.map((item) => `- ${item}`).join('\n')}`,
    )
    .join('\n\n')
  return {
    candidates,
    files: [...files],
    title: goals.length
      ? `Session summary: ${excerpt(goals[0].content).slice(0, 100)}`
      : 'Session summary',
    content:
      content ||
      `${turns.length} archived ${turns.length === 1 ? 'turn' : 'turns'}.`,
  }
}

export class WorkerRunner {
  private readonly owner = uuid()

  constructor(private readonly db: DB) {}

  flush(): void {
    snapshot()
    let entries: string[] = []
    try {
      if (lstatSync(inbox).isDirectory())
        entries = readdirSync(inbox)
          .filter((name) => envelopeName.test(name))
          .sort()
    } catch (error) {
      if (!missing(error)) throw error
    }
    for (const name of entries) this.flushEnvelope(name)
    this.drainJobs()
  }

  ingest(file: string, cwd: string, source?: string, sessionId?: string): void {
    const machine = loadMachine()
    const config = snapshot()
    const directory = realpathSync(resolve(cwd))
    const context = resolveContext(directory, config)
    if (context.status !== 'linked')
      throw Error('unlinked directory, use ghostmem link')
    const path = realpathSync(resolve(file))
    const format = transcriptFormat(path)
    const agent =
      source ?? (format === 'snapshot_json' ? 'gemini-cli' : 'manual')
    const externalSessionId = sessionId ?? hash(path)
    if (
      !safeText.safeParse(agent).success ||
      !safeText.safeParse(externalSessionId).success ||
      !absolutePath.safeParse(directory).success ||
      !absolutePath.safeParse(path).success
    ) {
      throw Error('invalid transcript identity or path')
    }
    this.archive({
      machineId: machine.machine_id,
      projectId: context.project.id,
      cwd: directory,
      source: agent,
      externalSessionId,
      path,
      ts: now(),
      manual: true,
    })
    this.drainJobs()
  }

  private flushEnvelope(name: string): void {
    const file = join(inbox, name)
    const id = name.slice(0, -5)
    try {
      if (!lstatSync(file).isFile()) return
      if (!alreadyProcessed(this.db, id)) {
        let raw: unknown
        try {
          raw = JSON.parse(readFileSync(file, 'utf8'))
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
        }
        const parsed = envelopeSchema.safeParse(raw)
        if (!parsed.success || parsed.data.id !== id) {
          process.stderr.write(`GhostMem skipped invalid envelope ${id}\n`)
          transaction(this.db, () => {
            snapshot()
            markProcessed(this.db, id)
          })
        } else {
          const envelope = parsed.data
          if (envelope.captured_machine_id && envelope.captured_machine_id !== loadMachine().machine_id) return
          try {
            this.archive(
              {
                machineId: envelope.captured_machine_id ?? loadMachine().machine_id,
                projectId: envelope.captured_project_id,
                cwd: envelope.cwd,
                source: envelope.source,
                externalSessionId: envelope.external_session_id,
                path: envelope.transcript_path,
                ts: envelope.ts,
                manual: false,
              },
              id,
            )
          } catch (error) {
            if (!(error instanceof IdentityChanged)) throw error
            transaction(this.db, () => {
              snapshot()
              markProcessed(this.db, id)
            })
            process.stderr.write(`GhostMem skipped stale envelope ${id}\n`)
          }
        }
        fault('worker-after-ingest-commit')
      }
      mkdirSync(processed, { recursive: true, mode: 0o700 })
      if (!lstatSync(processed).isDirectory())
        throw Error('processed path is not a directory')
      const destination = join(processed, name)
      const original = lstatSync(file)
      if (!original.isFile()) return
      const digest = hash(readFileSync(file))
      try {
        linkSync(file, destination)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        const other = lstatSync(destination)
        if (
          !other.isFile() ||
          original.dev !== other.dev ||
          original.ino !== other.ino
        ) {
          throw Error('unmanaged processed file')
        }
      }
      this.db
        .prepare(
          'UPDATE processed_envelopes SET envelope_hash = ? WHERE envelope_id = ? AND envelope_hash IS NULL',
        )
        .run(digest, id)
      unlinkSync(file)
    } catch (error) {
      if (configInvalid(error)) throw error
      if (!missing(error))
        process.stderr.write(`GhostMem will retry envelope ${id}\n`)
    }
  }

  private archive(
    request: IngestRequest,
    envelopeId?: string,
    delayed?: DelayedIngest,
    job?: Job,
  ): void {
    for (let attempt = 0; attempt < 4; attempt++) {
      authorize(request.cwd, request.projectId)
      if (envelopeId && alreadyProcessed(this.db, envelopeId)) return
      if (job && !currentJob(this.db, job)) return
      if (request.machineId !== loadMachine().machine_id) return
      const path = transcriptPath(request.path, request.source, request.manual)
      const format = transcriptFormat(path)
      const prior = sourceRecord(this.db, request, path)
      if (prior && prior.project_id !== request.projectId)
        throw new IdentityChanged()
      const parsed = readTranscript(
        path,
        format,
        request.source,
        request.ts,
        prior,
      )
      fault('worker-after-parse')
      const config = authorize(request.cwd, request.projectId)
      // A symlink or allowlist change after parsing invalidates the saved observation.
      if (transcriptPath(request.path, request.source, request.manual) !== path)
        continue
      const committed = transaction(this.db, () => {
        const active = job ? currentJob(this.db, job) : undefined
        if (job && !active) return true
        if (envelopeId && alreadyProcessed(this.db, envelopeId)) return true
        if (snapshot().hash !== config.hash) return false
        const actual = sourceRecord(this.db, request, path)
        if (!sameCursor(actual, prior)) return false
        if (
          !this.db
            .prepare('SELECT 1 FROM project_identities WHERE id = ?')
            .get(request.projectId)
        ) {
          identities(this.db, config)
        }
        const revision = saveTranscript(
          this.db,
          request,
          path,
          format,
          prior,
          parsed,
        )
        if (revision && config.config.extraction.enabled)
          enqueueExtraction(this.db, revision.sessionId, revision.revision)
        delayedNext(this.db, delayed, request, envelopeId, parsed.partial)
        if (envelopeId) markProcessed(this.db, envelopeId)
        if (active) complete(this.db, active)
        return true
      })
      if (committed) return
    }
    throw Error('transcript cursor or config changed during ingestion')
  }

  private drainJobs(): void {
    for (;;) {
      snapshot()
      const job = claim(this.db, this.owner, loadMachine().machine_id)
      if (!job) return
      try {
        if (job.type === 'extract_session') this.extractSession(job)
        else {
          const delayed = JSON.parse(job.payload) as DelayedIngest
          this.archive(delayed.request, undefined, delayed, job)
        }
      } catch (error) {
        if (configInvalid(error)) throw error
        if (error instanceof IdentityChanged) {
          transaction(this.db, () => {
            const active = currentJob(this.db, job)
            if (active) complete(this.db, active)
          })
        } else {
          fault('worker-before-retry')
          retry(this.db, job, redact(String(error)).slice(0, 500))
        }
      }
    }
  }

  private extractSession(job: Job): void {
    const { sessionId } = JSON.parse(job.payload) as { sessionId: string }
    const session = this.db
      .prepare('SELECT * FROM sessions WHERE id = ? AND machine_id = ?')
      .get(sessionId, job.machine_id) as unknown as Session | undefined
    if (session) authorize(session.cwd, session.project_id)
    const turns =
      session &&
      (this.db
        .prepare(
          `SELECT t.id, t.turn_index, t.external_event_id,
      t.role, t.provenance, t.content, t.tool_summary FROM session_turns t JOIN sessions s ON s.id = t.session_id
      WHERE s.id = ? AND s.machine_id = ? AND s.session_revision = ? ORDER BY t.turn_index, t.rowid_id`,
        )
        .all(session.id, job.machine_id, job.claimed_revision) as unknown as
        StoredTurn[] | undefined)
    const outputs = turns?.length ? extract(turns) : undefined
    fault('worker-extract-before-complete')
    const config = session && authorize(session.cwd, session.project_id)
    transaction(this.db, () => {
      const active = currentJob(this.db, job)
      if (!active) return
      if (config && snapshot().hash !== config.hash)
        throw Error('config changed during extraction')
      const latest = this.db
        .prepare('SELECT session_revision FROM sessions WHERE id = ? AND machine_id = ?')
        .get(sessionId, job.machine_id)
      if (
        session &&
        outputs &&
        config?.config.extraction.enabled &&
        active.claimed_revision === active.desired_revision &&
        latest?.session_revision === active.claimed_revision
      ) {
        summary(
          this.db,
          session.project_id,
          session.id,
          outputs.title,
          outputs.content,
        )
        for (const proposal of outputs.candidates)
          propose(
            this.db,
            session.project_id,
            session.id,
            proposal.content,
            proposal.evidence,
          )
        this.db
          .prepare(
            'UPDATE sessions SET title = ?, summary = ?, files_touched = ? WHERE id = ?',
          )
          .run(
            outputs.title,
            outputs.content,
            JSON.stringify(outputs.files),
            session.id,
          )
      }
      complete(this.db, active)
    })
  }
}
