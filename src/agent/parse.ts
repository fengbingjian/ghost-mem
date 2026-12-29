import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { home } from '../util.js'
import { redact } from '../security/redact.js'
import {
  AgentError, advisoryOutputSchema, agentFieldsSchema, importOutputSchema, maintenanceOutputSchema,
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

// A bare slash may begin a business route. Match only explicit filesystem roots and file URIs.
const roots = 'Users|Volumes|home|private/(?:tmp|var)|tmp|var|etc|opt|root|Library|System|Applications|mnt|srv|proc|sys'
const segment = String.raw`[^\s"'<>，。；、）】]`
const spacedDirectory = String.raw`(?:(?:[ \t]+[\p{L}\d_.][\p{L}\d_.-]*){1,5}[\\/]` + segment + '+)?'
const absolutePath = String.raw`/(?:${roots})(?=/|$|[\s"'<>，。；、）】:])(?:/${segment}*)?`
const driveOrHome = String.raw`(?:[A-Za-z]:[\\/]|~/)${segment}+`
const prefix = String.raw`(?:(?<![\w./])|(?<=(?:^|[\s"'=(,:])-[A-Za-z]))`
const hostPath = new RegExp(String.raw`(?:file:///${segment}+|${prefix}(?:${absolutePath}|${driveOrHome}))${spacedDirectory}`, 'gu')

function replaceRoot(text: string, rawRoot: string, repository: boolean) {
  const root = rawRoot.replace(/\/+$/, '')
  if (!root || root === '/') return text
  const escape = (value: string) => value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
  const paths = [pathToFileURL(root).href, 'file://' + root, root].map(escape).join('|')
  const suffix = repository ? '/' : '(?:/' + segment + '*)?' + spacedDirectory
  const boundary = '(?=$|[\\s"\'<>，。；、）】)\\]};:,.!?])'
  const pattern = new RegExp(prefix + '(?:' + paths + ')(' + suffix + '|' + boundary + ')', 'gu')
  return text.replace(pattern, (_, tail) => repository ? (tail ? '' : '.') : '[REDACTED]')
}

export function maintenanceText(value: string, repositoryPath?: string, statePath = home, redactPaths: readonly string[] = []) {
  let text = redact(value)
  const normalizedRepo = repositoryPath?.replace(/\/+$/, '')
  if (normalizedRepo) text = replaceRoot(text, normalizedRepo, true)
  const rootsToRedact = [...new Set([...redactPaths, statePath, homedir()].map(p => p.replace(/\/+$/, '')).filter(p => p && p !== '/' && p !== normalizedRepo))]
    .sort((a, b) => b.length - a.length)
  for (const root of rootsToRedact) text = replaceRoot(text, root, false)
  return text.replace(hostPath, '[REDACTED]')
}

function redactStrings(value: unknown, clean = redact): unknown {
  if (typeof value === 'string') return clean(value)
  if (Array.isArray(value)) return value.map(item => redactStrings(item, clean))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactStrings(item, clean)]))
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
export function parseAgentOutput(protocol: 'advisory', raw: string, context?: AgentOutputContext): AgentProtocolOutput['advisory']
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
  if (protocol === 'advisory') {
    const parsed = advisoryOutputSchema.safeParse(value)
    if (!parsed.success) throw new AgentError('invalid_output', 'Invalid advisory report')
    const normalized = advisoryOutputSchema.safeParse(redactStrings(parsed.data))
    if (!normalized.success || normalized.data.findings.some((finding, index) => finding.path !== parsed.data.findings[index].path))
      throw new AgentError('invalid_output', 'Invalid redacted advisory report')
    return normalized.data
  }
  const parsed = maintenanceOutputSchema.safeParse(value)
  if (!parsed.success) throw new AgentError('invalid_output', 'Invalid maintenance proposal: ' + issues(parsed.error))
  const refs = new Set(context.refs)
  if (parsed.data.operations.some(operation => operation.targets.some(ref => !refs.has(ref))))
    throw new AgentError('invalid_target', 'Maintenance operation references a memory outside the snapshot')
  const normalized = maintenanceOutputSchema.safeParse(redactStrings(parsed.data, text => maintenanceText(text, context.repositoryPath, context.statePath, context.redactPaths)))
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
  if (provider === 'opencode' && value.type === 'text' && record(value.part) && value.part.type === 'text' && typeof value.part.text === 'string')
    return value.part.text
  if (provider === 'opencode' && value.type === 'error' && value.error) reportedError(provider, value)
  if (provider === 'pi') {
    if (value.type === 'message_end' && record(value.message) && value.message.role === 'assistant') {
      if (value.message.stopReason === 'toolUse' || (Array.isArray(value.message.content) &&
        value.message.content.some(part => record(part) && ['toolCall', 'tool_use'].includes(String(part.type))))) return ''
      return textBlocks(value.message.content)
    }
    if (value.role === 'assistant' && value.stopReason !== 'toolUse') return textBlocks(value.content)
  }
  return undefined
}

// Provider JSON wrappers are transport metadata; the assistant's final text still undergoes strict contract parsing.
export function extractFinalText(provider: AgentProvider, stdout: string, metadata?: { nativeSessionId?: string; effectiveModel?: string }): string {
  function capture(value: unknown) {
    if (!metadata || !record(value)) return
    const message = provider === 'pi' && value.type === 'message_end' && record(value.message) ? value.message : undefined
    const model = message?.role === 'assistant' && typeof message.provider === 'string' && typeof message.model === 'string'
      ? message.provider + '/' + message.model
      : provider === 'claude' && value.type === 'result' && record(value.modelUsage) && Object.keys(value.modelUsage).length === 1
        ? Object.keys(value.modelUsage)[0] : undefined
    if (model) metadata.effectiveModel = model
    const id = provider === 'claude' && value.type === 'result' ? value.session_id
      : provider === 'opencode' && ['step_start', 'step_finish', 'text', 'tool_use'].includes(String(value.type)) ? value.sessionID
        : provider === 'pi' && value.type === 'session' ? value.id : undefined
    if (id === undefined) return
    if (typeof id !== 'string' || (metadata.nativeSessionId && metadata.nativeSessionId !== id))
      throw new AgentError('invalid_session', 'Inconsistent session identity')
    metadata.nativeSessionId = id
  }
  const trimmed = stdout.trim()
  if (trimmed.startsWith('```')) return stdout
  let document: unknown
  try { document = JSON.parse(trimmed) }
  catch {
    const lines = trimmed.split(/\r?\n/).filter((line) => line.trim())
    if (!lines.length || !lines.every((line) => line.trim().startsWith('{'))) return stdout
    let final = ''
    for (const line of lines) {
      let item: unknown
      try { item = JSON.parse(line) }
      catch { return stdout }
      if (!record(item)) continue
      capture(item)
      if (item.type === 'turn.failed' || item.type === 'error') reportedError(provider, item)
      if (provider === 'opencode' && ['step_start', 'tool_use', 'tool_result'].includes(String(item.type))) final = ''
      if (provider === 'pi' && (item.type === 'tool_execution_start' || item.type === 'tool_execution_end' ||
        (record(item.message) && item.message.role === 'toolResult'))) final = ''
      if (provider === 'codex' && record(item.item) && item.item.type !== 'agent_message' && item.item.type !== 'reasoning') final = ''
      const extracted = unwrapProviderValue(provider, item)
      if (extracted === undefined) continue
      final = extracted
    }
    return final
  }
  if (record(document) && typeof document.schema === 'string' && document.schema.startsWith('ghostmem.'))
    return stdout
  capture(document)
  const extracted = unwrapProviderValue(provider, document)
  return extracted ?? stdout
}
