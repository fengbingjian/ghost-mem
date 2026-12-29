import { effectiveTemplateIds, snapshot, type ConfigSnapshot } from '../../config.js'
import type { DB } from '../../db.js'
import { authorizedDirectory } from '../repository.js'
import { loadValidProposal, type Proposal } from '../review.js'

export class AdvisoryError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function bindings(snap: ConfigSnapshot, roots?: string[], item?: Proposal) {
  const target = item?.targets[0]
  const projects = snap.config.projects.filter(project => {
    switch (target?.scope_type) {
      case 'project': return project.id === target.scope_id
      case 'group': return project.groups.includes(target.scope_id)
      case 'template': return effectiveTemplateIds(snap, project).has(target.scope_id)
      default: return true
    }
  })
  return projects.flatMap(project => project.bindings.flatMap(binding => {
    const path = authorizedDirectory(binding.path, roots)
    if (!path) return []
    return [{ bindingId: binding.id, projectId: project.id, projectName: project.name, path, projectionDir: binding.projection_dir, available: true }]
  }))
}

export function context(db: DB, roots: string[], proposalId: string) {
  const snap = snapshot()
  const item = loadValidProposal(db, proposalId, snap.config)
  if (!item) throw new AdvisoryError(404, 'Proposal unavailable')
  const candidates = bindings(snap, roots, item)
  return { snap, item, candidates }
}

export function authorize(ctx: ReturnType<typeof context>, bindingId: string) {
  const binding = ctx.candidates.find(candidate => candidate.bindingId === bindingId)
  if (!binding) throw new AdvisoryError(403, 'Binding unavailable or outside allowed roots')
  return binding
}
