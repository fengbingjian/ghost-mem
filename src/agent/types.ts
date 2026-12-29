import { z } from 'zod'
import { categoryIds, type Category } from '../taxonomy.js'

export const agentProviders = ['pi', 'claude', 'codex', 'opencode', 'gemini'] as const
export type AgentProvider = (typeof agentProviders)[number]
export type AgentProviderSelection = 'auto' | AgentProvider
export const agentProtocols = ['import', 'maintenance', 'advisory'] as const
export type AgentProtocol = (typeof agentProtocols)[number]

const categorySchema = z.enum(categoryIds as [Category, ...Category[]])
const topicSchema = z.string().trim().max(64).refine((topic) => (
  topic.length === 0 || !/[\p{Cc}\p{Cs}\p{Bidi_Control}/\\]|\.\./u.test(topic)
), 'invalid topic').nullable().transform((topic) => (topic === '' ? null : topic))
const tagsSchema = z.array(z.string().trim().min(1).max(64)).max(32).default([])
const fieldsShape = {
  category: categorySchema,
  topic: topicSchema.optional().default(null),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().max(2000).default(''),
  content: z.string().trim().min(1).max(50000),
  tags: tagsSchema,
  confidence: z.number().min(0).max(1).optional().default(0.8),
}
export const agentFieldsSchema = z.strictObject(fieldsShape)
export type AgentFields = z.output<typeof agentFieldsSchema>

export const agentTargetSchema = z.strictObject({
  scope_type: z.enum(['global', 'group', 'project', 'template']),
  scope_id: z.string().min(1).max(200),
  locality: z.enum(['portable', 'machine']),
}).refine((target) => target.locality === 'portable' || target.scope_type === 'project', 'invalid target locality')
  .refine((target) => target.scope_type !== 'global' || target.scope_id === 'global', 'invalid global target')
export type AgentTarget = z.infer<typeof agentTargetSchema>

const importProposalSchema = z.strictObject({
  ...fieldsShape,
  ...agentTargetSchema.shape,
}).refine((proposal) => proposal.locality === 'portable' || proposal.scope_type === 'project', 'invalid target locality')
  .refine((proposal) => proposal.scope_type !== 'global' || proposal.scope_id === 'global', 'invalid global target')

export const importOutputSchema = z.strictObject({
  schema: z.literal('ghostmem.import.v1'),
  proposals: z.array(importProposalSchema).max(120),
})
export type ImportProposal = z.output<typeof importOutputSchema>['proposals'][number]
export type ImportOutput = z.output<typeof importOutputSchema>

export const revisionFieldsSchema = z.strictObject({
  category: categorySchema.optional(),
  topic: topicSchema.optional(),
  title: fieldsShape.title.optional(),
  summary: fieldsShape.summary.removeDefault().optional(),
  content: fieldsShape.content.optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
}).refine((fields) => Object.keys(fields).length > 0, 'revision fields are required')
export const metadataFieldsSchema = z.strictObject({
  category: categorySchema.optional(),
  topic: topicSchema.optional(),
  tags: z.array(z.string().trim().min(1).max(64)).max(32).optional(),
}).refine((fields) => fields.category !== undefined || fields.topic !== undefined || fields.tags !== undefined, 'metadata fields are required')
export const memoryRef = z.string().regex(/^M(?:\d{3}|[1-9]\d{3,})$/).refine(ref => ref !== 'M000')
const targets = (min: number, max: number) => z.array(memoryRef).min(min).max(max)
  .refine(refs => new Set(refs).size === refs.length, 'Targets must be distinct')
const reason = z.string().trim().min(1).max(4000)
export const mergeFieldsSchema = revisionFieldsSchema.safeExtend({ content: fieldsShape.content })
export const maintenanceOperationSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('merge'), targets: targets(2, 8), keep: memoryRef, fields: mergeFieldsSchema, reason }),
  z.strictObject({ action: z.literal('update'), targets: targets(1, 1), fields: revisionFieldsSchema, reason }),
  z.strictObject({ action: z.literal('archive'), targets: targets(1, 1), reason }),
  z.strictObject({ action: z.literal('conflict'), targets: targets(2, 2), reason,
    evidence: z.array(z.strictObject({ ref: memoryRef, quote: z.string().trim().min(1).max(2000) })).max(8).optional() }),
]).superRefine((operation, context) => {
  if (operation.action === 'merge' && !operation.targets.includes(operation.keep))
    context.addIssue({ code: 'custom', message: 'Keeper must be a target', path: ['keep'] })
  if (operation.action === 'conflict' && operation.evidence?.some(item => !operation.targets.includes(item.ref)))
    context.addIssue({ code: 'custom', message: 'Evidence must reference a target', path: ['evidence'] })
})
export const maintenanceOutputSchema = z.strictObject({
  schema: z.literal('ghostmem.maintenance.v1'),
  summary: z.string().trim().min(1).max(2000),
  operations: z.array(maintenanceOperationSchema).max(100),
})
export type MaintenanceOperation = z.output<typeof maintenanceOperationSchema>
export type MaintenanceOutput = z.output<typeof maintenanceOutputSchema>

export const advisoryOutputSchema = z.strictObject({
  schema: z.literal('ghostmem.advisory.v1'),
  verdict: z.enum(['supported', 'contradicted', 'partial', 'obsolete', 'insufficient_evidence']),
  recommended_action: z.enum(['keep', 'merge', 'update', 'archive', 'ignore', 'uncertain']),
  confidence: z.enum(['low', 'medium', 'high']),
  summary: z.string().trim().min(1).max(2000),
  findings: z.array(z.strictObject({
    path: z.string().min(1).max(512),
    lines: z.strictObject({ start: z.int().positive(), end: z.int().positive() })
      .refine(lines => lines.start <= lines.end).optional(),
    snippet: z.string().min(1).max(600).optional(),
    note: z.string().trim().min(1).max(800),
  })).max(12),
  suggested_keep_ref: memoryRef.optional(),
  suggested_fields: revisionFieldsSchema.optional(),
  limitations: z.array(z.string().trim().min(1).max(800)).max(5).optional(),
})
export type AdvisoryOutput = z.output<typeof advisoryOutputSchema>
export type AgentSession = { dir: string; id?: string; resume?: boolean }

export type AgentProtocolOutput = {
  advisory: AdvisoryOutput
  import: ImportOutput
  maintenance: MaintenanceOutput
}
export type AgentExecutionMode = 'stdin' | 'explore-readonly' | 'advisory-readonly'
export type SnapshotFile = { relativePath: string; content: string }
export type ExplorationRepository = { path: string; projectionDirs: string[] }
export type AgentOutputContext = {
  repositoryPath?: string
  statePath?: string
  redactPaths?: readonly string[]
  targets?: readonly AgentTarget[]
  refs?: readonly string[]
}

export class AgentError extends Error {
  constructor(public code: string, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AgentError'
  }
}

export type AgentOutput<P extends AgentProtocol = AgentProtocol> = {
  provider: AgentProvider
  model: string
  protocol: P
  result: AgentProtocolOutput[P]
  exitCode: 0
  stderrTail: string
  repoInspected?: boolean
  nativeSessionId?: string
  effectiveModel?: string
}

export type AgentRunRequest<P extends AgentProtocol = AgentProtocol> = {
  protocol: P
  prompt: string
  provider?: AgentProviderSelection
  model?: string
  timeoutSeconds?: number
  timeoutMs?: number
  runId?: string
  signal?: AbortSignal
  beforeDispatch?: () => void
  beforeSessionSave?: (result: AdvisoryOutput) => void
  stageSession?: (commit: () => () => void) => void
  context?: AgentOutputContext
  exploreRepository?: ExplorationRepository
  repositoryPrompt?: string
  verifyExploreRepository?: () => boolean
  repoDir?: string
  session?: AgentSession
} & (P extends 'import'
  ? { protocol: 'import'; mode: 'stdin'; snapshotFiles?: never }
  : P extends 'maintenance'
    ? { protocol: 'maintenance'; mode: 'explore-readonly'; snapshotFiles: readonly SnapshotFile[] }
    : { protocol: 'advisory'; mode: 'advisory-readonly'; snapshotFiles?: never })

export type AgentCapabilities = {
  provider: AgentProvider
  executable: string
  version: string
}
