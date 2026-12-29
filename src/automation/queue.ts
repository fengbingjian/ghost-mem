import { statSync } from 'node:fs'
import { AgentError, AgentRunner, agentProviders, resolveAgentExecutable, type AgentProvider, type AgentExecutionMode } from '../agent/index.js'
import { supportsMode } from '../agent/adapters.js'
import type { ConfigSnapshot } from '../config.js'
import type { DB } from '../db.js'
import { loadMachine, registerMachine } from '../machine.js'
import { now, uuid } from '../util.js'

const AGENT_CACHE_TTL_MS = 5 * 60 * 1000
type ProviderStatus = { provider: AgentProvider; available: boolean; reason?: string; version?: string }
const probeCache = new Map<string, { value: ProviderStatus; expires: number }>()
const probeInFlight = new Map<string, Promise<ProviderStatus>>()

export type Run = {
  id: string
  kind: 'import' | 'maintenance'
  trigger: 'manual' | 'scheduled'
  machine_id: string
  provider: AgentProvider
  model: string
  timeout_seconds: number
  started_at: string
  input_json: string
  checkpoint_json: string
  coverage_json: string
  lease_owner: string
  lease_generation: number
}

function probeKey(provider: AgentProvider, mode: AgentExecutionMode, executable: string, env: NodeJS.ProcessEnv) {
  let meta = ''
  try {
    const st = statSync(executable)
    meta = `${st.mtimeMs}:${st.size}:${st.mode}`
  } catch { /* fallback to path only */ }
  return [provider, mode, executable, meta, env.PATH ?? env.Path ?? '', env.HOME ?? ''].join('\0')
}

async function probeProvider(provider: AgentProvider, runner: AgentRunner, env: NodeJS.ProcessEnv,
  mode: AgentExecutionMode, useCache: boolean, refresh: boolean, model: string): Promise<ProviderStatus> {
  if (!supportsMode(provider, mode, runner.platform)) return { provider, available: false, reason: 'unsafe_provider' }
  const executable = resolveAgentExecutable(provider, env)
  if (!executable) return { provider, available: false, reason: 'agent_unavailable' }
  const key = probeKey(provider, mode, executable, env) + '\0' + model + '\0' + runner.platform
  const ts = Date.now()
  if (useCache && !refresh) {
    const cached = probeCache.get(key)
    if (cached && cached.expires > ts) return cached.value
  }
  const existing = useCache && !refresh ? probeInFlight.get(key) : undefined
  if (existing) return existing
  const promise = (async (): Promise<ProviderStatus> => {
    try {
      const cap = await runner.capabilities(provider, mode, model)
      const value: ProviderStatus = { provider, available: true, version: cap.version }
      if (useCache) probeCache.set(key, { value, expires: Date.now() + AGENT_CACHE_TTL_MS })
      return value
    } catch (error) {
      const value: ProviderStatus = { provider, available: false, reason: error instanceof AgentError ? error.code : 'unavailable' }
      if (useCache) probeCache.set(key, { value, expires: Date.now() + Math.min(AGENT_CACHE_TTL_MS, 60_000) })
      return value
    }
  })()
  if (useCache) {
    probeInFlight.set(key, promise)
    void promise.finally(() => { if (probeInFlight.get(key) === promise) probeInFlight.delete(key) })
  }
  return promise
}

export function clearAgentProbeCache() {
  probeCache.clear()
  probeInFlight.clear()
}

export async function detectAgents(snap: ConfigSnapshot, options: { mode?: AgentExecutionMode; refresh?: boolean; env?: NodeJS.ProcessEnv; useCache?: boolean; platform?: NodeJS.Platform } = {}) {
  const env = options.env ?? process.env
  const useCache = options.useCache ?? (env.NODE_ENV !== 'test')
  const refresh = options.refresh === true
  const runner = new AgentRunner({ env, platform: options.platform })
  const model = options.mode === 'advisory-readonly' ? snap.config.background_agent.model : ''
  const providers = await Promise.all(agentProviders.map(provider => probeProvider(provider, runner, env, options.mode ?? 'stdin', useCache, refresh, model)))
  const selection = snap.config.background_agent.provider
  const current = providers.find(item => item.available && (selection === 'auto' || item.provider === selection))
  return { providers, current: current?.provider ?? null, selection }
}

export function enqueueInTx(db: DB, snap: ConfigSnapshot, kind: Run['kind'], input: unknown,
  provider: AgentProvider, trigger: 'manual' | 'scheduled' = 'manual') {
  if (!db.isTransaction) throw Error('Automation enqueue requires a transaction')
  const machine = loadMachine()
  registerMachine(db, machine)
  const id = uuid()
  const { model, timeout_seconds } = snap.config.background_agent
  db.prepare(`INSERT INTO automation_runs (id,kind,trigger,status,machine_id,provider,model,timeout_seconds,
    config_hash,input_json,created_at) VALUES (?,?,?,'queued',?,?,?,?,?,?,?)`).run(
    id, kind, trigger, machine.machine_id, provider, model, timeout_seconds, snap.hash, JSON.stringify(input), now())
  return id
}

export function cancelRunInTx(db: DB, id: string) {
  if (!db.isTransaction) throw Error('Automation cancellation requires a transaction')
  const result = db.prepare(`UPDATE automation_runs SET cancel_requested=1,version=version+1,
    status=CASE WHEN status='queued' THEN 'canceled' ELSE status END,
    finished_at=CASE WHEN status='queued' THEN ? ELSE finished_at END
    WHERE id=? AND machine_id=? AND status IN ('queued','running')`).run(now(), id, loadMachine().machine_id)
  if (!result.changes) conflict('Automation run has ended')
}

export function conflict(message = 'Import session or proposal changed'): never {
  throw Object.assign(Error(message), { code: 'CONFLICT' })
}
