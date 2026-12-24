import { snapshot, type ConfigSnapshot } from '../config.js'
import { type DB } from '../lock.js'
import { now } from '../util.js'
import { assertImportReady } from './recovery.js'
import { BundleValidationError, CLI_BUNDLE_LIMIT, MAX_MEMORIES, validateBundle, type PortableMemory } from './schema.js'

type ExportRow = Omit<PortableMemory, 'tags' | 'locality' | 'status'> & { tags: string }

export function bindingPaths(db: DB | undefined, snap: ConfigSnapshot): string[] {
  const configured = snap.config.projects.flatMap(({ bindings }) => bindings.map(({ path }) => path))
  const historical = db?.prepare('SELECT DISTINCT canonical_root_path FROM binding_history').all() ?? []
  return [...configured, ...historical.map((row) => String(row.canonical_root_path))]
}

export function exportWorkspace(db: DB, snap: ConfigSnapshot) {
  assertImportReady(db)
  const { workspace, scopes, projects, groups, templates } = snap.config
  const scopeIds = (items: { id: string }[]) => JSON.stringify(items.map(({ id }) => id))
  const rows = db.prepare(`SELECT id, scope_type, scope_id, tier, category, topic, memory_kind,
    title, summary, content, tags, created_at, updated_at FROM memories
    WHERE status='active' AND locality='portable' AND machine_id IS NULL AND memory_kind IN ('note','rule')
    AND category <> 'session_summary' AND (
      (scope_type='global' AND scope_id='global') OR
      (scope_type='project' AND scope_id IN (SELECT value FROM json_each(?))) OR
      (scope_type='group' AND scope_id IN (SELECT value FROM json_each(?))) OR
      (scope_type='template' AND scope_id IN (SELECT value FROM json_each(?)))
    ) ORDER BY id LIMIT ?`).all(scopeIds(projects), scopeIds(groups), scopeIds(templates), MAX_MEMORIES + 1) as ExportRow[]
  if (rows.length > MAX_MEMORIES) throw new BundleValidationError('Workspace export exceeds the memory count limit')
  const bundle = validateBundle({
    bundle_version: 1, export_mode: 'portable', exported_at: now(),
    workspace: { id: workspace.id, name: workspace.name },
    global: { templates: scopes.templates },
    templates: templates.map(({ id, name, slug, description }) => ({ id, name, slug, description })),
    groups: groups.map(({ id, name, slug, description, templates }) => ({ id, name, slug, description, templates })),
    projects: projects.map(({ id, name, description, repo_identity, groups, templates, linked_projects }) => ({
      id, name, description, repo_identity, groups, templates,
      linked_projects: [...linked_projects].sort(),
    })),
    memories: rows.map((row) => {
      let tags: unknown
      try { tags = JSON.parse(row.tags) } catch { throw new BundleValidationError(`Invalid memory ${row.id} field tags`) }
      return {
        id: row.id, scope_type: row.scope_type, scope_id: row.scope_id, tier: row.tier,
        locality: 'portable', status: 'active',
        category: row.category,
        topic: row.topic, memory_kind: row.memory_kind, title: row.title, summary: row.summary,
        content: row.content, tags, created_at: row.created_at, updated_at: row.updated_at,
      }
    }),
  }, bindingPaths(db, snap))
  assertImportReady(db)
  if (snapshot().hash !== snap.hash) throw Object.assign(Error('config conflict during export'), { code: 'CONFLICT' })
  return bundle
}

export function serializeWorkspace(db: DB, snap: ConfigSnapshot) {
  const text = JSON.stringify(exportWorkspace(db, snap), null, 2)
  if (Buffer.byteLength(text) > CLI_BUNDLE_LIMIT) throw new BundleValidationError('Workspace export exceeds 16 MiB')
  return text
}
