import type { Config } from '../config.js'
import type { TopicWarning } from '../taxonomy.js'
import type { PortableMemory, WorkspaceBundle } from './schema.js'

export interface ImportOptions {
  onConflict?: 'skip' | 'update'
  allowCrossWorkspace?: boolean
  allowProjectLinks?: boolean
  expectedConfigHash?: string
  expectedPlanHash?: string
}
export type Entity = 'template' | 'group' | 'project' | 'memory' | 'workspace'
export type ImportConflict = { entity: Entity; sourceId: string; targetId?: string; code: string; blocking: boolean }
export const emptyCounts = () => ({ created: 0, updated: 0, unchanged: 0, deduplicated: 0, skipped: 0 })
export type Relationship = { entity: 'global' | 'group' | 'project'; targetId: string; addedId: string }
export type ProjectLinkImpact = {
  sourceId: string; sourceName: string; sourceExists: boolean
  targetId: string; targetName: string; targetExists: boolean
  coreCount: number; portableCount: number; machineCount: number; existingCoreCount: number
}
export interface ImportReport {
  bundleVersion: WorkspaceBundle['bundle_version']
  topicWarnings: ({ memoryId: string } & TopicWarning)[]
  dryRun: boolean
  committed: boolean
  configHash: string
  planHash: string
  onConflict: 'skip' | 'update'
  canApply: boolean
  workspace: { sourceId: string; targetId: string; matches: boolean; allowed: boolean }
  templates: ReturnType<typeof emptyCounts>
  groups: ReturnType<typeof emptyCounts>
  projects: ReturnType<typeof emptyCounts>
  memories: ReturnType<typeof emptyCounts>
  referencesAdded: number
  membershipsAdded: number
  projectLinksAdded: number
  projectLinksAllowed: boolean
  projectLinksImpactHash?: string
  projectLinks: ProjectLinkImpact[]
  references: Relationship[]
  memberships: Relationship[]
  conflicts: ImportConflict[]
  projection: { status: 'unchanged' | 'pending' | 'synced' | 'conflict'; conflicts: number }
}
export type ImportAction = { kind: 'insert' | 'update'; memory: PortableMemory }
export type ImportPlan = { next: Config; configChanged: boolean; actions: ImportAction[]; report: ImportReport }

export class ImportConflictError extends Error {
  readonly code = 'CONFLICT'
  constructor(message: string, readonly report?: ImportReport) { super(message) }
}
