import { redact } from '../security/redact.js'
import {
  AgentError, agentFieldsSchema, importOutputSchema, maintenanceOutputSchema,
  type AgentOutputContext, type AgentProtocol, type AgentProtocolOutput, type AgentProvider, type AgentTarget,
} from './types.js'

export function extractAgentJson(raw: string): unknown {
  const text = raw.trim()
  let json = text
  if (text.startsWith('```')) {
    const fence = /^```(?:json)?\r?\n([\s\S]*?)\r?\n```$/.exec(text)
    if (!fence || fence[1].split(/\r?\n/).some((line) => line.startsWith('```')))
      throw new AgentError('invalid_output', 'Agent output must contain exactly one complete JSON code fence')
    json = fence[1]
  }
  try {
    return JSON.parse(json) as unknown
  } catch (error) {
    throw new AgentError('invalid_output', 'Agent output must be one complete JSON document without surrounding text', { cause: error })
  }
}

function redactStrings(value: unknown): unknown {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) return value.map(redactStrings)
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item)]))
  return value
}

function issues(error: { issues: { path: PropertyKey[]; message: string }[] }) {
  return error.issues.map((issue) => {
    const path = issue.path.map(String).join('.')
    return path ? path + ': ' + issue.message : issue.message
  }).join('; ')
}

function targetKey(target: Pick<AgentTarget, 'scope_type' | 'scope_id' | 'locality'>) {
  return target.scope_type + '\0' + target.scope_id + '\0' + target.locality
}

export function parseAgentOutput(protocol: 'import', raw: string, context?: AgentOutputContext): AgentProtocolOutput['import']
export function parseAgentOutput(protocol: 'maintenance', raw: string, context?: AgentOutputContext): AgentProtocolOutput['maintenance']
export function parseAgentOutput(
  protocol: AgentProtocol, raw: string, context: AgentOutputContext = {},
): AgentProtocolOutput[AgentProtocol] {
  const value = extractAgentJson(raw)
  if (protocol === 'import') {
    const parsed = importOutputSchema.safeParse(value)
    if (!parsed.success) throw new AgentError('invalid_output', 'Invalid import proposal: ' + issues(parsed.error))
    const allowed = new Set((context.targets ?? []).map(targetKey))
    if (parsed.data.proposals.some((proposal) => !allowed.has(targetKey(proposal))))
      throw new AgentError('invalid_target', 'Import proposal references a target outside the allowed whitelist')
    const normalized = importOutputSchema.safeParse(redactStrings(parsed.data))
    if (!normalized.success) throw new AgentError('invalid_output', 'Invalid redacted import proposal: ' + issues(normalized.error))
    return normalized.data
  }
  const parsed = maintenanceOutputSchema.safeParse(value)
  if (!parsed.success) throw new AgentError('invalid_output', 'Invalid maintenance proposal: ' + issues(parsed.error))
  const memories = new Map((context.memories ?? []).map((memory) => [memory.id, memory.version]))
  for (const proposal of parsed.data.proposals) {
    if (proposal.target_ids.some((id, index) => memories.get(id) !== proposal.expected_versions[index])) {
      throw new AgentError('invalid_target', 'Maintenance proposal references an unknown memory ID or mismatched version')
    }
  }
  const normalized = maintenanceOutputSchema.safeParse(redactStrings(parsed.data))
  if (!normalized.success) throw new AgentError('invalid_output', 'Invalid redacted maintenance proposal: ' + issues(normalized.error))
  return normalized.data
}

export { agentFieldsSchema }

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function textBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part): part is { type: string; text: string } => record(part)
    && part.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('')
}
function reportedError(provider: AgentProvider, value: Record<string, unknown>): never {
  const message = redact(JSON.stringify(value)).slice(0, 1000)
  throw new AgentError('agent_error', provider + ' reported an error: ' + message)
}
function unwrapProviderValue(provider: AgentProvider, value: unknown): string | undefined {
  if (!record(value)) return undefined
  if (provider === 'claude' && value.type === 'result' && typeof value.result === 'string') {
    if (value.is_error === true) reportedError(provider, value)
    return value.result
  }
  if (provider === 'gemini') {
    if (value.error) reportedError(provider, value)
    if (typeof value.response === 'string') return value.response
  }
  if (provider === 'codex' && value.type === 'item.completed' && record(value.item)
    && value.item.type === 'agent_message' && typeof value.item.text === 'string') return value.item.text
  if (provider === 'codex' && record(value.msg) && value.msg.type === 'agent_message'
    && typeof value.msg.message === 'string') return value.msg.message
  if (provider === 'opencode' && value.type === 'text' && record(value.part) && typeof value.part.text === 'string')
    return value.part.text
  if (provider === 'opencode' && value.type === 'error' && value.error) reportedError(provider, value)
  if (provider === 'pi') {
    if (value.type === 'message_end' && record(value.message) && value.message.role === 'assistant')
      return textBlocks(value.message.content)
    if (value.role === 'assistant') return textBlocks(value.content)
  }
  return undefined
}

// Provider JSON wrappers are transport metadata; the assistant's final text still undergoes strict contract parsing.
export function extractFinalText(provider: AgentProvider, stdout: string): string {
  const trimmed = stdout.trim()
  if (trimmed.startsWith('```')) return stdout
  let document: unknown
  try { document = JSON.parse(trimmed) }
  catch {
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim())
    if (!lines.length || !lines.every((line) => line.trim().startsWith('{'))) return stdout
    let events: unknown[]
    try { events = lines.map((line) => JSON.parse(line) as unknown) }
    catch { return stdout }
    const chunks: string[] = []
    for (const item of events) {
      if (record(item) && (item.type === 'turn.failed' || item.type === 'error')) reportedError(provider, item)
      const extracted = unwrapProviderValue(provider, item)
      if (extracted !== undefined) chunks.push(extracted)
    }
    if (!chunks.length) return stdout
    if (provider === 'pi' || provider === 'codex') return chunks.at(-1)!
    return chunks.join('')
  }
  if (record(document) && typeof document.schema === 'string' && document.schema.startsWith('ghostmem.'))
    return stdout
  const extracted = unwrapProviderValue(provider, document)
  return extracted ?? stdout
}
