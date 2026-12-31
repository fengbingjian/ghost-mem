import { version } from './version.js'
import { realpathSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  RootsListChangedNotificationSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { AccessBoundary } from './access.js'
import { snapshot } from './config.js'
import type { DB } from './db.js'
import { call, memoryPolicies } from './memory.js'
import { sync } from './projection.js'
import { fence } from './security/fence.js'
import { redact } from './security/redact.js'
import { categoryIds } from './taxonomy.js'
import { mcpInstructionsFor } from './client-instructions.js'
import { assertImportReady } from './bundle/recovery.js'

const cwd = z.string().min(1).optional()
const scope = z.enum(['project', 'group', 'global'])
const tier = z.enum(['core', 'episodic'])
const locality = z.enum(['portable', 'machine'])
const id = z.string().min(1)
const limit = z.int().min(1).max(100).default(10)
const category = id.describe(`Core knowledge type: ${categoryIds.join(', ')}. Use operations for procedures, commands, tools and environment setup.`)
const topic = z.string().nullable().optional().describe('Leave topic empty by default. Reserve it for a lasting business domain, feature or subsystem (payment, auth, servers), never document types (decisions, rules, playbooks, project-map). Use tags for one-off labels. Max 64 chars. Use null to clear.')
const faithful = 'Keep it concise and faithful to the user\'s exact meaning: record only what was actually stated or confirmed, without embellishing, padding, or inventing unstated rules.'
const titleDescription = `Short title matching the user\'s original meaning. ${faithful}`
const contentDescription = `Concise, faithful record of the stated fact or preference. Do not expand, speculate, or add unmentioned assumptions or extra rules (e.g. if the user says "I am an independent developer mainly building apps", record just that without inventing workload or cost rules).`
const summaryDescription = `Optional brief summary matching the original meaning; keep it short without repeating or expanding into unstated inferences.`
const userConfirmed = z.boolean().optional().describe('Optional: set true when the user explicitly asked to remember or update this; set false if you want to mark it as unconfirmed/tentative.')
const needsReview = z.boolean().optional().describe('Set true only when uncertain, speculative, or high-impact and you want human review before activation. Leave unset or false for clear, confirmed, or high-confidence memories.')
const confidence = z.number().min(0).max(1).optional().describe('Confidence score from 0 to 1. Values below 0.7 automatically queue core memories for human review.')
const fields = {
  summary: z.string().optional().describe(summaryDescription),
  tags: z.array(z.string()).optional(),
}
const definitions = {
  memory_context: {
    description: 'Check project scope, writable permissions, approval policy or category counts. Use before memory writes or when scope is unclear. Skip for ordinary questions answered by existing context.',
    schema: z.strictObject({ cwd }),
    readOnly: true,
    idempotent: true,
  },
  memory_search: {
    description:
      'Use injected memory directly when it answers the question. For missing core details, search .memory/ locally first. Use this tool only when files are unavailable or insufficient, in mcp-only projects, or for episodic notes and past conversations (layers: ["transcript"]). Use match: task for natural language requests, strict for all terms, or auto for keyword fallback. Filter by scope, category or topic. Core hits include document_path when projected.',
    schema: z.strictObject({
      query: z.string(),
      match: z.enum(['auto', 'strict', 'task']).optional().describe('Use strict to require every term. The default auto mode can retry empty searches with partial keyword groups.'),
      cwd,
      scopes: z.array(z.enum([...scope.options, 'template', 'linked'])).optional(),
      layers: z.array(z.enum(['core', 'episodic', 'transcript'])).optional(),
      category: z.enum(categoryIds).describe(category.description!).optional(),
      topic: z.string().nullable().optional().describe('Filter by exact normalized core topic. Use null to match memories without a topic.'),
      compact: z.boolean().default(true),
      limit,
    }),
    readOnly: true,
    idempotent: true,
  },
  memory_read: {
    description:
      'Read missing details by memory ID or transcript session ID and optional inclusive turn range. Reuse complete entries already available in context or local files.',
    schema: z.strictObject({
      ids: z.array(id).min(1).max(100).optional(),
      session_id: id.optional(),
      compact: z.boolean().optional(),
      cwd,
      turn_start: z.int().nonnegative().optional(),
      turn_end: z.int().nonnegative().optional(),
    }),
    readOnly: true,
    idempotent: true,
  },
  memory_save: {
    description:
      `Proactively save durable rules, user corrections, architectural/contract decisions, non-obvious pitfalls, or key commands without waiting to be asked (search first and prefer memory_update if similar_memories already cover it; never save secrets, one-off debug logs, obvious code details, or volatile status). Concise & faithful rule: preserve the user's exact meaning without embellishing or adding unstated inferences. You may freely choose scope_type (project/group/global), tier (core for durable knowledge; episodic for temporary follow-ups/session notes), category (${categoryIds.join(', ')}), topic, locality (portable/machine), confidence (0-1), and needs_review. Core approval follows memory_context.policies.core_approval; set needs_review: true (or confidence < 0.7) for unconfirmed observed habits or uncertain writes.`,
    schema: z.strictObject({
      scope_type: scope,
      scope_id: id.optional(),
      tier,
      category: category.optional(),
      topic,
      locality: locality.optional().default('portable'),
      title: id.describe(titleDescription),
      content: id.describe(contentDescription),
      cwd,
      user_confirmed: userConfirmed,
      needs_review: needsReview,
      confidence,
      ...fields,
    }),
    readOnly: false,
    idempotent: false,
  },
  memory_update: {
    description:
      'Concise & faithful rule: preserve the user\'s exact meaning without embellishing or adding unstated inferences. Revise an active memory (including category- or topic-only updates). Core approval follows memory_context.policies.core_approval; set needs_review: true (or confidence < 0.7) when uncertain and wanting human review.',
    schema: z.strictObject({
      id,
      cwd,
      title: id.optional().describe(titleDescription),
      content: id.optional().describe(contentDescription),
      category: category.optional(),
      topic,
      user_confirmed: userConfirmed,
      needs_review: needsReview,
      confidence,
      ...fields,
    }),
    readOnly: false,
    idempotent: false,
  },
  memory_review: {
    description: 'List pending core candidates for human review.',
    schema: z.strictObject({
      action: z.literal('list').default('list'),
      cwd,
      limit,
    }),
    readOnly: true,
    idempotent: true,
  },
}

const tools: Tool[] = Object.entries(definitions).map(([name, def]) => ({
  name,
  description: def.description,
  inputSchema: z.toJSONSchema(def.schema, {
    io: 'input',
  }) as Tool['inputSchema'],
  annotations: {
    readOnlyHint: def.readOnly,
    destructiveHint: false,
    idempotentHint: def.idempotent,
    openWorldHint: false,
  },
}))

function rootPath(uri: string): string | undefined {
  try {
    const url = new URL(uri)
    if (url.protocol !== 'file:' || url.search || url.hash) return
    const path = realpathSync(fileURLToPath(url))
    if (statSync(path).isDirectory()) return path
  } catch {
    // An unavailable or malformed root grants no access.
  }
}

function message(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error))
}

function errorResult(text: string) {
  return { isError: true, content: [{ type: 'text' as const, text }] }
}

const textFields = new Set([
  'title',
  'summary',
  'content',
  'description',
  'topic',
  'topics',
  'tool_summary',
  'cwd',
  'files_touched',
  'external_event_id',
  'external_session_id',
  'source_agent',
  'linked_from_project_name',
])

function fenceResult(value: unknown, untrusted = false): unknown {
  if (typeof value === 'string')
    return untrusted && value ? fence(value) : value
  if (Array.isArray(value))
    return value.map((entry) => fenceResult(entry, untrusted))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        fenceResult(
          entry,
          untrusted ||
            textFields.has(key) ||
            (key === 'category' && !('tier' in value && value.tier === 'core' && categoryIds.some((id) => id === entry))) ||
            (key === 'name' && 'read_only' in value && value.read_only === true) ||
            key === 'tags' ||
            key === 'evidence',
        ),
      ]),
    )
  }
  return value
}

export async function mcp(db: DB, boundary: AccessBoundary): Promise<void> {
  let language: 'en' | 'zh' = 'en'
  try { language = snapshot().config.integration.instruction_language } catch { /* default to en before bootstrap */ }
  const server = new Server(
    { name: 'ghostmem', version },
    {
      capabilities: { tools: {} },
      instructions: mcpInstructionsFor(language),
    },
  )
  server.onerror = (error) => console.error(`GhostMem MCP: ${message(error)}`)
  let rootsPending: Promise<void> | undefined
  let rootsGeneration = 0

  function refreshRoots() {
    if (!server.getClientCapabilities()?.roots) return
    // Stop using the prior grant immediately. An empty advertised roots list stays
    // empty even when the process was launched from a registered project.
    boundary.setRoots([])
    const generation = ++rootsGeneration
    rootsPending = server
      .listRoots(undefined, { timeout: 1_000 })
      .then(({ roots }) => {
        if (generation !== rootsGeneration) return
        boundary.setRoots([
          ...new Set(roots.flatMap(({ uri }) => rootPath(uri) ?? [])),
        ])
      })
      .catch((error) => {
        if (generation === rootsGeneration)
          console.error(`GhostMem MCP roots: ${message(error)}`)
      })
  }

  server.oninitialized = refreshRoots
  server.setNotificationHandler(
    RootsListChangedNotificationSchema,
    refreshRoots,
  )
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!Object.hasOwn(definitions, params.name))
      return errorResult('Unknown memory tool')
    if ((params.name === 'memory_save' || params.name === 'memory_update') && params.arguments?.scope_type === 'template')
      return errorResult('denied: object or scope is unavailable in this context')
    const def = definitions[params.name as keyof typeof definitions]
    const parsed = def.schema.safeParse(params.arguments ?? {})
    if (!parsed.success) {
      const issues = parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'arguments'} (${issue.code})`,
      )
      return errorResult(`Invalid arguments: ${issues.join(', ')}`)
    }
    try {
      if (!rootsPending) refreshRoots()
      let pending: Promise<void> | undefined
      do {
        pending = rootsPending
        if (pending) await pending
      } while (pending !== rootsPending)
      assertImportReady(db)
      let snap = snapshot()
      if (snap.config.integration.auto_register &&
          (!boundary.hasGrants(snap) || boundary.targetsUnpinnedRoot(parsed.data.cwd)))
        snap = boundary.tryAutoRegister(db, snap, parsed.data.cwd) ?? snap
      const grant = boundary.resolve(snap, parsed.data.cwd)
      if (!grant && params.name !== 'memory_context')
        return errorResult('denied: no authorized project context')
      const result = grant
        ? call(db, { snap, ...grant }, params.name, parsed.data)
        : {
            status: 'restricted',
            policies: memoryPolicies(snap),
            linked_projects: [],
            workspace: snap.config.workspace,
            hint: 'Launch with --cwd/--project or enable MCP roots',
          }
      if ((params.name === 'memory_save' || params.name === 'memory_update') &&
          result && typeof result === 'object' &&
          (result as { tier?: unknown }).tier === 'core' &&
          (result as { status?: unknown }).status === 'active') {
        try {
          sync(db)
        } catch (error) {
          console.error(`GhostMem MCP sync: ${message(error)}`)
        }
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(fenceResult(result)) }],
      }
    } catch (error) {
      return errorResult(message(error))
    }
  })

  const onEnd = () => {
    void server.close().catch(server.onerror)
  }
  server.onclose = () => {
    process.stdin.off('end', onEnd)
    db.close()
  }
  process.stdin.once('end', onEnd)
  await server.connect(new StdioServerTransport())
}
