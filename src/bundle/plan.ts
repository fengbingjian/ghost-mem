import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { stringify } from 'yaml'
import { configPath, defaultConfig, normalizeGitRemote, snapshot, validateRepoIdentity, type ConfigSnapshot, type Config } from '../config.js'
import { checkVersions, dbPath } from '../db.js'
import { transaction, type DB } from '../lock.js'
import { fingerprint, projectCoreStats } from '../memory.js'
import { loadMachine } from '../machine.js'
import { linkedCore } from '../access.js'
import { visibleMemory } from '../locality.js'
import { diagnoseTopic } from '../taxonomy.js'
import { hash } from '../util.js'
import { bindingPaths } from './export.js'
import { assertImportReady } from './recovery.js'
import { checkPortableText, validateBundle, type PortableMemory, type WorkspaceBundle } from './schema.js'
import { emptyCounts, ImportConflictError, type Entity, type ImportAction, type ImportOptions, type ImportPlan, type ImportReport } from './types.js'

const byId = (a: { id: string }, b: { id: string }) => a.id < b.id ? -1 : Number(a.id !== b.id)
const arrays = { template: 'templates', group: 'groups', project: 'projects' } as const
const kinds = ['template', 'group', 'project'] as const
const remoteOf = (value: string | undefined) => value && (validateRepoIdentity(value) ? value : normalizeGitRemote(value))
const json = (value: unknown) => JSON.stringify(value, (_key, item: unknown) => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item
  return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : Number(a !== b)))
})

export function verifyConfigHash(snap: ConfigSnapshot, expected?: string) {
  if (expected !== undefined && expected !== snap.hash) throw new ImportConflictError('Stale expectedConfigHash')
}

function planEntities(db: DB | undefined, bundle: WorkspaceBundle, next: Config, report: ImportReport) {
  const mappings = new Map<string, string>(), history = new Map<string, { kind: Entity; archived: boolean }>()
  const taken = new Map<string, Entity | 'binding'>()
  for (const kind of kinds) {
    for (const item of next[arrays[kind]]) taken.set(item.id, kind)
    for (const row of db?.prepare(`SELECT id, archived_at FROM ${kind}_identities`).all() ?? []) {
      const id = String(row.id), archived = row.archived_at !== null
      const prior = history.get(id)
      history.set(id, { kind, archived: archived || Boolean(prior?.archived) || Boolean(prior && prior.kind !== kind) })
    }
  }
  for (const project of next.projects) for (const binding of project.bindings) taken.set(binding.id, 'binding')

  function recordCollision(kind: typeof kinds[number], source: { id: string }): boolean {
    const prior = history.get(source.id), owner = taken.get(source.id)
    const code = prior?.archived ? 'archived_identity' :
      (owner && owner !== kind) || (prior && prior.kind !== kind) ? 'identity_type_collision' : undefined
    if (!code) return false
    report.conflicts.push({ entity: kind, sourceId: source.id, code, blocking: true })
    report[arrays[kind]].skipped++
    return true
  }

  for (const kind of ['template', 'group'] as const) {
    const result = report[arrays[kind]], targets = next[arrays[kind]]
    const ids = new Map(targets.map((item) => [item.id, item]))
    const names = new Map(targets.map((item) => [item.name, item.id]))
    const slugs = new Map(targets.map((item) => [item.slug, item.id]))
    for (const source of bundle[arrays[kind]].slice().sort(byId)) {
      if (recordCollision(kind, source)) continue
      const target = ids.get(source.id)
      const collision = [names.get(source.name), slugs.get(source.slug), names.get(source.id), ids.get(source.name)?.id]
        .find((id) => id && id !== source.id)
      if (collision || source.name === source.id) {
        report.conflicts.push({ entity: kind, sourceId: source.id, targetId: collision, code: 'name_or_slug_collision', blocking: true })
        result.skipped++
        continue
      }
      mappings.set(source.id, source.id)
      const metadata = { name: source.name, slug: source.slug, description: source.description }
      if (!target) {
        const item = { id: source.id, ...metadata, templates: [] }
        if (kind === 'group') next.groups.push(item)
        else next.templates.push({ id: item.id, ...metadata })
        ids.set(item.id, item)
        names.set(item.name, item.id)
        slugs.set(item.slug, item.id)
        result.created++
      } else if (Object.entries(metadata).every(([key, value]) => target[key as keyof typeof metadata] === value)) {
        result.unchanged++
      } else if (report.onConflict === 'update') {
        names.delete(target.name)
        slugs.delete(target.slug)
        Object.assign(target, metadata)
        names.set(target.name, target.id)
        slugs.set(target.slug, target.id)
        result.updated++
      } else {
        report.conflicts.push({ entity: kind, sourceId: source.id, targetId: target.id, code: 'entity_metadata_changed', blocking: false })
        result.skipped++
      }
    }
  }

  const projects = new Map(next.projects.map((item) => [item.id, item]))
  const names = new Map(next.projects.map((item) => [item.name, item.id]))
  const remotes = new Map<string, Config['projects']>()
  for (const project of next.projects) {
    const remote = remoteOf(project.repo_identity)
    if (!remote) continue
    const matches = remotes.get(remote) ?? []
    matches.push(project)
    remotes.set(remote, matches)
  }
  const sourceRemotes = new Set<string>(), matched = new Set<string>()
  for (const source of bundle.projects.slice().sort(byId)) {
    if (recordCollision('project', source)) continue
    const identity = source.repo_identity
    const exact = projects.get(source.id), remoteMatches = identity ? remotes.get(identity) ?? [] : []
    const target = exact ?? remoteMatches[0]
    const existingRemote = remoteOf(exact?.repo_identity)
    const nameOwner = names.get(source.name) ?? names.get(source.id) ?? projects.get(source.name)?.id
    const code = (identity && sourceRemotes.has(identity)) || remoteMatches.length > 1 ? 'ambiguous_repo_identity' :
      exact && identity && ((exact.repo_identity && existingRemote !== identity) || (remoteMatches[0] && remoteMatches[0] !== exact)) ? 'contradictory_repo_identity' :
      target && matched.has(target.id) ? 'multiple_project_matches' :
      !target && (nameOwner || source.name === source.id) ? 'project_name_collision' : undefined
    if (identity) sourceRemotes.add(identity)
    if (code) {
      report.conflicts.push({ entity: 'project', sourceId: source.id, targetId: target?.id ?? nameOwner, code, blocking: true })
      report.projects.skipped++
      continue
    }
    const targetId = target?.id ?? source.id
    matched.add(targetId)
    mappings.set(source.id, targetId)
    if (target) report.projects.unchanged++
    else {
      const created = { id: source.id, name: source.name, description: source.description,
        ...(identity ? { repo_identity: identity } : {}), groups: [], templates: [], linked_projects: [], bindings: [] }
      next.projects.push(created)
      projects.set(created.id, created)
      names.set(created.name, created.id)
      report.projects.created++
    }
  }

  function add(entity: 'global' | 'group' | 'project', targetId: string, target: string[], sources: string[], relation: 'memberships' | 'references') {
    const current = new Set(target)
    for (const source of sources) {
      const addedId = mappings.get(source)
      if (addedId && !current.has(addedId)) {
        target.push(addedId)
        current.add(addedId)
        report[relation].push({ entity, targetId, addedId })
      }
    }
  }
  add('global', 'global', next.scopes.templates, bundle.global.templates, 'references')
  const ourGroups = new Map(next.groups.map((item) => [item.id, item])), ourProjects = new Map(next.projects.map((item) => [item.id, item]))
  for (const source of bundle.groups) {
    const target = ourGroups.get(mappings.get(source.id) ?? '')
    if (target) add('group', target.id, target.templates, source.templates, 'references')
  }
  for (const source of bundle.projects) {
    const target = ourProjects.get(mappings.get(source.id) ?? '')
    if (!target) continue
    add('project', target.id, target.templates, source.templates, 'references')
    add('project', target.id, target.groups, source.groups, 'memberships')
  }
  report.referencesAdded = report.references.length
  report.membershipsAdded = report.memberships.length
  return mappings
}

function planProjectLinks(db: DB | undefined, bundle: WorkspaceBundle, base: Config, next: Config,
  mappings: Map<string, string>, actions: ImportAction[], report: ImportReport) {
  const projects = new Map(next.projects.map((project) => [project.id, project]))
  const existing = new Set(base.projects.map(({ id }) => id))
  const edges = []
  for (const project of bundle.projects.slice().sort(byId)) {
    const source = projects.get(mappings.get(project.id) ?? '')
    for (const targetId of [...project.linked_projects].sort()) {
      const target = projects.get(mappings.get(targetId) ?? '')
      if (!source || !target || source.id === target.id) {
        const code = source && target ? 'project_link_self_reference' : 'project_link_unmapped'
        report.conflicts.push({ entity: 'project', sourceId: project.id, targetId, code, blocking: true })
        continue
      }
      if (source.linked_projects.includes(target.id)) continue
      source.linked_projects.push(target.id)
      edges.push({ source, target })
    }
  }
  if (!edges.length) return undefined
  const targets = [...new Set(edges.map(({ target }) => target.id))]
  const machine = db ? loadMachine().machine_id : ''
  const stats = projectCoreStats(db, targets, machine)
  const imported = new Map<string, number>()
  for (const { kind, memory } of actions) {
    if (kind === 'insert' && memory.tier === 'core' && memory.scope_type === 'project')
      imported.set(memory.scope_id, (imported.get(memory.scope_id) ?? 0) + 1)
  }
  report.projectLinks = edges.map(({ source, target }) => {
    const counts = stats.get(target.id)!
    const portableAdded = imported.get(target.id) ?? 0
    return { sourceId: source.id, sourceName: source.name, sourceExists: existing.has(source.id),
      targetId: target.id, targetName: target.name, targetExists: existing.has(target.id),
      coreCount: counts.core_count + portableAdded, portableCount: counts.portable_count + portableAdded,
      machineCount: counts.machine_count, existingCoreCount: counts.core_count }
  })
  report.projectLinksAdded = report.projectLinks.length
  if (!report.projectLinksAllowed)
    report.conflicts.push({ entity: 'workspace', sourceId: bundle.workspace.id, code: 'project_links_confirmation_required', blocking: true })
  // Bind confirmation to the visible contents as well as the counts.
  if (!db || !report.projectLinks.some(({ existingCoreCount }) => existingCoreCount)) return []
  const visible = visibleMemory(machine)
  return db.prepare(`SELECT id, version FROM memories m WHERE m.scope_id IN (SELECT value FROM json_each(?))
    AND ${linkedCore} AND ${visible.sql} ORDER BY id`)
    .all(JSON.stringify(targets), ...visible.params)
}

type TargetMemory = Omit<PortableMemory, 'tags' | 'locality' | 'status' | 'memory_kind'> & {
  tags: string; status: string; locality: string; machine_id: string | null; memory_kind: string;
  version: number; content_hash: string; fingerprint: string; supersedes_id: string | null; superseded_by: string | null;
}
const scopeKey = (memory: Pick<PortableMemory, 'scope_type' | 'scope_id'>) => `${memory.scope_type}/${memory.scope_id}`
const fpKey = (memory: Pick<PortableMemory, 'scope_type' | 'scope_id'>, fp: string) => `${scopeKey(memory)}/${fp}`
const portable = (row: TargetMemory) => row.status === 'active' && row.locality === 'portable' && row.machine_id === null &&
  (row.memory_kind === 'note' || row.memory_kind === 'rule') && row.category !== 'session_summary'
function samePayload(source: PortableMemory, row: TargetMemory) {
  return source.content === row.content && source.category === row.category && source.topic === row.topic &&
    source.memory_kind === row.memory_kind && source.title === row.title && source.summary === row.summary &&
    JSON.stringify(source.tags) === JSON.stringify(JSON.parse(row.tags))
}

function planMemories(db: DB | undefined, bundle: WorkspaceBundle, mappings: Map<string, string>, report: ImportReport) {
  const incoming = bundle.memories.flatMap((memory) => {
    const scopeId = memory.scope_type === 'global' ? 'global' : mappings.get(memory.scope_id)
    if (!scopeId) { report.memories.skipped++; return [] }
    return [{ memory: { ...memory, scope_id: scopeId }, fp: fingerprint(memory.content), digest: hash(memory.content) }]
  }).sort((a, b) => byId(a.memory, b.memory))
  const keys = JSON.stringify(incoming.map(({ memory, fp }) => [memory.scope_type, memory.scope_id, fp]))
  const ids = JSON.stringify(incoming.map(({ memory }) => memory.id))
  const rows = (db?.prepare(`WITH keys AS (
      SELECT DISTINCT json_extract(value,'$[0]') AS scope_type, json_extract(value,'$[1]') AS scope_id,
        json_extract(value,'$[2]') AS fingerprint FROM json_each(?)
    ), wanted AS (SELECT value FROM json_each(?)), relevant AS (
      SELECT m.id FROM keys JOIN memories m USING(scope_type,scope_id,fingerprint)
        WHERE (m.status='active' AND m.locality='portable' AND m.machine_id IS NULL) OR m.status='candidate'
      UNION SELECT id FROM memories WHERE id IN wanted
      UNION SELECT id FROM memories WHERE status='candidate' AND supersedes_id IN wanted
    ) SELECT id, scope_type, scope_id, tier, category, topic, memory_kind, title, summary, content, tags, status, locality,
      machine_id, version, content_hash, fingerprint, supersedes_id, superseded_by, created_at, updated_at
      FROM relevant JOIN memories USING(id) ORDER BY id`).all(keys, ids) ?? []) as TargetMemory[]
  const rejected = (db?.prepare(`SELECT DISTINCT r.scope_type, r.scope_id, r.fingerprint FROM json_each(?) k
      JOIN rejected_fingerprints r ON r.scope_type=json_extract(k.value,'$[0]') AND r.scope_id=json_extract(k.value,'$[1]')
        AND r.fingerprint=json_extract(k.value,'$[2]') ORDER BY 1,2,3`).all(keys) ?? []) as Pick<TargetMemory, 'scope_type' | 'scope_id' | 'fingerprint'>[]
  const rejectedKeys = new Set(rejected.map((row) => fpKey(row, row.fingerprint)))
  const targets = new Map(rows.map((row) => [row.id, row])), revisions = new Map<string, string>()
  const candidates = new Map<string, string>(), peers = new Map<string, Map<string, TargetMemory>>()
  function index(row: TargetMemory) {
    const key = fpKey(row, row.fingerprint), matches = peers.get(key) ?? new Map()
    matches.set(row.id, row)
    peers.set(key, matches)
  }
  for (const row of rows) {
    if (row.status === 'candidate') {
      if (row.supersedes_id) revisions.set(row.supersedes_id, row.id)
      candidates.set(fpKey(row, row.fingerprint), row.id)
    } else if (portable(row)) index(row)
  }
  const actions: ImportAction[] = [], counts = report.memories
  function conflict(memory: PortableMemory, code: string, targetId?: string, blocking = false) {
    report.conflicts.push({ entity: 'memory', sourceId: memory.id, code, targetId, blocking })
  }
  function reviewConflict(memory: PortableMemory, fp: string, update: boolean): boolean {
    if (update && revisions.has(memory.id)) { conflict(memory, 'pending_revision', revisions.get(memory.id)); return true }
    if (memory.tier !== 'core') return false
    const key = fpKey(memory, fp)
    if (candidates.has(key)) { conflict(memory, 'pending_candidate', candidates.get(key)); return true }
    if (rejectedKeys.has(key)) { conflict(memory, 'rejected_fingerprint'); return true }
    return false
  }
  function staged(memory: PortableMemory, fp: string, digest: string): TargetMemory {
    return { ...memory, tags: JSON.stringify(memory.tags), version: 1, machine_id: null, content_hash: digest,
      fingerprint: fp, supersedes_id: null, superseded_by: null }
  }
  for (const { memory, fp, digest } of incoming) {
    const row = targets.get(memory.id)
    if (!row) continue
    if (!portable(row) || scopeKey(memory) !== scopeKey(row) || memory.tier !== row.tier) {
      conflict(memory, 'memory_id_collision', row.id, true)
      counts.skipped++
    } else if (samePayload(memory, row)) counts.unchanged++
    else if (report.onConflict === 'skip') {
      conflict(memory, 'memory_payload_changed', row.id)
      counts.skipped++
    } else if (reviewConflict(memory, fp, true)) counts.skipped++
    else {
      actions.push({ kind: 'update', memory })
      peers.get(fpKey(row, row.fingerprint))?.delete(row.id)
      index(staged(memory, fp, digest))
      counts.updated++
    }
  }
  for (const { memory, fp, digest } of incoming) {
    if (targets.has(memory.id)) continue
    const similar = [...(peers.get(fpKey(memory, fp))?.values() ?? [])].filter((row) => memory.tier === row.tier)
    const exact = similar.filter((row) => row.content_hash === digest && row.content === memory.content)
    if (exact.some((row) => samePayload(memory, row))) { counts.deduplicated++; continue }
    if (exact.length) { conflict(memory, 'duplicate_content_metadata', exact[0].id); counts.skipped++; continue }
    if (reviewConflict(memory, fp, false)) { counts.skipped++; continue }
    if (similar.length) conflict(memory, 'similar_fingerprint', similar[0].id)
    actions.push({ kind: 'insert', memory })
    index(staged(memory, fp, digest))
    counts.created++
  }
  return { actions, relevant: rows.map((row) => [row.id, row.version, row.content_hash, row.status,
    row.locality, row.scope_type, row.scope_id, row.tier, row.fingerprint, row.supersedes_id, row.superseded_by]), rejected }
}

export function planWorkspaceImport(db: DB | undefined, snap: ConfigSnapshot, bundle: WorkspaceBundle, options: ImportOptions = {}): ImportPlan {
  verifyConfigHash(snap, options.expectedConfigHash)
  if (db) assertImportReady(db)
  const next = structuredClone(snap.config)
  const sourceId = bundle.workspace.id, targetId = next.workspace.id, matches = sourceId === targetId
  const allowed = matches || options.allowCrossWorkspace === true
  const report: ImportReport = {
    bundleVersion: bundle.bundle_version,
    topicWarnings: bundle.memories.flatMap(({ id, topic }) => {
      const warning = diagnoseTopic(topic)
      return warning ? [{ memoryId: id, ...warning }] : []
    }),
    dryRun: true, committed: false, configHash: snap.hash, planHash: '',
    onConflict: options.onConflict ?? 'skip', canApply: false, workspace: { sourceId, targetId, matches, allowed },
    templates: emptyCounts(), groups: emptyCounts(), projects: emptyCounts(), memories: emptyCounts(),
    referencesAdded: 0, membershipsAdded: 0, references: [], memberships: [], conflicts: [],
    projectLinksAdded: 0, projectLinksAllowed: options.allowProjectLinks === true, projectLinks: [],
    projection: { status: 'unchanged', conflicts: 0 },
  }
  if (!allowed) report.conflicts.push({ entity: 'workspace', sourceId, targetId, code: 'workspace_mismatch', blocking: true })
  const mappings = planEntities(db, bundle, next, report)
  const { actions, relevant, rejected } = planMemories(db, bundle, mappings, report)
  const linkedContents = planProjectLinks(db, bundle, snap.config, next, mappings, actions, report)
  if (report.projectLinksAdded) report.projectLinksImpactHash = hash(json([report.projectLinks, linkedContents]))
  report.canApply = !report.conflicts.some(({ blocking }) => blocking)
  const configChanged = JSON.stringify(next) !== JSON.stringify(snap.config)
  if (report.canApply && (configChanged || actions.length)) report.projection.status = 'pending'
  report.planHash = hash(json({ bundleDigest: hash(json(bundle)), onConflict: report.onConflict, allowed,
    configHash: snap.hash, mappings: [...mappings], actions, relevant, rejected, conflicts: report.conflicts,
    references: report.references, memberships: report.memberships,
    projectLinksAllowed: report.projectLinksAllowed, projectLinksImpactHash: report.projectLinksImpactHash,
  }))
  return { next, configChanged, actions, report }
}

function previewSnapshot(): ConfigSnapshot {
  if (existsSync(configPath)) return snapshot()
  const config = defaultConfig()
  return { hash: hash(stringify(config)), config }
}

export function planWorkspaceImportFromHome(raw: unknown, options: ImportOptions = {}): ImportReport {
  const bundle = validateBundle(raw)
  const snap = previewSnapshot()
  const db = existsSync(dbPath) ? new DatabaseSync(dbPath, { readOnly: true }) : undefined
  try {
    const plan = () => {
      checkPortableText(bundle, bindingPaths(db, snap))
      const { report } = planWorkspaceImport(db, snap, bundle, options)
      if (previewSnapshot().hash !== snap.hash) throw new ImportConflictError('Config changed during preview')
      return report
    }
    if (!db) return plan()
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000;')
    checkVersions(db)
    return transaction(db, plan, 'DEFERRED')
  } finally { db?.close() }
}
