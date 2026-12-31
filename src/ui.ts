import { version } from './version.js'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isIPv6 } from 'node:net'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, networkInterfaces } from 'node:os'
import { performance } from 'node:perf_hooks'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { directLinkedProjects, effectiveTemplateIds, id as projectIdSchema, incomingLinkedProjects, instructionLanguages, snapshot } from './config.js'
import { bootstrap, openDB, transaction, type DB } from './db.js'
import { loadMachine, machineSnapshot, registerMachine, setMachineLabel } from './machine.js'
import { call, buildFtsQuery, projectCoreStats } from './memory.js'
import { backupFull, doctor, listAllCandidates, overview } from './services.js'
import { sync } from './projection.js'
import { buildDocuments, projectionTargetPaths } from './projection/render.js'
import { categories, coreCategory, diagnoseTopic, normalizeTopic } from './taxonomy.js'
import { linkDetailed as link, unlinkBinding, groupDetailed as group, editProject, changeProjectLinks, updateConfig, projectionConflicts, createTemplate, editTemplate, deleteTemplate, referenceTemplate, type TemplateTarget } from './projects.js'
import { installPresets, templateDirectory } from './templates.js'
import { WorkerRunner } from './worker.js'
import { z } from 'zod'
import { configureClientInstructions, detectClients, installCopilotHook, inspectClients, inspectProjectAgentsMd, instructionModes, instructionSnippetFor, isAgentId, listClientBackups, rollbackClientBackup, setInstructionLanguage, setInstructionMode, setupClients } from './init.js'
import { projectInstructionPreview } from './client-instructions.js'
import { redact } from './security/redact.js'
import { allowed, type ScopeContext } from './access.js'
import type { ConfigSnapshot } from './config.js'
import { importApi } from './import/api.js'
import { detectAgents } from './automation/queue.js'
import { advisoryApi, advisoryRoute } from './maintenance/advisory/api.js'
import { AdvisoryError } from './maintenance/advisory/context.js'
import { AdvisoryManager } from './maintenance/advisory/manager.js'
import { maintenanceApi } from './maintenance/api.js'
import { scheduleTick } from './automation/schedule.js'
import { applyWorkspaceImport } from './bundle/apply.js'
import { serializeWorkspace } from './bundle/export.js'
import { planWorkspaceImportFromHome } from './bundle/plan.js'
import { assertImportReady, configDigest } from './bundle/recovery.js'
import { ImportConflictError } from './bundle/types.js'
import { home } from './util.js'

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
const MAX_BODY = 1024 * 1024
class HttpError extends Error { constructor(public status: number, message: string) { super(message) } }
const token = (bytes = 32) => randomBytes(bytes).toString('base64url')
const safeEqual = (a: string, b: string) => {
  const left = Buffer.from(a), right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}
const assetDir = (() => {
  const base = dirname(fileURLToPath(import.meta.url))
  for (const candidate of [join(base, 'ui'), join(base, 'ui/assets')])
    if (existsSync(join(candidate, 'index.html'))) return candidate
  throw Error('GhostMem UI assets are missing')
})()
const assets: Map<string, readonly [string, string]> = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
] as const)
for (const [route, [file]] of assets) if (!existsSync(join(assetDir, file))) throw Error(`GhostMem UI asset missing: ${route}`)

function contextForScope(snap: ConfigSnapshot, scopeType: string, scopeId: string, preferred?: string): ScopeContext {
  if (scopeType === 'global') {
    if (scopeId !== 'global') throw new HttpError(400, 'Invalid global scope')
    const project = preferred ? snap.config.projects.find((p) => p.id === preferred) : undefined
    return { snap, project }
  }
  if (scopeType === 'group') {
    if (!snap.config.groups.some((group) => group.id === scopeId))
      throw new HttpError(400, 'Group not found for this scope')
    const project = (preferred ? snap.config.projects.find((p) => p.id === preferred) : undefined)
      ?? snap.config.projects.find((p) => p.groups.includes(scopeId))
    return { snap, project }
  }
  if (scopeType === 'template') {
    if (!snap.config.templates.some((template) => template.id === scopeId))
      throw new HttpError(404, 'Template not found')
    return { snap }
  }
  if (scopeType === 'project') {
    const project = snap.config.projects.find((p) => p.id === scopeId)
    if (!project) throw new HttpError(400, 'No configured project context for this scope')
    return { snap, project }
  }
  throw new HttpError(400, 'Invalid scope type')
}
function memoryContext(db: DB, snap: ConfigSnapshot, id: string, machineId: string): ScopeContext {
  const row = db.prepare("SELECT scope_type,scope_id FROM memories WHERE id=? AND (locality='portable' OR (locality='machine' AND machine_id=?))").get(id, machineId) as {scope_type:string;scope_id:string}|undefined
  if (!row) throw new HttpError(404, 'Memory not found')
  return contextForScope(snap, row.scope_type, row.scope_id)
}
function parseJson(raw: Buffer): Record<string, any> {
  let value: unknown
  try { value = raw.length ? JSON.parse(raw.toString('utf8')) : {} } catch { throw new HttpError(400, 'Invalid JSON') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'JSON object required')
  return value as Record<string, any>
}
async function readJson(req: IncomingMessage, limit = MAX_BODY): Promise<Record<string, any>> {
  const message = limit === MAX_BODY ? 'Request body exceeds 1 MiB. Use ghostmem import for larger bundles' : 'Request body exceeds 16 KiB'
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) { req.resume(); throw new HttpError(413, message) }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += data.length
    if (total > limit) { req.resume(); throw new HttpError(413, message) }
    chunks.push(data)
  }
  return parseJson(Buffer.concat(chunks))
}
const searchLayers = z.array(z.enum(['core', 'episodic', 'transcript']))
const searchScopes = z.array(z.enum(['project', 'group', 'global', 'template', 'linked']))

function searchTest(db: DB, snap: ConfigSnapshot, machine: ReturnType<typeof loadMachine>, input: URLSearchParams) {
  const projectId = input.get('projectId')
  const { projects, groups, templates } = snap.config
  const project = projectId ? projects.find(({ id }) => id === projectId) : undefined
  if (projectId && !project) throw new HttpError(404, 'Project not found')
  const ctx = project ? { snap, project } : { snap }
  const human = !project
  const layers = searchLayers.parse((input.get('layers') ?? 'core,episodic').split(',').map((value) => value.trim()))
  const scopeInput = input.get('scopes')?.trim()
  const scopes = scopeInput ? searchScopes.parse(scopeInput.split(',').map((value) => value.trim())) : []
  const linked = project ? directLinkedProjects(snap, project) : []
  const linkedFrom = input.get('linkedFromProjectId')
  if (linkedFrom && !linked.some(({ id }) => id === linkedFrom)) throw new HttpError(400, 'Unknown linked project source')
  const categoryInput = input.get('category')
  const category = categoryInput === null ? null : coreCategory(categoryInput)
  const topicInput = input.get('topic')
  const topic = topicInput === null ? null : normalizeTopic(topicInput === '__none__' ? '' : topicInput) ?? ''
  const compactInput = input.get('compact') ?? 'false'
  if (compactInput !== 'true' && compactInput !== 'false') throw new HttpError(400, 'compact must be true or false')
  const compact = compactInput === 'true'
  const limitInput = input.get('limit') ?? '20'
  const limit = Number(limitInput)
  if (!/^\d+$/.test(limitInput) || limit < 1 || limit > 100) throw new HttpError(400, 'limit must be an integer from 1 to 100')
  const query = input.get('query') ?? ''
  const match = input.get('match') ?? 'auto'
  if (match !== 'auto' && match !== 'strict' && match !== 'task') throw new HttpError(400, 'match must be auto, strict or task')

  const start = performance.now()
  const { results, ftsQuery } = call(db, ctx, 'memory_search_details', {
    query, match, layers, scopes: linkedFrom ? ['linked'] : scopes.length ? scopes : undefined, category: category ?? undefined,
    linked_from_project_id: linkedFrom,
    topic: topic === null ? undefined : topic || null, compact, limit,
  }, human)
  const durationMs = Math.round((performance.now() - start) * 10) / 10
  const templateIds = project ? effectiveTemplateIds(snap, project) : undefined
  return {
    query, ftsQuery, durationMs, mode: human ? 'workspace_all' : 'project_mcp',
    context: {
      project: project ? { id: project.id, name: project.name } : null,
      groups: groups.filter(({ id }) => human || allowed(ctx, 'group', id)).map(({ id, name, slug }) => ({ id, name, slug })),
      templates: templates.filter(({ id }) => !templateIds || templateIds.has(id)).map(({ id, name }) => ({ id, name })),
      allowGlobalRead: human || allowed(ctx, 'global', 'global'),
      linkedProjects: linked.map(({ id, name }) => ({ id, name })), linkedProjectCount: linked.length,
      machine: { machine_id: machine.machine_id, label: machine.label },
    },
    params: { match, layers, scopes: linkedFrom ? ['linked'] : scopes, linkedFromProjectId: linkedFrom, category, topic, compact, limit }, total: results.length, results,
  }
}

function templateDetails(body: Record<string, unknown>) {
  const { name, slug, description } = body
  if ((name !== undefined && typeof name !== 'string') ||
      (slug !== undefined && typeof slug !== 'string') ||
      (description !== undefined && typeof description !== 'string'))
    throw new HttpError(400, 'name, slug and description must be strings')
  return { name, slug, description }
}

function commonHeaders(res: ServerResponse, api: boolean) {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  if (api) res.setHeader('Cache-Control', 'no-store')
}
function sendJson(res: ServerResponse, status: number, value: unknown) {
  if (res.headersSent) return
  const data = Buffer.from(JSON.stringify(value))
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
  res.end(data)
}
function sendError(res: ServerResponse, error: unknown) {
  const code = (error as { code?: string })?.code
  const status = error instanceof HttpError || error instanceof AdvisoryError ? error.status : code === 'CONFLICT' ? 409 : code === 'NOT_FOUND' ? 404 : 400
  const message = redact(error instanceof Error ? error.message : String(error))
  sendJson(res, status, { error: message, ...(error instanceof ImportConflictError && error.report ? { report: error.report } : {}) })
}

const projectPatch = z.strictObject({
  name: z.string().optional(), description: z.string().optional(), expectedConfigHash: z.string(),
})
const groupPatch = projectPatch.extend({ slug: z.string().optional() })
const bindingId = z.string().min(1).max(128)
const projectBindings = z.array(z.strictObject({ bindingId, enabled: z.boolean() }))
  .refine((bindings) => new Set(bindings.map(({ bindingId }) => bindingId)).size === bindings.length)
const clientInstall = z.strictObject({ instructionsMode: z.enum(instructionModes).optional(),
  bindingIds: z.array(bindingId).optional(), experimentalHooks: z.boolean().optional(), copilotHooks: z.boolean().optional() })
const clientMode = z.strictObject({ mode: z.enum(['global', 'project']), expectedConfigHash: z.string() })
const clientLanguage = z.strictObject({ language: z.enum(instructionLanguages), expectedConfigHash: z.string() })
const clientUninstall = z.strictObject({ removeInstructions: z.boolean().optional() })
const clientInstructions = z.strictObject({ globalEnabled: z.boolean().optional(), projectBindings: projectBindings.optional() })
const projectInstructions = z.strictObject({ projectBindings })
const clientRollback = z.strictObject({ backupId: z.string().min(1).max(64) })
const importBody = z.strictObject({
  bundle: z.unknown(), dryRun: z.boolean(), onConflict: z.enum(['skip', 'update']),
  expectedConfigHash: configDigest, expectedPlanHash: configDigest.optional(), allowCrossWorkspace: z.boolean().optional(),
  allowProjectLinks: z.boolean().optional(),
})

function clientState(snap: ConfigSnapshot) {
  return { instructionMode: snap.config.integration.instruction_mode,
    instructionLanguage: snap.config.integration.instruction_language, configHash: snap.hash,
    agents: detectClients(), projectAgentsMd: inspectProjectAgentsMd(snap), backups: listClientBackups() }
}

function clientBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new HttpError(400, 'Invalid client setup request')
  return parsed.data
}

export interface UiOptions { host?: string; port?: number; open?: boolean; allowRoots?: string[]; auth?: boolean }
export interface UiInstance {
  instanceId: string
  pid: number
  host: string
  port: number
  authDisabled: boolean
  allowRoots: string[]
  urls: string[]
  startedAt: string
}
interface UiLifecycle {
  ready: (instance: UiInstance, launch: string) => void
  close: (instanceId: string) => void
  background: boolean
}
function listen(server: Server, port: number, host: string) {
  return new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => { server.off('error', reject); resolve() })
  })
}

export async function startUi(options: UiOptions = {}, lifecycle?: UiLifecycle) {
  const initialSnap = bootstrap()
  const authEnabled = options.auth ?? initialSnap.config.ui.auth
  const hostOption = options.host ?? '127.0.0.1'
  const bindHost = lifecycle && /^\[.+\]$/.test(hostOption) ? hostOption.slice(1, -1) : hostOption
  const portInput = options.port ?? 37777
  if (!Number.isInteger(portInput) || portInput < 0 || portInput > 65535) throw Error('Invalid UI port')
  const defaultRoots = () => {
    try {
      const real = realpathSync(homedir())
      return statSync(real).isDirectory() && real !== '/' ? [real] : []
    } catch {
      return []
    }
  }
  const allowRoots = (options.allowRoots?.length ? options.allowRoots : defaultRoots()).map((root) => {
    const real = realpathSync(root)
    if (!statSync(real).isDirectory() || real === '/') throw Error(`Invalid allow-root: ${root}`)
    return real
  })
  const db = openDB()
  const advisory = new AdvisoryManager(db, allowRoots)
  const instanceId = randomUUID()
  const cookieName = `ghostmem_sid_${instanceId}`
  const bootstrapToken = token(32)
  const localCsrf = token()
  let bootstrapUsed = false
  const testTtl = process.env.NODE_ENV === 'test' ? Number(process.env.GHOSTMEM_UI_BOOTSTRAP_TTL_MS) : NaN
  const bootstrapExpires = Date.now() + (Number.isFinite(testTtl) && testTtl > 0 && testTtl <= 600_000 ? testTtl : 600_000)
  const sessions = new Map<string, { proof: string; csrf: string; idle: number; absolute: number }>()
  let actualPort = portInput
  let boundAddress: string | undefined
  const lanIps = () => {
    const ips: string[] = []
    for (const entries of Object.values(networkInterfaces())) {
      for (const item of entries ?? []) if (item.family === 'IPv4' && !item.internal) ips.push(item.address)
    }
    return [...new Set(ips)]
  }
  const urlHost = lifecycle && isIPv6(bindHost) ? `[${bindHost}]` : bindHost
  const wildcard = bindHost === '0.0.0.0' || (lifecycle && bindHost === '::')
  const probeHost = () => `127.0.0.1:${actualPort}`
  const allowedHosts = () => wildcard
    ? new Set([probeHost(), `localhost:${actualPort}`, ...lanIps().map((ip) => `${ip}:${actualPort}`), ...(bindHost === '::' ? [`[::1]:${actualPort}`] : [])])
    : new Set([`${urlHost}:${actualPort}`])
  const origin = (hostHeader = wildcard ? probeHost() : `${urlHost}:${actualPort}`) => `http://${hostHeader}`
  const health = (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed')
    sendJson(res, 200, { ok: true, instanceId, pid: process.pid })
  }
  function checkedHost(req: IncomingMessage, hosts: Set<string>) {
    const hostHeaders = req.rawHeaders.filter((_, index) => index % 2 === 0 && _.toLowerCase() === 'host')
    const host = req.headers.host
    if (hostHeaders.length !== 1 || !host || !hosts.has(host)) throw new HttpError(403, 'Invalid Host')
    if (!req.url || !req.url.startsWith('/')) throw new HttpError(400, 'Invalid request target')
    return { host, target: req.url }
  }
  const cookies = (req: IncomingMessage) => {
    const result: Record<string, string> = {}
    for (const entry of (req.headers.cookie ?? '').split(';')) {
      const index = entry.indexOf('=')
      if (index > 0) result[entry.slice(0, index).trim()] = entry.slice(index + 1).trim()
    }
    return result
  }
  function authenticate(req: IncomingMessage, mutation: boolean) {
    if (!authEnabled) {
      const csrf = req.headers['x-ghostmem-csrf']
      if (mutation && (typeof csrf !== 'string' || !safeEqual(csrf, localCsrf))) throw new HttpError(403, 'CSRF proof required')
      return { sid: 'no-auth', session: { proof: '', csrf: localCsrf, idle: Number.POSITIVE_INFINITY, absolute: Number.POSITIVE_INFINITY } }
    }
    const sid = cookies(req)[cookieName]
    const session = sid ? sessions.get(sid) : undefined
    if (!sid || !session) throw new HttpError(401, 'Authentication required')
    const current = Date.now()
    if (current >= session.idle || current >= session.absolute) { sessions.delete(sid); throw new HttpError(401, 'Session expired') }
    const proof = req.headers['x-ghostmem-session']
    if (typeof proof !== 'string' || !safeEqual(proof, session.proof)) throw new HttpError(401, 'Session proof required')
    if (mutation) {
      const csrf = req.headers['x-ghostmem-csrf']
      if (typeof csrf !== 'string' || !safeEqual(csrf, session.csrf)) throw new HttpError(403, 'CSRF proof required')
    }
    session.idle = current + 30 * 60_000
    return { sid, session }
  }
  function configOut(snap = snapshot()) {
    const { scopes, integration, hooks, daemon, extraction, ui, projection, background_agent, imports, maintenance } = snap.config
    return { config: { scopes, integration, hooks, daemon, extraction, ui, projection, background_agent, imports, maintenance }, configHash: snap.hash }
  }
  async function api(req: IncomingMessage, url: URL, path: string, res: ServerResponse) {
    const method = req.method ?? 'GET'
    const snap = snapshot(), machine = loadMachine()
    if (path === '/api/auth/bootstrap') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      if (!authEnabled) {
        const machine = machineSnapshot(loadMachine())
        return sendJson(res, 200, { authDisabled: true, sessionProof: '', csrfToken: localCsrf, machine, version })
      }
      const body = await readJson(req)
      const valid = !bootstrapUsed && Date.now() < bootstrapExpires && typeof body.token === 'string' && safeEqual(body.token, bootstrapToken)
      if (!valid) throw new HttpError(401, 'Bootstrap token is invalid or expired')
      bootstrapUsed = true
      const sid = token(), proof = token(), csrf = token(), current = Date.now()
      sessions.set(sid, { proof, csrf, idle: current + 30 * 60_000, absolute: current + 8 * 60 * 60_000 })
      res.setHeader('Set-Cookie', `${cookieName}=${sid}; HttpOnly; SameSite=Strict; Path=/`)
      const machine = machineSnapshot(loadMachine())
      return sendJson(res, 200, { sessionProof: proof, csrfToken: csrf, machine, version })
    }
    const mutation = method === 'POST' || method === 'PATCH' || method === 'DELETE'
    const auth = authenticate(req, mutation && (authEnabled || advisoryRoute.test(path)))
    if (path === '/api/auth/session') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      return sendJson(res, 200, { authDisabled: !authEnabled, csrf: auth.session.csrf })
    }
    if (path !== '/api/import') assertImportReady(db)
    if (path === '/api/auth/logout') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      if (!authEnabled) return sendJson(res, 200, { ok: true, authDisabled: true })
      sessions.delete(auth.sid)
      res.setHeader('Set-Cookie', `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`)
      return sendJson(res, 200, { ok: true })
    }
    if (path === '/api/session') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const machine = machineSnapshot(loadMachine())
      return sendJson(res, 200, { machine, workspace: snap.config.workspace, version, allowRoots, authDisabled: !authEnabled })
    }
    if (path === '/api/overview') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      return sendJson(res, 200, overview(db))
    }
    if (path === '/api/actions/sync' || path === '/api/actions/flush' || path === '/api/actions/doctor' || path === '/api/actions/backup') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      if (path === '/api/actions/sync') { sync(db); return sendJson(res, 200, { projections: db.prepare('SELECT * FROM projection_state').all() }) }
      if (path === '/api/actions/flush') { new WorkerRunner(db).flush(); sync(db); return sendJson(res, 200, { flushed: true, projections: db.prepare('SELECT * FROM projection_state').all() }) }
      if (path === '/api/actions/doctor') return sendJson(res, 200, doctor(db, body.rebuild === true))
      return sendJson(res, 200, backupFull(db))
    }
    if (path === '/api/projects') {
      if (method === 'GET') {
        const counts = projectCoreStats(db, snap.config.projects.map(({ id }) => id), machine.machine_id)
        const projects = snap.config.projects.map((project) => ({ ...project, ...counts.get(project.id),
          linked_by: incomingLinkedProjects(snap.config, project).map(({ id }) => id) }))
        return sendJson(res, 200, { projects, configHash: snap.hash, allowRoots })
      }
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      if (typeof body.path !== 'string' || typeof body.expectedConfigHash !== 'string') throw new HttpError(400, 'path and expectedConfigHash are required')
      if (body.projectionDir !== undefined || body.projection_dir !== undefined) throw new HttpError(400, 'projection_dir is fixed to .memory')
      const existing = snapshot().config.projects.flatMap((p) => p.bindings.flatMap((b) => { try { return [realpathSync(b.path)] } catch { return [] } }))
      let ghostmemReal: string | undefined
      try { ghostmemReal = realpathSync(home) } catch { /* ignore */ }
      let targetReal: string | undefined
      try { targetReal = realpathSync(resolve(body.path)) } catch { /* ignore */ }
      if (ghostmemReal && targetReal && (targetReal === ghostmemReal || targetReal.startsWith(ghostmemReal + '/')))
        throw new HttpError(400, 'cannot link GhostMem state directory')
      if (body.description !== undefined && typeof body.description !== 'string') throw new HttpError(400, 'description must be a string')
      const result = link(db, body.path, { project: typeof body.project === 'string' ? body.project : undefined, description: body.description, mode: body.mode === 'full' || body.mode === 'projection-only' || body.mode === 'mcp-only' ? body.mode : undefined, allowRoots: [...allowRoots, ...existing], expectedConfigHash: body.expectedConfigHash })
      return sendJson(res, 200, { committed: true, ...result, configHash: snapshot().hash })
    }
    if (path === '/api/projects/unlink') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      if (typeof body.bindingId !== 'string' || typeof body.expectedConfigHash !== 'string' || body.path !== undefined) throw new HttpError(400, 'bindingId and expectedConfigHash are required')
      const result = unlinkBinding(db, body.bindingId, body.expectedConfigHash)
      return sendJson(res, 200, { committed: true, ...result, configHash: snapshot().hash })
    }
    const linksMatch = /^\/api\/projects\/([^/]+)\/links(?:\/([^/]+))?$/.exec(path)
    if (linksMatch) {
      const [, rawId, rawTarget] = linksMatch
      if (rawTarget ? method !== 'DELETE' : method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const project = projectIdSchema.parse(decodeURIComponent(rawId))
      const body = await readJson(req)
      const base = z.strictObject({ expectedConfigHash: configDigest })
      let changes
      let expectedConfigHash
      if (rawTarget) {
        expectedConfigHash = base.parse(body).expectedConfigHash
        changes = [{ sourceKey: project, targetKey: projectIdSchema.parse(decodeURIComponent(rawTarget)) }]
      } else {
        const input = z.union([
          base.extend({ targetId: projectIdSchema }),
          base.extend({ targetIds: z.array(projectIdSchema).min(1).max(10_000), direction: z.enum(['outgoing', 'incoming']).optional() }),
        ]).parse(body)
        expectedConfigHash = input.expectedConfigHash
        changes = 'targetId' in input ? [{ sourceKey: project, targetKey: input.targetId }] :
          [...new Set(input.targetIds)].map((target) => input.direction === 'incoming'
            ? { sourceKey: target, targetKey: project }
            : { sourceKey: project, targetKey: target })
      }
      const result = changeProjectLinks(db, changes, rawTarget ? 'remove' : 'add', expectedConfigHash)
      return sendJson(res, 200, { committed: true, ...result })
    }
    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(path)
    if (projectMatch) {
      if (method !== 'PATCH') throw new HttpError(405, 'Method not allowed')
      const { expectedConfigHash, ...patch } = projectPatch.parse(await readJson(req))
      const id = decodeURIComponent(projectMatch[1])
      const { result: project, configHash, projectionConflicts } = editProject(db, id, patch, expectedConfigHash)
      return sendJson(res, 200, { committed: true, project, configHash, projectionConflicts })
    }
    if (path === '/api/groups') {
      if (method === 'GET') { const snap = snapshot(); return sendJson(res, 200, { groups: snap.config.groups, projects: snap.config.projects, templates: snap.config.templates, scopesTemplates: snap.config.scopes.templates, categories, configHash: snap.hash }) }
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const { name, ...options } = groupPatch.required({ name: true }).parse(await readJson(req))
      const result = group(db, 'create', name, options)
      return sendJson(res, 200, { committed: true, ...result })
    }
    const groupMatch = /^\/api\/groups\/([^/]+)(\/membership)?$/.exec(path)
    if (groupMatch) {
      const id = decodeURIComponent(groupMatch[1]), membership = Boolean(groupMatch[2])
      const body = method === 'GET' ? {} : await readJson(req)
      if (typeof body.expectedConfigHash !== 'string') throw new HttpError(400, 'expectedConfigHash is required')
      if (membership) {
        if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
        if ((body.action !== 'add' && body.action !== 'remove') || typeof body.projectId !== 'string') throw new HttpError(400, 'projectId and action are required')
        const result = group(db, body.action, id, { project: body.projectId, expectedConfigHash: body.expectedConfigHash })
        return sendJson(res, 200, { committed: true, ...result, configHash: snapshot().hash })
      }
      if (method === 'PATCH') {
        const options = groupPatch.parse(body)
        const result = group(db, 'edit', id, options)
        return sendJson(res, 200, { committed: true, ...result })
      }
      if (method === 'DELETE') {
        const result = group(db, 'delete', id, { expectedConfigHash: body.expectedConfigHash })
        return sendJson(res, 200, { committed: true, ...result, configHash: snapshot().hash })
      }
      throw new HttpError(405, 'Method not allowed')
    }
    if (path === '/api/templates') {
      if (method === 'GET') return sendJson(res, 200, { ...templateDirectory(db, snap), categories })
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      const hash = body.expectedConfigHash
      if (typeof hash !== 'string') throw new HttpError(400, 'expectedConfigHash is required')
      let result
      if (body.preset !== undefined || body.presets !== undefined) {
        if (Object.keys(body).some((key) => !['expectedConfigHash', 'preset', 'presets'].includes(key)))
          throw new HttpError(400, 'Specify preset selection or template details')
        if (typeof body.preset === 'string' && body.presets === undefined)
          result = installPresets(db, body.preset, hash)
        else if (body.preset === undefined && Array.isArray(body.presets) && body.presets.every((slug) => typeof slug === 'string'))
          result = installPresets(db, body.presets, hash)
        else throw new HttpError(400, 'Invalid preset selection')
      } else {
        const details = templateDetails(body)
        if (details.name === undefined) throw new HttpError(400, 'name is required')
        result = createTemplate(db, { ...details, name: details.name }, hash)
      }
      return sendJson(res, 200, { committed: true, ...result })
    }
    const templateMatch = /^\/api\/templates\/([^/]+)(\/reference)?$/.exec(path)
    if (templateMatch) {
      const [, id, reference] = templateMatch
      if (reference ? method !== 'POST' : method !== 'PATCH' && method !== 'DELETE')
        throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      const hash = body.expectedConfigHash
      if (typeof hash !== 'string') throw new HttpError(400, 'expectedConfigHash is required')
      let result
      if (reference) {
        const { targetType, targetId, action } = body
        let target: TemplateTarget
        if (targetType === 'global' && targetId === undefined) target = { type: 'global' }
        else if ((targetType === 'group' || targetType === 'project') && typeof targetId === 'string' && targetId)
          target = { type: targetType, key: targetId }
        else throw new HttpError(400, 'Invalid template reference target')
        if (action !== 'attach' && action !== 'detach') throw new HttpError(400, 'Invalid template reference action')
        result = referenceTemplate(db, id, target, action, hash)
      } else if (method === 'PATCH') result = editTemplate(db, id, templateDetails(body), hash)
      else result = deleteTemplate(db, id, hash)
      return sendJson(res, 200, { committed: true, ...result })
    }
    if (path === '/api/search-test') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      return sendJson(res, 200, searchTest(db, snap, machine, url.searchParams))
    }
    if (path === '/api/memories') {
      if (method === 'GET') {
        const query = url.searchParams
        const origin = query.get('origin')
        if (origin !== null && origin !== '' && origin !== 'manual' && origin !== 'auto')
          throw new HttpError(400, 'Invalid origin filter')
        const scopeType = query.get('scopeType')
        const clauses = ["(m.locality='portable' OR (m.locality='machine' AND m.machine_id=?))",
          "(m.scope_type<>'template' OR m.scope_id IN (SELECT value FROM json_each(?)))"]
        const params = [machine.machine_id, JSON.stringify(snap.config.templates.map(({ id }) => id))]
        if (scopeType !== 'template') clauses.push("m.scope_type<>'template'")
        if (origin === 'manual') clauses.push("m.source='manual'")
        else if (origin === 'auto') {
          if (scopeType === 'global' || scopeType === 'template') return sendJson(res, 200, { memories: [], configHash: snap.hash })
          clauses.push("m.source IN ('mcp','heuristic') AND m.scope_type IN ('project','group')")
        }
        const projectId = query.get('projectId')
        if (projectId) {
          const project = snap.config.projects.find((p) => p.id === projectId)
          if (!project) throw new HttpError(404, 'Project not found')
          clauses.push(`((m.scope_type='project' AND m.scope_id=?)
            OR (m.scope_type='group' AND m.scope_id IN (SELECT value FROM json_each(?)))
            OR (m.scope_type='template' AND m.scope_id IN (SELECT value FROM json_each(?))))`)
          params.push(project.id, JSON.stringify(project.groups), JSON.stringify([...effectiveTemplateIds(snap, project)]))
        }
        for (const key of ['scopeType', 'scopeId', 'tier', 'status', 'locality']) {
          const value = query.get(key)
          if (value) { const col = key === 'scopeType' ? 'scope_type' : key === 'scopeId' ? 'scope_id' : key; clauses.push(`m.${col}=?`); params.push(value) }
        }
        const category = query.get('category')
        if (category !== null) {
          clauses.push("m.tier='core'", 'm.category = ?')
          params.push(coreCategory(category))
        }
        const text = (query.get('query') ?? '').trim(), match = text ? buildFtsQuery(text) : ''
        if (text && !match) return sendJson(res, 200, { memories: [], configHash: snap.hash })
        if (match) params.push(match)
        const rows = db.prepare(`SELECT m.* FROM memories m ${match ? 'JOIN memories_fts ON memories_fts.rowid=m.rowid_id' : ''} WHERE ${clauses.join(' AND ')} ${match ? 'AND memories_fts MATCH ?' : ''} ORDER BY m.updated_at DESC,m.id DESC LIMIT 500`).all(...params) as Record<string, any>[]
        const current = machine.machine_id
        const memories: Record<string, any>[] = rows.map((row) => ({ ...row, tags: JSON.parse(row.tags), evidence: [], target: null }))
        // Evidence is expanded only for the current machine; foreign refs never leave the server.
        for (const row of memories) {
          const evidence = JSON.parse(String(row.evidence_json || '[]')) as {turn_id:string}[]
          row.evidence = evidence.flatMap((item) => { const turn = db.prepare(`SELECT t.id,t.session_id,t.turn_index,t.role,t.provenance,t.content,t.tool_summary,t.ts FROM session_turns t JOIN sessions s ON s.id=t.session_id WHERE t.id=? AND s.machine_id=?`).get(item.turn_id, current); return turn ? [turn] : [] })
          row.target = row.supersedes_id ? db.prepare(`SELECT * FROM memories WHERE id=? AND (locality='portable' OR (locality='machine' AND machine_id=?))`).get(row.supersedes_id, current) ?? null : null
        }
        return sendJson(res, 200, { memories, configHash: snap.hash })
      }
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      const scopeType = body.scope_type ?? 'project'
      const scopeId = scopeType === 'global' ? 'global' : body.scope_id ?? body.projectId
      const tier = body.tier ?? (scopeType === 'template' ? 'core' : undefined)
      if (!['project','group','global','template'].includes(scopeType) || typeof scopeId !== 'string' || !scopeId || !['core','episodic'].includes(tier) || typeof body.title !== 'string' || typeof body.content !== 'string') throw new HttpError(400, 'Invalid memory fields')
      const ctx = contextForScope(snap, scopeType, scopeId, body.projectId)
      const result = call(db, ctx, 'memory_save', { scope_type: scopeType, scope_id: scopeId, tier, category: body.category, topic: body.topic, title: body.title, content: body.content, summary: body.summary, tags: Array.isArray(body.tags) ? body.tags : undefined, locality: body.locality ?? 'portable' }, true)
      sync(db)
      return sendJson(res, 200, { committed: true, memory: result, projectionConflicts: projectionConflicts(db) })
    }
    const copyMatch = /^\/api\/memories\/([^/]+)\/copy-locality$/.exec(path)
    if (copyMatch) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req), ctx = memoryContext(db, snap, copyMatch[1], machine.machine_id)
      if (body.targetLocality !== 'portable' && body.targetLocality !== 'machine') throw new HttpError(400, 'Invalid targetLocality')
      const result = call(db, ctx, 'memory_update', { id: copyMatch[1], locality: body.targetLocality, archiveOriginal: body.archiveOriginal === true, expectedVersion: body.expectedVersion }, true)
      sync(db)
      return sendJson(res, 200, { committed: true, memory: result, projectionConflicts: projectionConflicts(db) })
    }
    const moveMatch = /^\/api\/memories\/([^/]+)\/move-scope$/.exec(path)
    if (moveMatch) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      if (!['project','group','global','template'].includes(body.scope_type) || typeof body.scope_id !== 'string' || !body.scope_id) throw new HttpError(400, 'scope_type and scope_id are required')
      const ctx = memoryContext(db, snap, moveMatch[1], machine.machine_id)
      const result = call(db, ctx, 'memory_update', { id: moveMatch[1], category: body.category, scope_type: body.scope_type, scope_id: body.scope_id, expectedVersion: body.expectedVersion }, true)
      sync(db)
      return sendJson(res, 200, { committed: true, memory: result, projectionConflicts: projectionConflicts(db) })
    }
    const memoryMatch = /^\/api\/memories\/([^/]+)$/.exec(path)
    if (memoryMatch) {
      const id = memoryMatch[1], ctx = memoryContext(db, snap, id, machine.machine_id)
      if (method === 'GET') {
        const row = db.prepare(`SELECT m.* FROM memories m WHERE m.id=? AND (m.locality='portable' OR (m.locality='machine' AND m.machine_id=?))`).get(id, machine.machine_id) as Record<string, any> | undefined
        if (!row) throw new HttpError(404, 'Memory not found')
        const current = machine.machine_id
        const evidence = JSON.parse(String(row.evidence_json || '[]')) as {turn_id:string}[]
        row.tags = JSON.parse(row.tags)
        row.evidence = evidence.flatMap((item) => { const turn = db.prepare(`SELECT t.id,t.session_id,t.turn_index,t.role,t.provenance,t.content,t.tool_summary,t.ts FROM session_turns t JOIN sessions s ON s.id=t.session_id WHERE t.id=? AND s.machine_id=?`).get(item.turn_id, current); return turn ? [turn] : [] })
        row.chain = []
        let cursor: string | null | undefined = row.supersedes_id
        for (let depth = 0; cursor && depth < 20; depth++) { const item = db.prepare(`SELECT * FROM memories WHERE id=? AND (locality='portable' OR (locality='machine' AND machine_id=?))`).get(cursor, current) as any; if (!item) break; row.chain.push(item); cursor = item.supersedes_id }
        return sendJson(res, 200, { memory: row })
      }
      if (method === 'PATCH' || method === 'DELETE') {
        const body = await readJson(req), existing = db.prepare("SELECT locality,version FROM memories WHERE id=? AND (locality='portable' OR (locality='machine' AND machine_id=?))").get(id, machine.machine_id) as {locality:string;version:number}|undefined
        if (!existing) throw new HttpError(404, 'Memory not found')
        if (method === 'DELETE') {
          if (body.expectedVersion !== undefined && body.expectedVersion !== existing.version) throw Object.assign(Error('memory conflict: version changed'), { code: 'CONFLICT' })
          const result = call(db, ctx, 'memory_update', { id, status: 'archived', expectedVersion: body.expectedVersion }, true); sync(db)
          return sendJson(res, 200, { committed: true, memory: result, projectionConflicts: projectionConflicts(db) })
        }
        if (body.locality !== undefined && body.locality !== existing.locality) throw new HttpError(400, 'Use copy-locality to change locality')
        if (body.expectedVersion !== undefined && body.expectedVersion !== existing.version) throw Object.assign(Error('memory conflict: version changed'), { code: 'CONFLICT' })
        const args: Record<string, any> = { id, expectedVersion: body.expectedVersion }
        for (const key of ['title','content','summary','category','topic']) if (body[key] !== undefined) args[key] = body[key]
        if (body.tags !== undefined) args.tags = body.tags
        const result = call(db, ctx, 'memory_update', args, true); sync(db)
        return sendJson(res, 200, { committed: true, memory: result, projectionConflicts: projectionConflicts(db) })
      }
      throw new HttpError(405, 'Method not allowed')
    }
    if (path === '/api/memory-taxonomy') {
      if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const input = method === 'POST' ? await readJson(req) : Object.fromEntries(url.searchParams)
      const fields = z.object({
        scopeType: z.enum(['project', 'group', 'template', 'global']), scopeId: z.string(),
        category: z.string(), locality: z.enum(['portable', 'machine']).default('portable'),
        topic: z.string().nullish(), replacesId: z.string().default(''), title: z.string().optional(), content: z.string().optional(),
      }).safeParse(input)
      if (!fields.success) throw new HttpError(400, 'Invalid projection target fields')
      const { scopeType, scopeId, locality, replacesId, title, content } = fields.data
      contextForScope(snap, scopeType, scopeId)
      const category = coreCategory(fields.data.category)
      const rows = db.prepare(`SELECT DISTINCT topic FROM memories
        WHERE scope_type=? AND scope_id=? AND status='active' AND tier='core' AND topic IS NOT NULL
          AND (locality='portable' OR (locality='machine' AND machine_id=?))`).all(scopeType, scopeId, machine.machine_id) as { topic: string }[]
      const topics = rows.map(({ topic }) => topic).sort((a, b) => a.localeCompare(b, 'zh-CN'))
      let topic: string | null
      try {
        const normalized = normalizeTopic(fields.data.topic)
        topic = normalized ? normalizeTopic(redact(normalized)) : null
      } catch (error) {
        return sendJson(res, 200, { topics, issue: redact(error instanceof Error ? error.message : String(error)), paths: [] })
      }
      const draft = method === 'POST' ? { title: redact(title ?? ''), content: redact(content ?? '') } : undefined
      const paths = draft && content !== undefined ? projectionTargetPaths(db, snap, scopeType, scopeId, { category, topic, locality }, replacesId,
        { machineId: machine.machine_id, draft, includeDirectory: true }) : []
      return sendJson(res, 200, { topics, paths, topic_warning: diagnoseTopic(topic) })
    }
    if (path === '/api/projection-preview') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const projectId = url.searchParams.get('projectId'), groupId = url.searchParams.get('groupId')
      if (Boolean(projectId) === Boolean(groupId)) throw new HttpError(400, 'Specify exactly one of projectId or groupId')
      const project = snap.config.projects.find((p) => p.id === projectId)
      const group = snap.config.groups.find((g) => g.id === groupId)
      const ctx = project ? { snap, project } : group ? { snap, group } : undefined
      if (!ctx) throw new HttpError(404, projectId ? 'Project not found' : 'Group not found')
      const files = buildDocuments(db, ctx, machineSnapshot(machine), { purpose: 'projection' })
      const root = project?.bindings.find(({ git_mode }) => git_mode !== 'mcp-only')?.projection_dir ?? '.memory'
      return sendJson(res, 200, { root, scopeLabel: (project ?? group)?.name, files })
    }
    if (path === '/api/candidates') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const candidates = listAllCandidates(db, snap, machine.machine_id)
      return sendJson(res, 200, { candidates, configHash: snap.hash })
    }
    const candidateMatch = /^\/api\/candidates\/([^/]+)\/review$/.exec(path)
    if (candidateMatch) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      if (body.action !== 'approve' && body.action !== 'reject') throw new HttpError(400, 'action must be approve or reject')
      const id = candidateMatch[1], row = db.prepare("SELECT scope_type,scope_id FROM memories WHERE id=? AND (locality='portable' OR (locality='machine' AND machine_id=?))").get(id, machine.machine_id) as {scope_type:string;scope_id:string}|undefined
      if (!row) throw new HttpError(404, 'Candidate not found')
      const ctx = contextForScope(snap, row.scope_type, row.scope_id)
      const args: Record<string, any> = { id, action: body.action, locality: body.locality, expectedVersion: body.expectedVersion }
      if (body.action === 'approve') {
        for (const key of ['scope_type', 'scope_id', 'category', 'topic']) if (body[key] !== undefined) args[key] = body[key]
      }
      const result = call(db, ctx, 'memory_review', args, true)
      if (body.action === 'approve') sync(db)
      return sendJson(res, 200, { committed: true, candidate: result, projectionConflicts: body.action === 'approve' ? projectionConflicts(db) : [] })
    }
    if (path === '/api/sessions') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const projectId = url.searchParams.get('projectId')
      if (projectId && !snap.config.projects.some((p) => p.id === projectId)) throw new HttpError(404, 'Project not found')
      const sessions = projectId ? db.prepare('SELECT * FROM sessions WHERE machine_id=? AND project_id=? ORDER BY last_event_at DESC').all(machine.machine_id, projectId)
        : db.prepare('SELECT * FROM sessions WHERE machine_id=? ORDER BY last_event_at DESC').all(machine.machine_id)
      return sendJson(res, 200, { sessions })
    }
    const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path)
    if (sessionMatch) {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const session = db.prepare('SELECT * FROM sessions WHERE id=? AND machine_id=?').get(sessionMatch[1], machine.machine_id) as any
      if (!session) throw new HttpError(404, 'Session not found')
      const turns = db.prepare('SELECT id,generation,turn_index,role,provenance,content,tool_summary,ts FROM session_turns WHERE session_id=? ORDER BY turn_index,generation').all(session.id)
      const summary = db.prepare("SELECT * FROM memories WHERE scope_type='project' AND scope_id=? AND source_session_id=? AND memory_kind='session_summary' AND locality='machine' AND machine_id=? AND status='active'").get(session.project_id, session.id, machine.machine_id) ?? null
      return sendJson(res, 200, { session, turns, summary })
    }
    if (path === '/api/clients') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const agentId = url.searchParams.get('agentId')
      if (agentId !== null && !isAgentId(agentId)) throw new HttpError(404, 'Agent not found')
      const state = clientState(snap)
      if (agentId) state.backups = listClientBackups(agentId)
      const clients = state.agents.flatMap(({ id }) => {
        try { return inspectClients({ agents: id }, snap, db) }
        catch { return [] } // A non-editable client config must not hide the detection list.
      })
      return sendJson(res, 200, { ...state, clients,
        instructionSnippet: instructionSnippetFor(snap.config.integration.instruction_language),
        projectInstructionPreview: projectInstructionPreview(db, snap, machine) })
    }
    if (path === '/api/clients/mode') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const { mode, expectedConfigHash } = clientBody(clientMode, await readJson(req))
      const result = setInstructionMode(db, mode, expectedConfigHash)
      return sendJson(res, 200, { committed: true, ...result, ...clientState(snapshot()) })
    }
    if (path === '/api/clients/language') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const { language, expectedConfigHash } = clientBody(clientLanguage, await readJson(req))
      const result = setInstructionLanguage(db, language, expectedConfigHash)
      const latestSnap = snapshot()
      return sendJson(res, 200, { committed: true, ...result, ...clientState(latestSnap),
        instructionSnippet: instructionSnippetFor(latestSnap.config.integration.instruction_language),
        projectInstructionPreview: projectInstructionPreview(db, latestSnap, machine) })
    }
    if (path === '/api/clients/rollback' || path === '/api/clients/project-instructions') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      const result = path.endsWith('/rollback')
        ? rollbackClientBackup(clientBody(clientRollback, body).backupId, snap)
        : configureClientInstructions('project', clientBody(projectInstructions, body), snap, db)
      return sendJson(res, 200, { committed: true, ...result, ...clientState(snapshot()) })
    }
    if (path === '/api/clients/vscode/copilot-hook') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      clientBody(z.strictObject({}), await readJson(req))
      const result = installCopilotHook()
      return sendJson(res, 200, { committed: true, ...result, ...clientState(snapshot()) })
    }
    const clientMatch = /^\/api\/clients\/([^/]+)\/(install|uninstall|instructions)$/.exec(path)
    if (clientMatch) {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const [, id, action] = clientMatch
      if (!isAgentId(id)) throw new HttpError(404, 'Agent not found')
      const body = await readJson(req)
      let result
      if (action === 'install') {
        const { instructionsMode, bindingIds, experimentalHooks, copilotHooks } = clientBody(clientInstall, body)
        const usesProjects = instructionsMode === 'project' || instructionsMode === 'both'
        if (usesProjects ? !bindingIds?.length : bindingIds?.length)
          throw new HttpError(400, 'Select linked bindings only for project instructions')
        result = setupClients({ agents: id, instructions: instructionsMode, bindingIds, experimentalHooks, copilotHooks }, snap, db)
      } else if (action === 'uninstall') {
        result = setupClients({ agents: id, uninstall: true, ...clientBody(clientUninstall, body) }, snap)
      } else {
        result = configureClientInstructions(id, clientBody(clientInstructions, body), snap, db)
      }
      return sendJson(res, 200, { committed: true, ...result, ...clientState(snapshot()) })
    }
    if (path === '/api/config') {
      if (method === 'GET') return sendJson(res, 200, configOut(snap))
      if (method !== 'PATCH') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      if (typeof body.expectedConfigHash !== 'string') throw new HttpError(400, 'expectedConfigHash is required')
      const { expectedConfigHash, ...patch } = body
      const result = updateConfig(db, patch, expectedConfigHash)
      if (patch.maintenance) scheduleTick(db)
      return sendJson(res, 200, { committed: true, ...configOut(), projectionConflicts: result.projectionConflicts,
        ...('mode' in result ? { backupId: result.backupId, modifiedFiles: result.modifiedFiles, warnings: result.warnings } : {}) })
    }
    if (path === '/api/machine') {
      if (method !== 'PATCH') throw new HttpError(405, 'Method not allowed')
      const body = await readJson(req)
      if (typeof body.label !== 'string' || typeof body.expectedMachineHash !== 'string') throw new HttpError(400, 'label and expectedMachineHash are required')
      const updated = setMachineLabel(body.label, body.expectedMachineHash)
      transaction(db, () => registerMachine(db, loadMachine()))
      sync(db)
      return sendJson(res, 200, { committed: true, machine: updated, projectionConflicts: projectionConflicts(db) })
    }
    if (path.startsWith('/api/maintenance/')) {
      const route = advisoryRoute.exec(path)
      const body = mutation ? await readJson(req, route ? 16 * 1024 : MAX_BODY) : {}
      if (route) {
        const result = await advisoryApi(advisory, route, method, body, url.searchParams)
        return sendJson(res, route[2] === 'start' || route[2] === 'follow-up' ? 202 : 200, result)
      }
      if (!authEnabled && method === 'POST' && body.advisoryRef !== undefined && /^\/api\/maintenance\/proposals\/[^/]+\/resolve$/.test(path))
        authenticate(req, true)
      const result = maintenanceApi(db, path, method, body, url.searchParams, advisory, allowRoots)
      if (mutation && /\/(?:resolve|ignore-all|batch-safe)$/.test(path)) advisory.reconcile()
      return sendJson(res, 200, result)
    }
    if (path.startsWith('/api/import/')) {
      const body = mutation ? await readJson(req) : {}
      return sendJson(res, 200, await importApi(db, path, method, body, allowRoots, url.searchParams))
    }
    if (path === '/api/import') {
      if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
      const parsed = importBody.safeParse(await readJson(req))
      if (!parsed.success) throw new HttpError(400, 'Invalid workspace import request')
      const { bundle, dryRun, ...options } = parsed.data
      if (!dryRun && !options.expectedPlanHash) throw new HttpError(400, 'expectedPlanHash is required to apply')
      const result = dryRun ? planWorkspaceImportFromHome(bundle, options) : applyWorkspaceImport(bundle, options, db)
      return sendJson(res, 200, result)
    }
    if (path === '/api/export') {
      if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
      if (url.searchParams.size !== 1 || url.searchParams.get('scope') !== 'workspace')
        throw new HttpError(400, 'Use scope=workspace only')
      const filename = 'ghostmem-workspace-v1.json'
      const data = Buffer.from(serializeWorkspace(db, snap))
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="${filename}"`, 'Content-Length': data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
      return res.end(data)
    }
    throw new HttpError(404, 'Not found')
  }
  const server = createServer(async (req, res) => {
    try {
      const hosts = allowedHosts()
      if (lifecycle && req.url === '/api/health' && req.socket.localAddress === boundAddress &&
          (boundAddress === '127.0.0.1' || boundAddress === '::ffff:127.0.0.1')) hosts.add(probeHost())
      const { host, target } = checkedHost(req, hosts)
      const reqOrigin = origin(host)
      const url = new URL(target, reqOrigin), path = url.pathname
      if (path === '/api/health') return health(req, res)
      const mutation = req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE'
      if ((mutation || ((path === '/api/search-test' || path.startsWith('/api/maintenance/')) && req.headers.origin !== undefined)) && req.headers.origin !== reqOrigin)
        throw new HttpError(403, 'Invalid Origin')
      if (mutation && req.headers['content-type']?.trim().toLowerCase() !== 'application/json')
        throw new HttpError(415, 'Content-Type must be application/json')
      if (path.startsWith('/api/')) {
        await api(req, url, path, res)
        return
      }
      const asset = assets.get(path)
      if (!asset) throw new HttpError(404, 'Not found')
      if (req.method !== 'GET') throw new HttpError(405, 'Method not allowed')
      const data = readFileSync(join(assetDir, asset[0]))
      res.writeHead(200, { 'Content-Type': asset[1], 'Content-Length': data.length, 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' })
      res.end(data)
    } catch (error) {
      commonHeaders(res, true)
      if (!res.headersSent) {
        if ((error as { code?: string })?.code === 'ERR_HTTP_HEADERS_SENT') return
        sendError(res, error)
      }
    }
  })
  let loopback: Server | undefined
  let closing: Promise<void> | undefined
  const close = () => closing ??= (async () => {
    const servers = loopback ? [server, loopback] : [server]
    const drain = lifecycle ? setTimeout(() => servers.forEach((s) => s.closeAllConnections()), 4000) : undefined
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => {
      s.close(() => resolve())
      if (lifecycle) s.closeIdleConnections()
    })))
    clearTimeout(drain)
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
    try { await advisory.shutdown() } finally {
      db.close()
      lifecycle?.close(instanceId)
    }
  })()
  function shutdown() {
    void close().then(() => process.exit(0), (error) => {
      process.stderr.write(`${redact(String(error))}\n`)
      process.exit(1)
    })
  }
  const launch = await (async () => {
    try {
      await listen(server, portInput, bindHost)
      const address = server.address()
      if (!address || typeof address === 'string') throw Error('UI did not bind a TCP port')
      actualPort = address.port
      boundAddress = address.address
      if (lifecycle && !['127.0.0.1', '0.0.0.0', '::', '::ffff:127.0.0.1'].includes(boundAddress)) {
        // A specific interface can serve the UI while loopback exposes only the health probe.
        loopback = createServer((req, res) => {
          try {
            const { target } = checkedHost(req, new Set([probeHost()]))
            if (target !== '/api/health') throw new HttpError(404, 'Not found')
            health(req, res)
          } catch (error) { sendError(res, error) }
        })
        await listen(loopback, actualPort, '127.0.0.1')
      }
      const urls = [`${origin()}/`, ...(wildcard ? lanIps().map((ip) => `http://${ip}:${actualPort}/`) : [])]
      const launchUrl = authEnabled ? `${urls[0]}#token=${bootstrapToken}` : urls[0]
      process.on('SIGINT', shutdown)
      process.on('SIGTERM', shutdown)
      lifecycle?.ready({ instanceId, pid: process.pid, host: hostOption, port: actualPort, authDisabled: !authEnabled,
        allowRoots, urls, startedAt: new Date().toISOString() }, launchUrl)
      if (process.env.NODE_ENV !== 'test') void detectAgents(snapshot()).catch(() => {})
      return launchUrl
    } catch (error) {
      await close()
      throw error
    }
  })()
  process.stdout.write(`GhostMem UI: ${lifecycle?.background ? `${origin()}/` : launch}\n`)
  if (!authEnabled) {
    process.stderr.write('Warning: GhostMem UI authentication is disabled (--no-auth). Only use on trusted machines/networks.\n')
  }
  if (wildcard) {
    process.stderr.write(`Warning: GhostMem UI is listening on ${bindHost} (all interfaces). Only use on trusted networks.\n`)
    for (const ip of lanIps()) process.stdout.write(`GhostMem UI (LAN): http://${ip}:${actualPort}/${authEnabled && !lifecycle?.background ? `#token=${bootstrapToken}` : ''}\n`)
  }
  if (options.open !== false) {
    try {
      const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open'
      const args = process.platform === 'win32' ? ['/c', 'start', '', launch] : [launch]
      const child = spawn(command, args, { stdio: 'ignore', detached: true })
      child.on('error', () => { /* browser launch is optional */ })
      child.unref()
    } catch { /* browser launch is optional */ }
  }
  return { server, port: actualPort, url: origin(), launch, close }
}
