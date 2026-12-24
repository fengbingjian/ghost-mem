import type { DB } from '../db.js'
import { tokenizeForFtsIndex } from '../memory.js'
import { hash, now, uuid } from '../util.js'
import type { Cursor, Format, Transcript, Turn } from './transcript.js'
import type { IngestRequest } from './jobs.js'

export interface Source extends Cursor {
  id: string
  machine_id: string
  project_id: string
  session_id: string
  generation: number
  cursor_version: number
  sequence_json: string
}

export interface Session {
  id: string
  machine_id: string
  project_id: string
  cwd: string
  session_revision: number
  turn_count: number
}

export interface StoredTurn {
  id: string
  turn_index: number
  external_event_id: string | null
  role: Turn['role']
  provenance: Turn['provenance']
  content: string
  tool_summary: string
}

export function sourceRecord(
  db: DB,
  request: IngestRequest,
  path: string,
): Source | undefined {
  return db
    .prepare(
      `SELECT * FROM transcript_sources
    WHERE machine_id = ? AND source_agent = ? AND external_session_id = ? AND source_path = ?`,
    )
    .get(request.machineId, request.source, request.externalSessionId, path) as unknown as
    Source | undefined
}

export function sameCursor(
  source: Source | undefined,
  prior: Source | undefined,
): boolean {
  return (
    source?.id === prior?.id && source?.cursor_version === prior?.cursor_version
  )
}

function sameObservation(
  prior: Source | undefined,
  transcript: Transcript,
): boolean {
  const next = transcript.cursor
  return Boolean(
    prior &&
    !transcript.rewritten &&
    prior.file_identity === next.file_identity &&
    prior.byte_offset === next.byte_offset &&
    prior.anchor_hash === next.anchor_hash &&
    prior.chunk_hashes_json === next.chunk_hashes_json &&
    prior.last_size === next.last_size,
  )
}

function signature(role: string, content: string, toolSummary: string): string {
  return JSON.stringify([role, content, toolSummary])
}

function reconcile(
  db: DB,
  session: Session,
  generation: number,
  transcript: Transcript,
  prior?: Source,
) {
  const previous: string[] = JSON.parse(prior?.sequence_json ?? '[]')
  const sequence = transcript.rewritten ? [] : previous
  let turnCount = session.turn_count
  let changed = false
  if (!transcript.turns.length) return { turnCount, changed, sequence }

  const existing = db
    .prepare(
      `SELECT id, turn_index, external_event_id, role, provenance, content, tool_summary, ts
    FROM session_turns WHERE session_id = ? ORDER BY turn_index, rowid_id`,
    )
    .all(session.id) as unknown as StoredTurn[]
  // Turn indices are session-wide. Rewrites retain the identity and index of matched turns.
  let nextIndex = (existing.at(-1)?.turn_index ?? 0) + 1
  const ids = new Map<string, StoredTurn>()
  const rows = new Map(existing.map((t) => [t.id, t]))
  for (const row of existing)
    if (row.external_event_id) ids.set(row.external_event_id, row)
  // The archive keeps historical turns. Only the previous source sequence can
  // anchor a rewrite, since insertion order diverges after a middle edit.
  const positions = new Map<string, number>()
  const anonymous = new Map<string, { positions: number[]; offset: number }>()
  if (transcript.rewritten)
    previous.forEach((id, index) => {
      const row = rows.get(id)
      if (!row) return
      if (row.external_event_id) {
        positions.set(row.external_event_id, index)
        return
      }
      const key = signature(row.role, row.content, row.tool_summary)
      const bucket = anonymous.get(key) ?? {
        positions: [] as number[],
        offset: 0,
      }
      bucket.positions.push(index)
      anonymous.set(key, bucket)
    })
  let right = previous.length,
    left = -1
  const ceilings = new Array<number>(transcript.turns.length)
  for (let i = transcript.turns.length - 1; i >= 0; i--) {
    ceilings[i] = right
    const event = transcript.turns[i].eventId
    if (event) right = positions.get(event) ?? right
  }

  const insert = db.prepare(`INSERT INTO session_turns
    (session_id, machine_id, generation, id, turn_index, external_event_id, role, provenance, content, tool_summary, content_hash, search_text, ts)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const update =
    db.prepare(`UPDATE session_turns SET generation = ?, role = ?, provenance = ?, content = ?,
    tool_summary = ?, content_hash = ?, search_text = ? WHERE id = ?`)
  for (const [i, turn] of transcript.turns.entries()) {
    let match = turn.eventId ? ids.get(turn.eventId) : undefined
    if (turn.eventId) left = Math.max(left, positions.get(turn.eventId) ?? -1)
    else if (transcript.rewritten) {
      const bucket = anonymous.get(
        signature(turn.role, turn.content, turn.toolSummary),
      )
      if (bucket) {
        while (bucket.positions[bucket.offset] <= left) bucket.offset++
        for (let j = bucket.offset; j < bucket.positions.length; j++) {
          const pos = bucket.positions[j]
          if (pos >= ceilings[i]) break
          const row = rows.get(previous[pos])!
          if (
            turn.explicitTs &&
            (row as StoredTurn & { ts: string }).ts !== turn.ts
          )
            continue
          match = row
          left = pos
          bucket.offset = j + 1
          break
        }
      }
    }
    if (
      match &&
      match.role === turn.role &&
      match.provenance === turn.provenance &&
      match.content === turn.content &&
      match.tool_summary === turn.toolSummary
    ) {
      sequence.push(match.id)
      continue
    }

    const digest = hash(turn.content)
    const search = tokenizeForFtsIndex(`${turn.content}\n${turn.toolSummary}`)
    if (match) {
      update.run(
        generation,
        turn.role,
        turn.provenance,
        turn.content,
        turn.toolSummary,
        digest,
        search,
        match.id,
      )
    } else {
      const id = uuid()
      const index = nextIndex++
      insert.run(
        session.id,
        session.machine_id,
        generation,
        id,
        index,
        turn.eventId,
        turn.role,
        turn.provenance,
        turn.content,
        turn.toolSummary,
        digest,
        search,
        turn.ts,
      )
      match = {
        id,
        turn_index: index,
        external_event_id: turn.eventId,
        role: turn.role,
        provenance: turn.provenance,
        content: turn.content,
        tool_summary: turn.toolSummary,
      }
      turnCount++
    }
    Object.assign(match, {
      role: turn.role,
      provenance: turn.provenance,
      content: turn.content,
      tool_summary: turn.toolSummary,
    })
    if (turn.eventId) ids.set(turn.eventId, match)
    sequence.push(match.id)
    changed = true
  }
  return { turnCount, changed, sequence }
}

export function saveTranscript(
  db: DB,
  request: IngestRequest,
  path: string,
  format: Format,
  prior: Source | undefined,
  transcript: Transcript,
): { sessionId: string; revision: number } | undefined {
  if (sameObservation(prior, transcript)) return
  const ts = now()
  db.prepare(
    `INSERT INTO sessions (id, source_agent, external_session_id, project_id, machine_id, cwd, started_at, last_event_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (source_agent, external_session_id, project_id, machine_id) DO NOTHING`,
  ).run(
    uuid(),
    request.source,
    request.externalSessionId,
    request.projectId,
    request.machineId,
    request.cwd,
    request.ts,
    request.ts,
  )
  const session = db
    .prepare(
      'SELECT * FROM sessions WHERE machine_id = ? AND source_agent = ? AND external_session_id = ? AND project_id = ?',
    )
    .get(
      request.machineId,
      request.source,
      request.externalSessionId,
      request.projectId,
    ) as unknown as Session
  const generation = (prior?.generation ?? 1) + Number(transcript.rewritten)
  const { turnCount, changed, sequence } = reconcile(
    db,
    session,
    generation,
    transcript,
    prior,
  )
  const cursor = transcript.cursor
  if (prior) {
    db.prepare(
      `UPDATE transcript_sources SET file_identity = ?, generation = ?, byte_offset = ?,
      anchor_hash = ?, chunk_hashes_json = ?, last_size = ?,
      sequence_json = ?, cursor_version = cursor_version + 1, last_observed_at = ?, updated_at = ? WHERE id = ?`,
    ).run(
      cursor.file_identity,
      generation,
      cursor.byte_offset,
      cursor.anchor_hash,
      cursor.chunk_hashes_json,
      cursor.last_size,
      JSON.stringify(sequence),
      ts,
      ts,
      prior.id,
    )
  } else {
    db.prepare(
      `INSERT INTO transcript_sources (id, session_id, machine_id, source_agent, external_session_id, project_id,
      source_path, format, file_identity, generation, byte_offset, anchor_hash, chunk_hashes_json, last_size,
      sequence_json, cursor_version, last_observed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      uuid(),
      session.id,
      request.machineId,
      request.source,
      request.externalSessionId,
      request.projectId,
      path,
      format,
      cursor.file_identity,
      generation,
      cursor.byte_offset,
      cursor.anchor_hash,
      cursor.chunk_hashes_json,
      cursor.last_size,
      JSON.stringify(sequence),
      ts,
      ts,
    )
  }
  if (!changed) return

  db.prepare(
    `UPDATE sessions SET cwd = ?, turn_count = ?, session_revision = session_revision + 1,
    last_event_at = MAX(last_event_at, ?) WHERE id = ?`,
  ).run(request.cwd, turnCount, request.ts, session.id)
  return { sessionId: session.id, revision: session.session_revision + 1 }
}
