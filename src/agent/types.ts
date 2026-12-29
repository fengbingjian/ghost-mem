import { z } from 'zod'
import { categoryIds, type Category } from '../taxonomy.js'

export const agentProviders = ['pi', 'claude', 'codex', 'opencode', 'gemini'] as const
export type AgentProvider = (typeof agentProviders)[number]
export type AgentProviderSelection = 'auto' | AgentProvider
export const agentProtocols = ['import', 'maintenance'] as const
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

const revisionFieldsSchema = z.strictObject({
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
const proposalBase = {
  dedupe_key: z.string().min(1).max(256),
  target_ids: z.array(z.uuidv7()).min(1).max(8),
  expected_versions: z.array(z.int().positive()).min(1).max(8),
  rationale: z.string().trim().min(1).max(4000),
}
const duplicateFieldsSchema = z.strictObject({
  content: fieldsShape.content,
  title: fieldsShape.title.optional(),
  summary: fieldsShape.summary.optional(),
  category: categorySchema.optional(),
  topic: topicSchema.optional(),
  tags: tagsSchema.optional(),
  confidence: z.number().min(0).max(1).optional(),
})
const duplicateProposal = z.strictObject({
  kind: z.literal('duplicate'), action: z.literal('merge'), ...proposalBase,
  payload: z.strictObject({ keep_id: z.uuidv7(), fields: duplicateFieldsSchema }),
})
const taxonomyProposal = z.strictObject({
  kind: z.literal('taxonomy'), action: z.literal('reclassify'), ...proposalBase,
  payload: metadataFieldsSchema,
})
const conflictProposal = z.strictObject({
  kind: z.literal('conflict'), action: z.literal('manual_review'), ...proposalBase,
  payload: z.strictObject({
    conflicts: z.array(z.string().trim().min(1).max(1000)).min(1).max(20),
    evidence: z.array(z.strictObject({ id: z.uuidv7(), quote: z.string().trim().min(1).max(2000) })).max(20).optional(),
  }),
})
const staleArchiveProposal = z.strictObject({
  kind: z.literal('stale'), action: z.literal('archive'), ...proposalBase,
  payload: z.strictObject({}).optional().default({}),
})
const staleReviseProposal = z.strictObject({
  kind: z.literal('stale'), action: z.literal('revise'), ...proposalBase,
  payload: z.strictObject({ fields: revisionFieldsSchema }),
})
export const maintenanceProposalSchema = z.discriminatedUnion('action', [
  duplicateProposal, taxonomyProposal, conflictProposal, staleArchiveProposal, staleReviseProposal,
]).superRefine((proposal, context) => {
  if (proposal.target_ids.length !== proposal.expected_versions.length)
    context.addIssue({ code: 'custom', message: 'target_ids and expected_versions must have equal length', path: ['expected_versions'] })
  if (new Set(proposal.target_ids).size !== proposal.target_ids.length)
    context.addIssue({ code: 'custom', message: 'target_ids must be unique', path: ['target_ids'] })
  if ((proposal.kind === 'duplicate' && proposal.target_ids.length !== 2)
    || (proposal.kind === 'conflict' && proposal.target_ids.length !== 2)
    || (proposal.kind === 'taxonomy' && proposal.target_ids.length !== 1)
    || (proposal.kind === 'stale' && proposal.target_ids.length !== 1))
    context.addIssue({ code: 'custom', message: 'wrong target count for proposal kind', path: ['target_ids'] })
  if (proposal.kind === 'conflict' && proposal.payload.evidence?.some(item => !proposal.target_ids.includes(item.id)))
    context.addIssue({ code: 'custom', message: 'Evidence must reference a conflict target', path: ['payload', 'evidence'] })
  if (proposal.kind === 'duplicate' && !proposal.target_ids.includes(proposal.payload.keep_id))
    context.addIssue({ code: 'custom', message: 'keep_id must be one of target_ids', path: ['payload', 'keep_id'] })
})
export const maintenanceOutputSchema = z.strictObject({
  schema: z.literal('ghostmem.maintenance.v1'),
  proposals: z.array(maintenanceProposalSchema).max(100),
}).superRefine((output, context) => {
  const keys = new Set<string>()
  output.proposals.forEach((proposal, index) => {
    if (keys.has(proposal.dedupe_key))
      context.addIssue({ code: 'custom', message: 'duplicate dedupe_key', path: ['proposals', index, 'dedupe_key'] })
    keys.add(proposal.dedupe_key)
  })
})
export type MaintenanceProposal = z.output<typeof maintenanceProposalSchema>
export type MaintenanceOutput = z.output<typeof maintenanceOutputSchema>

export type AgentProtocolOutput = {
  import: ImportOutput
  maintenance: MaintenanceOutput
}
export type AllowedMemoryTarget = { id: string; version: number }
export type AgentOutputContext = {
  targets?: readonly AgentTarget[]
  memories?: readonly AllowedMemoryTarget[]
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
  context?: AgentOutputContext
}

export type AgentCapabilities = {
  provider: AgentProvider
  executable: string
  version: string
}
