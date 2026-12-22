import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'
import { redact } from '../security/redact.js'
import { hash } from '../util.js'

export type Format = 'jsonl' | 'snapshot_json' | 'markdown'
type Role = 'user' | 'assistant' | 'system' | 'tool_summary'
type Provenance =
  | 'unknown'
  | 'user_explicit'
  | 'assistant_text'
  | 'tool_summary'
  | 'ghostmem_injected'
  | 'memory_file_read'
  | 'mcp_memory_result'

export interface Turn {
  eventId: string | null
  role: Role
  provenance: Provenance
  content: string
  toolSummary: string
  ts: string
  explicitTs?: boolean
}

export interface Cursor {
  file_identity: string
  byte_offset: number
  anchor_hash: string
  chunk_hashes_json: string
  last_size: number
}

export interface Transcript {
  turns: Turn[]
  cursor: Cursor
  rewritten: boolean
  partial: boolean
}

function inside(root: string, path: string): string | undefined {
  const subpath = relative(realpathSync(root), path)
  if (
    subpath &&
    subpath !== '..' &&
    !subpath.startsWith(`..${sep}`) &&
    !isAbsolute(subpath)
  ) {
    return subpath
  }
}

export function transcriptPath(
  input: string,
  source: string,
  manual: boolean,
): string {
  const path = realpathSync(resolve(input))
  if (manual) return path

  const userHome = homedir()
  const claudeHome =
    process.env.CLAUDE_CONFIG_DIR || resolve(userHome, '.claude')
  const codexHome = process.env.CODEX_HOME || resolve(userHome, '.codex')
  switch (source) {
    case 'claude-code':
      if (
        extname(path) === '.jsonl' &&
        inside(resolve(claudeHome, 'projects'), path)
      )
        return path
      break
    case 'codex-cli':
      if (
        extname(path) === '.jsonl' &&
        inside(resolve(codexHome, 'sessions'), path)
      )
        return path
      break
    case 'gemini-cli': {
      const subpath = inside(resolve(userHome, '.gemini', 'tmp'), path)?.split(
        sep,
      )
      if (
        extname(path) === '.json' &&
        subpath &&
        subpath.length >= 3 &&
        subpath.at(-2) === 'chats'
      )
        return path
      break
    }
  }
  throw Error('transcript path outside source allowlist')
}

export function transcriptFormat(path: string): Format {
  if (extname(path) === '.json') return 'snapshot_json'
  if (extname(path) === '.md' || extname(path) === '.markdown')
    return 'markdown'
  return 'jsonl'
}

const injected =
  /<ghostmem_context\b[^>]*>[\s\S]*?(?:<\/ghostmem_context\s*>|$)/gi
const escaped = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g

function clean(text: string): string {
  return redact(
    text
      .replace(injected, '')
      .replace(escaped, '')
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .replace(/[A-Za-z\d+/]{96,}={0,2}/g, '[blob removed]'),
  ).trim()
}

function toolText(text: string): string {
  const safe = clean(text)
  return safe.length > 300 ? `${safe.slice(0, 297)}...` : safe
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {}
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function contentText(value: unknown): string {
  if (!Array.isArray(value)) return text(value)
  return value
    .map((item) => text(item) || text(fields(item).text))
    .filter(Boolean)
    .join('\n')
}

function toolProvenance(value: string): Provenance {
  if (/\bmcp__ghostmem__|\bmemory_(?:read|search|context)\b/i.test(value))
    return 'mcp_memory_result'
  if (/(?:^|[/\\\s"'])\.memory[/\\]/i.test(value)) return 'memory_file_read'
  return 'tool_summary'
}

function messageTurn(
  value: unknown,
  source: string,
  fallbackTs: string,
): Turn | undefined {
  const record = fields(value)
  const payload = fields(record.payload)
  const message = fields(record.message)
  let dialect = source
  if (source === 'manual' && typeof message.role === 'string')
    dialect = 'claude-code'
  if (source === 'manual' && record.type === 'response_item')
    dialect = 'codex-cli'
  let entry = record
  let explicit = false
  if (dialect === 'claude-code') {
    if (
      record.type !== 'user' &&
      record.type !== 'assistant' &&
      record.type !== 'system'
    )
      return
    entry = { ...message, role: message.role ?? record.type }
    explicit =
      record.type === 'user' &&
      entry.role === 'user' &&
      !record.isMeta &&
      !record.isSidechain
  } else if (dialect === 'codex-cli') {
    if (record.type !== 'response_item') return
    entry = payload
    explicit = entry.type === 'message' && entry.role === 'user'
  } else if (dialect === 'gemini-cli') {
    entry = {
      ...record,
      role:
        record.type === 'gemini' ? 'assistant' : (record.type ?? record.role),
    }
    explicit = entry.role === 'user'
  }

  const kind = text(entry.type)
  const rawRole = text(entry.role)
  const tool =
    ['tool', 'tool_summary'].includes(rawRole) ||
    [
      'function_call',
      'function_call_output',
      'custom_tool_call',
      'custom_tool_call_output',
    ].includes(kind)
  if (
    !tool &&
    rawRole !== 'user' &&
    rawRole !== 'assistant' &&
    rawRole !== 'system'
  )
    return

  const body = entry.content ?? entry.text ?? entry.output
  const blocks = Array.isArray(body) ? body : [body]
  const matter: string[] = []
  const tools: string[] = []
  let toolResult = tool
  let userTextOnly = blocks.length > 0
  for (const block of blocks) {
    const part = fields(block)
    const type = text(part.type)
    if (type === 'tool_result' || type === 'tool_use') {
      toolResult = true
      tools.push(
        type === 'tool_use'
          ? describeTool(part)
          : toolText(contentText(part.content)),
      )
    } else if (part.functionCall || part.functionResponse) {
      toolResult = true
      const call = fields(part.functionCall ?? part.functionResponse)
      tools.push(describeTool(call, call.args))
    } else if (
      typeof block === 'string' ||
      ['text', 'input_text', 'output_text'].includes(type) ||
      (dialect === 'gemini-cli' &&
        typeof part.text === 'string' &&
        Object.keys(part).length === 1)
    ) {
      matter.push(text(block) || text(part.text))
    } else {
      userTextOnly = false
    }
  }
  if (tool && entry.name)
    tools.push(describeTool(entry, entry.arguments ?? entry.input))
  const calls = entry.toolCalls
  if (Array.isArray(calls)) {
    toolResult = true
    for (const call of calls)
      tools.push(describeTool(fields(call), fields(call).args))
  }
  const raw = matter.join('\n')
  const hasInjected =
    /<ghostmem_context\b|<environment_context\b|<user_instructions\b|<system-reminder\b|^# AGENTS\.md instructions/im.test(
      raw,
    )
  const isCommandOutput = /<local-command-(?:stdout|stderr)\b/i.test(raw)
  const role: Role = tool ? 'tool_summary' : (rawRole as Role)
  let provenance: Provenance = 'unknown'
  let content = clean(raw)
  if (toolResult || isCommandOutput) {
    provenance = toolProvenance(`${raw}\n${tools.join('\n')}`)
    if (tool || role === 'user') content = toolText(raw)
  } else if (hasInjected) {
    provenance = 'ghostmem_injected'
  } else if (explicit && userTextOnly && content) {
    provenance = 'user_explicit'
  } else if (role === 'assistant') {
    provenance = 'assistant_text'
  }

  const toolSummary = tools.filter(Boolean).join('\n')
  if (!content && !toolSummary) return
  const candidateTs = text(record.timestamp) || text(entry.timestamp)
  const parsedTs = Date.parse(candidateTs)
  const ts = Number.isFinite(parsedTs)
    ? new Date(parsedTs).toISOString()
    : fallbackTs
  return {
    eventId:
      clean(text(record.uuid) || text(record.id) || text(entry.id)) || null,
    role,
    provenance,
    content,
    toolSummary,
    ts,
    explicitTs: Number.isFinite(parsedTs),
  }
}

function describeTool(
  tool: Record<string, unknown>,
  args: unknown = tool.input,
): string {
  let input = fields(args)
  if (typeof args === 'string') {
    try {
      input = fields(JSON.parse(args))
    } catch {
      /* Unstructured arguments are omitted. */
    }
  }
  const name = text(tool.name)
  const path =
    text(input.file_path) ||
    text(input.filePath) ||
    text(input.path) ||
    text(input.absolute_path)
  if (
    path &&
    /^(edit|write|multiedit|replace|write_file|edit_file)$/i.test(name)
  ) {
    return toolText(`Edited file ${path}`)
  }
  return toolText([name, path].filter(Boolean).join(' '))
}

function parseJsonl(data: Buffer, source: string, ts: string): Turn[] {
  const turns: Turn[] = []
  for (const line of data.toString('utf8').split('\n')) {
    if (!line.trim()) continue
    let record: unknown
    try {
      record = JSON.parse(line)
    } catch {
      continue
    }
    const turn = messageTurn(record, source, ts)
    if (turn) turns.push(turn)
  }
  return turns
}

function parseSnapshot(data: Buffer, source: string, ts: string): Turn[] {
  let snapshot: unknown
  try {
    snapshot = JSON.parse(data.toString('utf8'))
  } catch {
    throw Error('invalid transcript snapshot JSON')
  }
  const messages = Array.isArray(snapshot)
    ? snapshot
    : fields(snapshot).messages
  if (!Array.isArray(messages))
    throw Error('invalid transcript snapshot messages')
  return messages.flatMap((message) => {
    const turn = messageTurn(message, source, ts)
    return turn ? [turn] : []
  })
}

function chunkHashes(data: Buffer): string {
  const hashes: string[] = []
  const blockSize = 64 * 1024
  for (let start = 0; start < data.length; start += blockSize) {
    hashes.push(hash(data.subarray(start, start + blockSize)))
  }
  return JSON.stringify(hashes)
}

function anchor(data: Buffer): string {
  return hash(data.subarray(Math.max(0, data.length - 256)))
}

export function readTranscript(
  path: string,
  format: Format,
  source: string,
  ts: string,
  prior?: Cursor,
): Transcript {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  let data: Buffer
  let identity: string
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile()) throw Error('transcript path is not a regular file')
    data = readFileSync(fd)
    const after = fstatSync(fd, { bigint: true })
    if (
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs
    ) {
      throw Error('transcript changed during read')
    }
    identity = `${before.dev}:${before.ino}`
  } finally {
    closeSync(fd)
  }

  const fileIdentity = (length: number) =>
    `${identity}:${hash(data.subarray(0, Math.min(length, 512)))}`
  const end = format === 'jsonl' ? data.lastIndexOf(0x0a) + 1 : data.length
  const committed = data.subarray(0, end)
  const priorOffset = prior?.byte_offset ?? 0
  const priorBytes = committed.subarray(0, priorOffset)
  const changed = Boolean(
    prior &&
    (data.length < prior.last_size ||
      priorOffset > end ||
      prior.file_identity !== fileIdentity(priorOffset) ||
      prior.anchor_hash !== anchor(priorBytes) ||
      prior.chunk_hashes_json !== chunkHashes(priorBytes)),
  )
  const rewritten =
    changed || Boolean(prior && format !== 'jsonl' && end !== priorOffset)
  const start = rewritten ? 0 : priorOffset
  const cursor: Cursor = {
    file_identity: fileIdentity(end),
    byte_offset: end,
    anchor_hash: anchor(committed),
    chunk_hashes_json: chunkHashes(committed),
    last_size: data.length,
  }

  let turns: Turn[] = []
  if (end > start) {
    const input = committed.subarray(start)
    if (format === 'jsonl') turns = parseJsonl(input, source, ts)
    else if (format === 'snapshot_json')
      turns = parseSnapshot(input, source, ts)
    else {
      const content = clean(input.toString('utf8'))
      if (content)
        turns = [
          {
            eventId: null,
            role: 'system',
            provenance: 'unknown',
            content,
            toolSummary: '',
            ts,
          },
        ]
    }
  }
  return { turns, cursor, rewritten, partial: end < data.length }
}
