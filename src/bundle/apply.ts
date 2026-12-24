import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { configPath, prepareConfigEdit, snapshot } from '../config.js'
import { bootstrap, identities, openDB } from '../db.js'
import { coordinated, transaction, type DB } from '../lock.js'
import { changedCore, fingerprint, searchText } from '../memory.js'
import { sync } from '../projection.js'
import { hash, now, uuid } from '../util.js'
import { bindingPaths } from './export.js'
import { planWorkspaceImport, verifyConfigHash } from './plan.js'
import { pendingImportKey, publishPendingImport, recoverPendingImport, type PendingImport } from './recovery.js'
import { BundleValidationError, checkPortableText, CLI_BUNDLE_LIMIT, validateBundle } from './schema.js'
import { ImportConflictError, type ImportAction, type ImportOptions, type ImportReport } from './types.js'

export function readWorkspaceBundleFile(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > CLI_BUNDLE_LIMIT) throw new BundleValidationError('Workspace import requires a JSON file up to 16 MiB')
    const buffer = Buffer.allocUnsafe(CLI_BUNDLE_LIMIT + 1)
    let size = 0
    while (size < buffer.length) {
      const count = readSync(fd, buffer, size, buffer.length - size, null)
      if (!count) break
      size += count
    }
    if (size > CLI_BUNDLE_LIMIT) throw new BundleValidationError('Workspace import file exceeds 16 MiB')
    try { return JSON.parse(buffer.toString('utf8', 0, size)) } catch { throw new BundleValidationError('Invalid workspace bundle JSON') }
  } finally { closeSync(fd) }
}

function writeMemories(db: DB, actions: ImportAction[], timestamp: string) {
  const insert = db.prepare(`INSERT INTO memories(id,scope_type,scope_id,tier,category,topic,memory_kind,
    title,summary,content,tags,content_hash,fingerprint,search_text,created_at,updated_at,approved_by,approved_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'human',?)`)
  const update = db.prepare(`UPDATE memories SET category=?,topic=?,memory_kind=?,title=?,summary=?,content=?,tags=?,
    content_hash=?,fingerprint=?,search_text=?,updated_at=max(created_at,?),version=version+1 WHERE id=?`)
  for (const { kind, memory } of actions) {
    const tags = JSON.stringify(memory.tags)
    const fields = [memory.category, memory.topic, memory.memory_kind, memory.title, memory.summary, memory.content, tags,
      hash(memory.content), fingerprint(memory.content), searchText({ ...memory, tags }, memory.tier)] as const
    if (kind === 'insert')
      insert.run(memory.id, memory.scope_type, memory.scope_id, memory.tier, ...fields, memory.created_at, memory.updated_at, timestamp)
    else update.run(...fields, timestamp, memory.id)
  }
  if (actions.some(({ memory }) => memory.tier === 'core')) changedCore(db)
}

export function applyWorkspaceImport(raw: unknown, options: ImportOptions = {}, connection?: DB): ImportReport {
  const bundle = validateBundle(raw)
  if (!connection) bootstrap()
  const db = connection ?? openDB()
  try {
    const synchronous = Number(db.prepare('PRAGMA synchronous').get()?.synchronous ?? 1)
    db.exec('PRAGMA synchronous=FULL')
    let report: ImportReport
    try { report = commitImport(db, bundle, options) } finally { db.exec(`PRAGMA synchronous=${synchronous}`) }
    if (report.committed) {
      try {
        sync(db)
        const projections = db.prepare("SELECT count(*) AS n FROM projection_state WHERE status='conflict'").get()
        const conflicts = Number(projections?.n ?? 0)
        report.projection = { status: conflicts ? 'conflict' : 'synced', conflicts }
      } catch { report.projection = { status: 'pending', conflicts: 0 } }
    }
    return report
  } finally { if (!connection) db.close() }
}

function commitImport(db: DB, bundle: ReturnType<typeof validateBundle>, options: ImportOptions) {
  return coordinated(() => {
    recoverPendingImport(db)
    const snap = snapshot()
    verifyConfigHash(snap, options.expectedConfigHash)
    checkPortableText(bundle, bindingPaths(db, snap))
    const preparedPlan = planWorkspaceImport(db, snap, bundle, options)
    const prepared = prepareConfigEdit((config) => Object.assign(config, preparedPlan.next), snap.hash)
    const yaml = preparedPlan.configChanged ? prepared.data : readFileSync(configPath, 'utf8')
    if (!preparedPlan.configChanged && hash(yaml) !== snap.hash) throw new ImportConflictError('Config changed during import')
    const pending = transaction(db, () => {
      const latest = snapshot()
      verifyConfigHash(latest, snap.hash)
      checkPortableText(bundle, bindingPaths(db, latest))
      const plan = planWorkspaceImport(db, latest, bundle, options)
      plan.report.dryRun = false
      if (options.expectedPlanHash !== undefined && options.expectedPlanHash !== plan.report.planHash)
        throw new ImportConflictError('Stale expectedPlanHash', plan.report)
      if (!plan.report.canApply) throw new ImportConflictError('Workspace import has blocking conflicts', plan.report)
      if (plan.report.projectLinksAdded && plan.report.planHash !== preparedPlan.report.planHash)
        throw new ImportConflictError('Project link impact changed during import', plan.report)
      if (!plan.configChanged && !plan.actions.length) return { report: plan.report }
      if (JSON.stringify(plan.next) !== JSON.stringify(preparedPlan.next))
        throw new ImportConflictError('Workspace identities changed during import', plan.report)
      const nextConfigHash = hash(yaml), createdAt = now()
      identities(db, { ...latest, config: prepared.next, hash: nextConfigHash })
      writeMemories(db, plan.actions, createdAt)
      verifyConfigHash(snapshot(), snap.hash)
      const publication: PendingImport = { operationId: uuid(), previousConfigHash: snap.hash, nextConfigHash,
        nextConfigYaml: yaml, createdAt }
      db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(pendingImportKey, JSON.stringify(publication))
      return { report: plan.report, publication }
    })
    if (pending.publication) {
      publishPendingImport(db, pending.publication, true)
      pending.report.configHash = pending.publication.nextConfigHash
      pending.report.committed = true
    }
    return pending.report
  })
}
