import { setImmediate as yieldLoop } from 'node:timers/promises'
import { AgentError, AgentRunner, maintenanceText, type MaintenanceOperation } from '../agent/index.js'
import type { Execution } from '../automation/executor.js'
import type { MaintenanceInput, Scope } from '../automation/schedule.js'
import { snapshot as currentConfig } from '../config.js'
import { configuredBindingPaths, projectRepository, repositoryFingerprint } from './repository.js'
import type { DB } from '../db.js'
import { visibleMemory } from '../locality.js'
import type { MemoryRow } from '../memory.js'
import { hash, now, uuid } from '../util.js'
import { buildSnapshot, explorationPrompt, groupBytes, groupKey, groupLimit, itemFile, memoryNumber, runBytes, type FrozenTarget } from './snapshot.js'

const maxCalls = 20
const maxProposals = 100
const changed = () => new AgentError('invalid_target', 'Memory changed during scan')

type Group = { key: string; targets: FrozenTarget[] }
type LocalCursor = Scope & { groupKey: string; after_id: string; after_updated_at: string; swept_at: string; localDeferred: number }
type Fields = Extract<MaintenanceOperation, { action: 'update' }>['fields']
export type ProposalPayload = {
  fields?: Fields
  keep_id?: string
  evidence?: { ref: string; quote: string; matched: boolean }[]
  _meta: {
    refs: string[]; keepRef?: string; source: 'agent' | 'local'; groupKey: string; order: number
    truncated: boolean; redacted: boolean
  }
}

const LOCAL_DONE_SENTINEL = '9999-12-31T23:59:59.999Z'

function freeze(db: DB, run: Execution['run'], input: MaintenanceInput) {
  const visible = visibleMemory(run.machine_id)
  const select = db.prepare(`SELECT id,version,scope_type,scope_id,locality,tier,machine_id,updated_at FROM memories m
    WHERE status='active' AND updated_at<=? AND ` + visible.sql + ` AND EXISTS (
      SELECT 1 FROM json_each(?) s WHERE s.value->>'scope_type'=m.scope_type AND s.value->>'scope_id'=m.scope_id)
    ORDER BY scope_type,scope_id,locality,tier,updated_at,id`)
  const rows = select.all(run.started_at, ...visible.params, JSON.stringify(input.scopes)) as Omit<FrozenTarget, 'ref' | 'truncated' | 'redacted'>[]
  const groups = new Map<string, Group>()
  rows.forEach((row, index) => {
    const key = groupKey(row)
    const group = groups.get(key) ?? { key, targets: [] }
    group.targets.push({ ...row, ref: memoryNumber(index), truncated: false, redacted: false })
    groups.set(key, group)
  })
  const history = db.prepare(`SELECT g.value->>'groupKey' AS key,max(r.finished_at) AS swept
    FROM automation_runs r,json_each(r.coverage_json,'$.groupSummaries') g
    WHERE r.machine_id=? AND r.kind='maintenance' AND r.status IN ('succeeded','awaiting_review')
      AND g.value->>'status' IN ('completed','local_only') GROUP BY key`).all(run.machine_id)
  const swept = new Map(history.map(row => [row.key, String(row.swept)]))
  const cursorHistory = db.prepare('SELECT scope_type,scope_id,swept_at FROM maintenance_cursors').all()
  const cursorSwept = new Map(cursorHistory.map(row => [JSON.stringify([row.scope_type, row.scope_id]), String(row.swept_at)]))
  const lastTouch = (group: Group) => {
    const a = swept.get(group.key) ?? ''
    const { scope_type, scope_id } = group.targets[0]
    const b = cursorSwept.get(JSON.stringify([scope_type, scope_id])) ?? ''
    return a > b ? a : b
  }
  return [...groups.values()].sort((a, b) => lastTouch(a).localeCompare(lastTouch(b)))
}

async function exactMatches(group: Group, load: (target: FrozenTarget) => MemoryRow, signal: AbortSignal) {
  const matches = new Map<string, FrozenTarget[]>()
  let index = 0
  for (const target of group.targets) {
    signal.throwIfAborted()
    const row = load(target)
    const normalized = row.content.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase()
    const key = row.fingerprint + ':' + normalized
    const copies = matches.get(key) ?? []
    copies.push(target)
    matches.set(key, copies)
    if (++index % 32 === 0) await yieldLoop()
  }
  return [...matches.values()].filter(copies => copies.length > 1)
}

export function saveCursors(db: DB, run: Execution['run']) {
  const row = db.prepare('SELECT coverage_json FROM automation_runs WHERE id=?').get(run.id)!
  const coverage = JSON.parse(String(row.coverage_json))
  const cursors: (LocalCursor & { generated?: number })[] = coverage.localCursors ?? []
  const summaries: GroupReport[] = coverage.groupSummaries ?? []
  const advance = db.prepare(`INSERT INTO maintenance_cursors (scope_type,scope_id,after_updated_at,after_id,swept_at) VALUES(?,?,?,?,?)
    ON CONFLICT(scope_type,scope_id) DO UPDATE SET after_updated_at=excluded.after_updated_at,
    after_id=excluded.after_id,swept_at=excluded.swept_at`)
  const clear = db.prepare('DELETE FROM maintenance_cursors WHERE scope_type=? AND scope_id=?')
  for (const cursor of cursors) {
    const deferredSemantic = summaries.some(item => item.scope.scope_type === cursor.scope_type
      && item.scope.scope_id === cursor.scope_id && item.status === 'budget_deferred')
    if (cursor.localDeferred > 0) {
      if ((cursor.generated ?? 0) > 0)
        advance.run(cursor.scope_type, cursor.scope_id, cursor.after_updated_at, cursor.after_id, cursor.swept_at)
    } else if (deferredSemantic && (cursor.generated ?? 0) > 0) {
      advance.run(cursor.scope_type, cursor.scope_id, LOCAL_DONE_SENTINEL, '', cursor.swept_at)
    } else if (!deferredSemantic) {
      clear.run(cursor.scope_type, cursor.scope_id)
    }
  }
}

export function finishReview(db: DB, runId: string) {
  db.prepare(`UPDATE automation_runs SET status='succeeded',version=version+1 WHERE id=? AND status='awaiting_review'
    AND NOT EXISTS (SELECT 1 FROM maintenance_proposals WHERE run_id=? AND status='pending')`).run(runId, runId)
}

export function supersedePrevious(db: DB, run: Execution['run']) {
  const superseded = db.prepare(`UPDATE maintenance_proposals AS old SET status='superseded',version=version+1,updated_at=?
    WHERE old.status='pending' AND old.run_id<>? AND old.run_id IN (
      SELECT id FROM automation_runs WHERE machine_id=? AND status='awaiting_review')
    AND EXISTS (SELECT 1 FROM maintenance_proposals fresh JOIN automation_runs r ON r.id=fresh.run_id,
      json_each(r.coverage_json,'$.groupSummaries') g
      WHERE fresh.run_id=? AND fresh.status='pending' AND fresh.dedupe_key=old.dedupe_key
        AND g.value->>'groupKey'=fresh.payload_json->>'$._meta.groupKey'
        AND g.value->>'status' IN ('completed','local_only') AND g.value->>'truncated'=0
        AND NOT EXISTS (
          SELECT target.value, old.expected_versions_json ->> target.key FROM json_each(old.target_ids_json) target
          EXCEPT
          SELECT target.value, fresh.expected_versions_json ->> target.key FROM json_each(fresh.target_ids_json) target
        )) RETURNING run_id`).all(now(), run.id, run.machine_id, run.id)
  for (const id of new Set(superseded.map(row => String(row.run_id)))) finishReview(db, id)
}

function unchanged(row: MemoryRow, fields: Fields) {
  return Object.entries(fields).every(([name, value]) => name === 'tags'
    ? JSON.stringify(value) === row.tags : row[name as keyof MemoryRow] === value)
}

function proposal(operation: MaintenanceOperation, targets: FrozenTarget[], source: 'agent' | 'local', order: number,
  bodies?: Map<string, string>) {
  const ids = targets.map(target => target.id)
  const fields = 'fields' in operation ? operation.fields : undefined
  const payload: ProposalPayload = { fields, _meta: {
    refs: operation.targets, source, groupKey: groupKey(targets[0]), order,
    truncated: targets.some(target => target.truncated), redacted: targets.some(target => target.redacted),
  } }
  let kind = 'stale'
  let action: string = operation.action
  if (operation.action === 'merge') {
    kind = 'duplicate'
    payload.keep_id = ids[operation.targets.indexOf(operation.keep)]
    payload._meta.keepRef = operation.keep
  } else if (operation.action === 'conflict') {
    kind = 'conflict'
    action = 'manual_review'
    payload.evidence = operation.evidence?.map(entry => ({ ...entry, matched: bodies!.get(entry.ref)!.includes(entry.quote) }))
  } else if (operation.action === 'update') {
    const metadata = Object.keys(operation.fields).every(name => ['category', 'topic', 'tags'].includes(name))
    kind = metadata ? 'taxonomy' : 'stale'
    action = metadata ? 'reclassify' : 'revise'
  }
  const key = hash(JSON.stringify([source, action, [...ids].sort(), Object.keys(fields ?? {}).sort()]))
  return { ids, versions: targets.map(target => target.version), kind, action, key, payload, reason: operation.reason }
}

type GroupReport = {
  repoInspected?: boolean
  groupKey: string; scope: Scope; total: number; bytes: number; exported: number; truncated: number; summary: string
  status: 'completed' | 'local_only' | 'scope_too_large' | 'budget_deferred' | 'agent_unavailable'
}

export function lookupRepository(run: Pick<Execution['run'], 'trigger'>, input: MaintenanceInput, scope: Scope) {
  const lookup = input.repoLookup
  if (run.trigger !== 'manual' || lookup?.enabled !== true || scope.scope_type !== 'project') return
  const expected = lookup.fingerprints?.[scope.scope_id]
  if (!expected || !lookup.allowRoots?.length) return
  const repo = projectRepository(currentConfig(), scope.scope_id, lookup.allowRoots)
  if (repo && repositoryFingerprint(repo) === expected) return repo
}

export async function scanMaintenance(db: DB, { run, signal, commit }: Execution) {
  const input: MaintenanceInput = JSON.parse(run.input_json)
  const deadline = Date.parse(run.started_at) + 3600000
  const remainingTime = () => {
    signal.throwIfAborted()
    const ms = deadline - Date.now()
    if (ms <= 0) throw new AgentError('timeout', 'Maintenance exceeded its 60 minute budget')
    return ms
  }
  remainingTime()
  const checkpoint = JSON.parse(run.checkpoint_json)
  const groups: Group[] = checkpoint.groups ?? freeze(db, run, input)
  const reports: GroupReport[] = checkpoint.groupSummaries ?? []
  const progress = {
    calls: checkpoint.calls ?? 0, processed: checkpoint.processed ?? 0, proposals: checkpoint.proposals ?? 0,
    duplicates: checkpoint.duplicates ?? 0, skippedUpdates: checkpoint.skippedUpdates ?? 0,
    duplicateOperations: checkpoint.duplicateOperations ?? 0, bytes: checkpoint.bytes ?? 0, batch: checkpoint.batch,
    localDeferred: checkpoint.localDeferred ?? 0, localSkipped: checkpoint.localSkipped ?? 0,
    skippedTopics: checkpoint.skippedTopics ?? 0, localCursors: (checkpoint.localCursors ?? []) as LocalCursor[],
  }
  const total = groups.reduce((sum, group) => sum + group.targets.length, 0)
  const runner = new AgentRunner()
  const visible = visibleMemory(run.machine_id)
  const read = db.prepare("SELECT * FROM memories m WHERE id=? AND status='active' AND " + visible.sql)
  const load = (target: FrozenTarget) => {
    const row = read.get(target.id, ...visible.params) as MemoryRow | undefined
    if (!row || row.version !== target.version || row.machine_id !== target.machine_id || groupKey(row) !== groupKey(target))
      throw changed()
    return row
  }
  const insert = db.prepare(`INSERT INTO maintenance_proposals(id,run_id,kind,dedupe_key,target_ids_json,expected_versions_json,
    action,payload_json,rationale,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,dedupe_key) DO NOTHING`)
  const save = (item: ReturnType<typeof proposal>) => {
    const time = now()
    const result = insert.run(uuid(), run.id, item.kind, item.key, JSON.stringify(item.ids), JSON.stringify(item.versions),
      item.action, JSON.stringify(item.payload), item.reason, time, time)
    if (result.changes) progress.proposals++
    else progress.duplicateOperations++
  }
  const persist = () => {
    const skipped = reports.filter(group => !['completed', 'local_only'].includes(group.status))
    const completed = reports.filter(group => group.status === 'completed')
    const summary = [`共 ${total} 条记忆，完成 ${completed.length} 组语义探查，生成 ${progress.proposals} 条提案。`,
      ...completed.map(group => group.summary), ...skipped.map(group => group.summary)].join('\n').slice(0, 2000)
    const report = { ...progress, summary, groupSummaries: reports, total, remaining: total - progress.processed,
      scopes: input.scopes.length, completedGroups: completed.length,
      partial: skipped.length > 0 || reports.length < groups.length || progress.localSkipped > 0 || progress.skippedTopics > 0,
      exported: reports.reduce((sum, group) => sum + group.exported, 0),
      truncated: reports.reduce((sum, group) => sum + group.truncated, 0),
      limits: { groupLimit, groupBytes, runBytes, maxCalls, maxProposals } }
    db.prepare('UPDATE automation_runs SET checkpoint_json=?,progress_json=?,coverage_json=?,version=version+1 WHERE id=?')
      .run(JSON.stringify({ ...report, groups, preprocessed: checkpoint.preprocessed }), JSON.stringify(report), JSON.stringify(report), run.id)
  }
  if (!checkpoint.groups) commit(persist)

  if (!checkpoint.preprocessed) {
    const local: ReturnType<typeof proposal>[] = []
    const cursors = db.prepare('SELECT after_updated_at,after_id,swept_at FROM maintenance_cursors WHERE scope_type=? AND scope_id=?')
    const scopes = new Map<string, Group[]>()
    for (const group of groups) {
      const { scope_type, scope_id } = group.targets[0]
      const key = JSON.stringify([scope_type, scope_id])
      const list = scopes.get(key) ?? []
      list.push(group)
      scopes.set(key, list)
    }
    for (const list of scopes.values()) {
      const { scope_type, scope_id } = list[0].targets[0]
      const repositoryPath = lookupRepository(run, input, { scope_type, scope_id })?.path
      const redactPaths = configuredBindingPaths(currentConfig(), { scope_type, scope_id })
      const previous = cursors.get(scope_type, scope_id)
      const cursor: LocalCursor & { generated?: number } = { scope_type, scope_id, groupKey: '', after_id: String(previous?.after_id ?? ''),
        after_updated_at: String(previous?.after_updated_at ?? ''), swept_at: now(), localDeferred: 0, generated: 0 }
      const localDone = cursor.after_updated_at === LOCAL_DONE_SENTINEL
      list.sort((a, b) => Number(a.targets[0].ref.slice(1)) - Number(b.targets[0].ref.slice(1)))
      const start = localDone ? list.length : list.findIndex(group => group.targets.some(target => target.id === cursor.after_id))
      const afterTime = cursor.after_updated_at, afterId = cursor.after_id
      for (const [index, group] of list.entries()) {
        remainingTime()
        const blocks: { targets: FrozenTarget[]; representative: FrozenTarget }[] = []
        for (const copies of await exactMatches(group, load, signal)) {
          for (let offset = 0; offset < copies.length;) {
            const size = copies.length - offset === 9 ? 7 : 8
            blocks.push({ targets: copies.slice(offset, offset + size), representative: copies[0] })
            offset += size
          }
        }
        blocks.sort((a, b) => a.targets[0].updated_at.localeCompare(b.targets[0].updated_at) || a.targets[0].id.localeCompare(b.targets[0].id))
        for (const [position, { targets, representative }] of blocks.entries()) {
          const keep = targets[0]
          let body = ''
          for (const target of targets) {
            const file = itemFile(target, load(target), run.machine_id)
            if (target === keep) body = file.body
          }
          if (position % 16 === 0) await yieldLoop()
          body = maintenanceText(body, repositoryPath, undefined, redactPaths)
          if (targets.some(target => target.truncated) || body.length > 50000) {
            progress.localSkipped++
            continue
          }
          for (const copy of targets) if (copy !== representative) copy.duplicateOf = representative.ref
          if (localDone || index < start || (index === start && (keep.updated_at < afterTime ||
            (keep.updated_at === afterTime && keep.id <= afterId)))) continue
          if (local.length >= maxProposals) {
            cursor.localDeferred++
            progress.localDeferred++
            continue
          }
          const operation: MaintenanceOperation = {
            action: 'merge', targets: targets.map(target => target.ref), keep: keep.ref,
            fields: { content: body }, reason: '同一分组内的正文规范化后完全一致。',
          }
          local.push(proposal(operation, targets, 'local', local.length + 1))
          progress.duplicates += targets.length - 1
          cursor.generated = (cursor.generated ?? 0) + 1
          cursor.groupKey = group.key
          cursor.after_id = keep.id
          cursor.after_updated_at = keep.updated_at
        }
      }
      if (previous || cursor.localDeferred || (cursor.generated ?? 0) > 0) progress.localCursors.push(cursor)
    }
    commit(() => {
      remainingTime()
      for (const item of local) {
        for (const [index, id] of item.ids.entries()) {
          const row = read.get(id, ...visible.params) as MemoryRow | undefined
          if (!row || row.version !== item.versions[index] || groupKey(row) !== item.payload._meta.groupKey) throw changed()
        }
        save(item)
      }
      checkpoint.preprocessed = true
      persist()
    })
  }

  for (const group of groups.slice(reports.length)) {
    remainingTime()
    const targets = group.targets
    const { scope_type, scope_id } = targets[0]
    const report: GroupReport = { groupKey: group.key, scope: { scope_type, scope_id }, total: targets.length,
      bytes: 0, exported: 0, truncated: 0, summary: '', status: 'completed' }
    const complete = () => {
      if (report.status === 'completed' || report.status === 'local_only') progress.processed += targets.length
      reports.push(report)
      persist()
    }
    const skip = (status: GroupReport['status'], summary: string) => {
      report.status = status
      report.summary = summary
      commit(complete)
    }
    report.truncated = targets.filter(target => target.truncated).length
    if (progress.calls >= maxCalls || progress.proposals >= maxProposals) {
      skip('budget_deferred', '调用或提案预算已用完，推迟本组。')
      continue
    }
    if (targets.length <= groupLimit && targets.length > 1 && targets.every(target => target === targets[0] || target.duplicateOf === targets[0].ref)) {
      skip('local_only', '本组仅含精确重复，已在本地处理。')
      continue
    }
    const snapshot = await buildSnapshot(targets, load, run.machine_id, signal)
    report.bytes = snapshot.bytes
    report.truncated = targets.filter(target => target.truncated).length
    if (snapshot.tooLarge) {
      skip('scope_too_large', '本组超出快照大小或条数限制，跳过语义探查。')
      continue
    }
    if (progress.bytes + snapshot.bytes > runBytes) {
      skip('budget_deferred', '本次快照累计大小超限，推迟本组。')
      continue
    }
    const budget = maxProposals - progress.proposals
    const refs = new Map(targets.map(target => [target.ref, target]))
    commit(() => {
      progress.batch = { number: progress.calls + 1, status: 'snapshot_ready', groupKey: group.key }
      persist()
    })
    const exploreRepository = lookupRepository(run, input, report.scope)
    const redactPaths = configuredBindingPaths(currentConfig(), report.scope)
    const result = await runner.run({ protocol: 'maintenance', mode: 'explore-readonly', snapshotFiles: snapshot.files,
      context: { redactPaths },
      exploreRepository, repositoryPrompt: exploreRepository && explorationPrompt(budget, exploreRepository),
      verifyExploreRepository: () => Boolean(lookupRepository(run, input, report.scope)),
      provider: input.auto ? 'auto' : run.provider, model: run.model, prompt: explorationPrompt(budget),
      timeoutMs: Math.min(remainingTime(), run.timeout_seconds * 1000), signal,
      beforeDispatch: () => commit(() => {
        remainingTime()
        progress.calls++
        progress.batch.status = 'dispatched'
        progress.bytes += snapshot.bytes
        persist()
      }),
    }).catch(error => {
      if (error instanceof AgentError && error.code === 'agent_unavailable' && progress.batch.status === 'snapshot_ready' && progress.proposals)
        return undefined
      throw error
    })
    if (!result) {
      skip('agent_unavailable', '只读探查工具不可用，已保留本地提案。')
      continue
    }
    if (result.result.operations.length > budget) throw new AgentError('invalid_output', 'Agent exceeded proposal budget')
    commit(() => {
      remainingTime()
      if (input.auto) db.prepare('UPDATE automation_runs SET provider=? WHERE id=?').run(result.provider, run.id)
      for (const operation of result.result.operations) {
        const selected = operation.targets.map(ref => refs.get(ref)!)
        const rows = selected.map(load)
        if (rows[0].tier === 'episodic' && 'fields' in operation && operation.fields.topic) {
          progress.skippedTopics++
          continue
        }
        if (selected.some(target => target.truncated) && (operation.action === 'archive' || operation.action === 'merge' ||
          (operation.action === 'update' && operation.fields.content !== undefined)))
          throw new AgentError('invalid_output', 'Destructive operation on a truncated memory')
        if (operation.action === 'update' && unchanged(rows[0], operation.fields)) {
          progress.skippedUpdates++
          continue
        }
        save(proposal(operation, selected, 'agent', progress.proposals + 1, snapshot.bodies))
      }
      progress.batch.status = 'completed'
      report.repoInspected = result.repoInspected === true
      report.summary = result.result.summary
      report.exported = snapshot.bodies.size
      complete()
    })
  }
  if (!progress.proposals && reports.length && reports.every(group => group.status === 'scope_too_large'))
    throw new AgentError('scope_too_large', '所有分组均超出快照限制，未完成语义整理。')
}
