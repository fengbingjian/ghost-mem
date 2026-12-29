import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { defaultModel } from '../../agent/adapters.js'
import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { AgentError, AgentRunner } from '../../agent/index.js'
import { reapOrphanRuns } from '../../agent/runner.js'
import { detectAgents } from '../../automation/queue.js'
import type { DB } from '../../db.js'
import { loadMachine } from '../../machine.js'
import { hash, home } from '../../util.js'
import { AdvisoryError, authorize, context } from './context.js'
import { draft, prompt, report, stale, type Report } from './protocol.js'
import { active, directory, sessionKey, Store, turnLimit, type Identity, type Job, type Manifest } from './store.js'

export type Selection = { bindingId: string; sessionGeneration: number; expectedTurn: number }
export type Start = { bindingId: string; expectedVersion: number; expectedConfigHash: string; requestId: string; question?: string }
type Work = { key: string; job: Job; generation: number; question: string; configHash: string; followUp: boolean; controller: AbortController }
const source = z.strictObject({ bindingId: z.uuidv7(), sessionGeneration: z.int().positive(), turn: z.int().positive(),
  jobId: z.uuid(), proposalVersion: z.int().positive(), provider: z.enum(['pi', 'claude', 'opencode']), model: z.string().max(200) })
const conflict = () => new AdvisoryError(409, 'Advisory state changed or action unavailable')
const summary = (m?: Manifest) => ({ sessionGeneration: m?.generation ?? 1, turns: m?.turns ?? 0, maxTurns: turnLimit,
  reusable: m?.nativeState === 'ready' && m.turns < turnLimit, busy: m?.jobs.some(active) ?? false })
const publicJob = (m: Manifest, job: Job) => ({ jobId: job.jobId, status: job.status, sessionGeneration: m.generation,
  turn: job.turn, provider: m.provider, bindingId: m.bindingId, ...(job.error && { error: job.error }) })

export class AdvisoryManager {
  private readonly store: Store
  private readonly runner = new AgentRunner()
  private readonly queue: Work[] = []
  private current?: Work
  private worker?: Promise<void>
  private closing = false
  private readonly timer: NodeJS.Timeout
  private readonly cancellation: NodeJS.Timeout

  constructor(private db: DB, private roots: string[]) {
    reapOrphanRuns(join(realpathSync(home), 'agent-runs'))
    this.store = new Store(db)
    this.store.collect()
    this.timer = setInterval(() => this.reconcile(), 30000)
    this.timer.unref()
    this.cancellation = setInterval(() => {
      const work = this.current
      if (!work) return
      try {
        const m = this.store.load(work.key)
        if (!m || m.jobs.find(job => job.jobId === work.job.jobId)?.cancelRequested) work.controller.abort()
      } catch { work.controller.abort() }
    }, 500)
    this.cancellation.unref()
  }

  private async inspect(id: string) {
    const initial = context(this.db, this.roots, id)
    const capabilities = await detectAgents(initial.snap, { mode: 'advisory-readonly', useCache: true })
    const ctx = context(this.db, this.roots, id)
    if (initial.snap.hash !== ctx.snap.hash) throw conflict()
    const provider = capabilities.current
    const model = ctx.snap.config.background_agent.model || (provider ? defaultModel(provider, process.env) : '')
    const identity = (bindingId: string): Identity => ({ runId: ctx.item.run_id, bindingId, provider: provider!, model })
    return { ctx, capabilities, identity, provider, model }
  }

  async options(id: string) {
    const { ctx, capabilities, provider, model, identity } = await this.inspect(id)
    const bindings = ctx.candidates.map(binding => ({ ...binding,
      session: summary(provider ? this.store.load(sessionKey(identity(binding.bindingId))) : undefined) }))
    return { proposalId: id, version: ctx.item.version, configHash: ctx.snap.hash, bindings, provider, model,
      providers: capabilities.providers, available: Boolean(provider && bindings.length),
      unavailableReason: !bindings.length ? 'no_binding' : !provider ? 'agent_unavailable' : null,
      requiresSelection: bindings.length > 1 || ctx.item.targets[0].scope_type === 'global', scopeNotice: ctx.item.targets[0].scope_type === 'global' ? 'Only the selected repository is investigated.' : null }
  }

  private async selected(id: string, bindingId?: string, jobId?: string) {
    const { ctx, provider, model, identity } = await this.inspect(id)
    if (!bindingId && (ctx.candidates.length > 1 || ctx.item.targets[0].scope_type === 'global') && !jobId) throw new AdvisoryError(400, 'Select a binding')
    const match = jobId && !bindingId ? ctx.candidates.find(binding =>
      this.store.load(sessionKey(identity(binding.bindingId)))?.jobs.some(job => job.jobId === jobId && job.proposalId === id)) : undefined
    if (jobId && !bindingId && !match) throw new AdvisoryError(404, 'Job unavailable')
    const binding = authorize(ctx, bindingId ?? match?.bindingId ?? ctx.candidates[0]?.bindingId ?? '')
    const key = sessionKey(identity(binding.bindingId))
    const m = provider ? this.store.load(key) : undefined
    if (m && hash(binding.path) !== m.pathHash) throw conflict()
    const jobs = m?.jobs.filter(job => job.proposalId === id) ?? []
    const job = jobId ? jobs.find(job => job.jobId === jobId) : jobs.at(-1)
    if (jobId && !job) throw new AdvisoryError(404, 'Job unavailable')
    const history = m ? this.store.history(key, id).filter(turn => jobs.some(job => job.jobId === turn.jobId && job.status === 'completed')) : []
    const latest = history.at(-1)
    const outdated = Boolean(latest && (latest.version !== ctx.item.version || stale(binding.path, latest.report, binding.projectionDir, true)))
    const prefill = latest && !outdated ? draft(ctx.item, latest.report) : undefined
    return { ctx, key, m, binding, provider, model, job, history, latest, outdated, prefill }
  }

  async status(id: string, bindingId?: string, jobId?: string) {
    const { ctx, m, binding, provider, model, job, history, latest, outdated, prefill } = await this.selected(id, bindingId, jobId)
    const session = summary(m)
    return { proposalId: id, version: ctx.item.version, binding, provider, model, ...session,
      job: job && m ? publicJob(m, job) : null, latest: latest ?? null, history, stale: outdated,
      canPrefill: Boolean(prefill && !session.busy), canFollowUp: Boolean(latest && session.reusable && !session.busy && !outdated),
      canReset: Boolean(m && !session.busy) }
  }

  async start(id: string, input: Start, follow?: Selection) {
    const { ctx, provider, identity } = await this.inspect(id)
    const binding = authorize(ctx, input.bindingId)
    if (ctx.item.version !== input.expectedVersion || ctx.snap.hash !== input.expectedConfigHash) throw conflict()
    if (!provider || this.closing) throw new AdvisoryError(503, 'No advisory provider available')
    this.store.collect()
    const info = identity(binding.bindingId)
    const key = sessionKey(info)
    return this.store.lock(key, follow?.sessionGeneration ?? 0, () => {
      const now = Date.now()
      const m: Manifest = this.store.load(key) ?? { ...info, machineId: loadMachine().machine_id, pathHash: hash(binding.path),
        generation: 1, createdAt: now, lastUsedAt: now, turns: 0, nativeState: 'empty', jobs: [] }
      const existing = m.jobs.find(job => job.requestId === input.requestId)
      if (existing) {
        if (existing.proposalId !== id || existing.version !== input.expectedVersion) throw conflict()
        return publicJob(m, existing)
      }
      if (this.queue.length >= 5) throw new AdvisoryError(429, 'Advisory queue is full')
      const pending = m.jobs.filter(active)
      if (m.pathHash !== hash(binding.path) || m.nativeState === 'invalid' ||
        (m.nativeState === 'ready' && (!m.model || m.effectiveModel !== m.model)) || m.turns + pending.length >= turnLimit ||
        pending.some(job => job.owner !== this.store.owner || job.proposalId === id)) throw conflict()
      if (follow) {
        const latest = this.store.history(key, id).at(-1)
        if (pending.length || !latest || latest.version !== ctx.item.version || m.nativeState !== 'ready' ||
          m.generation !== follow.sessionGeneration || m.turns !== follow.expectedTurn || stale(binding.path, latest.report, binding.projectionDir)) throw conflict()
      }
      const job: Job = { jobId: randomUUID(), proposalId: id, requestId: input.requestId, status: 'queued',
        version: input.expectedVersion, turn: m.turns + pending.length + 1, pid: process.pid, owner: this.store.owner }
      m.jobs.push(job)
      this.store.save(key, m)
      this.queue.push({ key, job, generation: m.generation, question: input.question ?? '', configHash: ctx.snap.hash,
        followUp: Boolean(follow), controller: new AbortController() })
      this.worker ??= this.drain().catch(() => { this.worker = undefined })
      return publicJob(m, job)
    })
  }

  private async drain() {
    await new Promise<void>(resolve => setImmediate(resolve))
    try {
      while (this.queue.length) {
        this.current = this.queue.shift()!
        try { await this.execute(this.current) }
        catch {
          try { await this.background(this.current, (_, job) => { job.status = 'interrupted' }) }
          catch { this.store.abandon(this.current.job.jobId) }
        }
      }
    } finally { this.current = undefined; this.worker = undefined }
  }

  private async background<T>(work: Work, change: (m: Manifest, job: Job) => T) {
    for (let attempt = 0; ; attempt++) {
      try { return this.update(work, change) }
      catch (error) {
        if (!(error instanceof AdvisoryError) || error.status !== 409 || attempt >= 8) throw error
        await delay(Math.min(250, 10 * 2 ** attempt))
      }
    }
  }

  private update<T>(work: Work, change: (m: Manifest, job: Job) => T) {
    return this.store.lock(work.key, work.generation, () => {
      const m = this.store.load(work.key)
      const job = m?.jobs.find(job => job.jobId === work.job.jobId)
      if (!m || m.generation !== work.generation || !job || !active(job) || job.owner !== this.store.owner) throw conflict()
      const result = change(m, job)
      try { this.store.save(work.key, m) }
      catch (error) {
        if (typeof result === 'function') result()
        throw error
      }
      return result
    })
  }

  private verify(work: Work, m: Manifest) {
    const ctx = context(this.db, this.roots, work.job.proposalId)
    const binding = authorize(ctx, m.bindingId)
    const model = ctx.snap.config.background_agent.model || defaultModel(m.provider, process.env)
    if (model !== m.model || ctx.snap.hash !== work.configHash || ctx.item.version !== work.job.version || hash(binding.path) !== m.pathHash ||
      ctx.item.run_id !== m.runId || m.nativeState === 'invalid') throw conflict()
    return { ctx, binding }
  }

  private async execute(work: Work) {
    const signal = work.controller.signal
    try {
      const m = await this.background(work, (m, job) => {
        if (job.cancelRequested) work.controller.abort()
        signal.throwIfAborted()
        job.status = 'running'
        job.turn = ++m.turns
        return m
      })
      const { ctx, binding } = this.verify(work, m)
      let result: Report | undefined
      let commit: (() => () => void) | undefined
      const output = await this.runner.run({ protocol: 'advisory', mode: 'advisory-readonly', provider: m.provider, model: m.model,
        runId: work.job.jobId, prompt: prompt(ctx.item, work.question, work.followUp, binding.projectionDir), repoDir: binding.path,
        session: { dir: join(directory(work.key), 'native'), id: m.nativeSessionId, resume: m.nativeState === 'ready' },
        signal, timeoutSeconds: Math.min(120, ctx.snap.config.background_agent.timeout_seconds),
        beforeDispatch: () => { this.verify(work, m) },
        beforeSessionSave: value => {
          this.verify(work, m)
          const current = this.store.load(work.key)
          if (!current || current.generation !== work.generation || current.jobs.find(job => job.jobId === work.job.jobId)?.cancelRequested) {
            work.controller.abort()
            signal.throwIfAborted()
          }
          result = report(binding.path, value, binding.projectionDir)
        }, stageSession: staged => { commit = staged } })
      await this.background(work, (current, job) => {
        if (job.cancelRequested) work.controller.abort()
        signal.throwIfAborted()
        this.verify(work, current)
        if (!result || !commit || stale(binding.path, result, binding.projectionDir, true)) throw conflict()
        const reusable = Boolean(current.model && output.effectiveModel === current.model)
        const undoNative = reusable ? commit() : undefined
        let undoReport: () => void
        try {
          undoReport = this.store.publish(work.key, job.proposalId, { jobId: job.jobId, turn: job.turn, version: job.version, createdAt: Date.now(), report: result })
        } catch (error) { undoNative?.(); throw error }
        current.effectiveModel = output.effectiveModel
        current.nativeSessionId = reusable ? output.nativeSessionId : undefined
        current.nativeState = reusable ? 'ready' : 'empty'
        job.status = 'completed'
        return () => { undoReport(); undoNative?.() }
      })
    } catch (error) {
      await this.background(work, (m, job) => {
        job.status = signal.aborted ? 'canceled' : error instanceof AdvisoryError ? 'stale' : 'failed'
        if (error instanceof AgentError) job.error = error.code
        if (error instanceof AgentError && error.code === 'invalid_session') m.nativeState = 'invalid'
      })
    } finally { this.store.collect() }
  }

  private stop(work: Work) {
    work.controller.abort()
    const index = this.queue.indexOf(work)
    if (index >= 0) {
      this.update(work, (m, job) => {
        job.status = 'canceled'
        for (const pending of m.jobs) if (pending.status === 'queued' && pending.turn > job.turn) pending.turn--
      })
      this.queue.splice(index, 1)
    }
  }

  cancel(id: string, jobId: string, generation: number) {
    const ctx = context(this.db, this.roots, id)
    for (const key of this.store.keys()) {
      const m = this.store.load(key)
      const job = m?.jobs.find(job => job.jobId === jobId && job.proposalId === id)
      if (!job || !m) continue
      const binding = authorize(ctx, m.bindingId)
      if (m.generation !== generation || hash(binding.path) !== m.pathHash) throw conflict()
      if (!active(job)) return publicJob(m, job)
      const work = [this.current, ...this.queue].find(work => work?.job.jobId === jobId)
      if (work) this.stop(work)
      else this.store.lock(key, generation, () => {
        const current = this.store.load(key)
        const target = current?.jobs.find(job => job.jobId === jobId)
        if (!current || !target || current.generation !== generation) throw conflict()
        if (active(target)) {
          target.cancelRequested = true
          this.store.save(key, current)
        }
      })
      return publicJob(m, { ...job, status: 'canceled' })
    }
    throw new AdvisoryError(404, 'Job unavailable')
  }

  async review(id: string, input: Selection, expectedVersion?: number) {
    const state = await this.selected(id, input.bindingId)
    const { key, m, ctx, prefill } = state
    if (!m || m.generation !== input.sessionGeneration || m.jobs.some(active)) throw conflict()
    if (expectedVersion === undefined && m.turns !== input.expectedTurn) throw conflict()
    return this.store.lock(key, m.generation, () => {
      const current = this.store.load(key)
      if (!current || current.generation !== m.generation || current.turns !== m.turns || current.jobs.some(active)) throw conflict()
      if (expectedVersion !== undefined) {
        const latest = state.latest
        if (!prefill || ctx.item.version !== expectedVersion || latest?.turn !== input.expectedTurn ||
          stale(state.binding.path, latest.report, state.binding.projectionDir)) throw conflict()
        const advisoryRef = { bindingId: m.bindingId, sessionGeneration: m.generation, turn: latest.turn, jobId: latest.jobId,
          proposalVersion: ctx.item.version, provider: m.provider, model: m.model }
        return { ...prefill, advisoryRef }
      }
      this.store.clear(key)
      this.store.save(key, { ...m, generation: m.generation + 1, turns: 0, jobs: [], nativeSessionId: undefined,
        nativeState: 'empty', effectiveModel: undefined, createdAt: Date.now() })
      return { sessionGeneration: m.generation + 1, turns: 0 }
    })
  }

  confirm<T>(id: string, ref: unknown, decision: Record<string, unknown>, resolve: () => T) {
    const parsed = source.safeParse(ref)
    if (!parsed.success) throw conflict()
    const { bindingId, provider, model, sessionGeneration, jobId, turn, proposalVersion } = parsed.data
    let ctx, binding
    try {
      ctx = context(this.db, this.roots, id)
      binding = authorize(ctx, bindingId)
    } catch { throw conflict() }
    const config = ctx.snap.config.background_agent
    if (ctx.item.version !== proposalVersion || decision.expectedVersion !== proposalVersion ||
      (config.provider !== 'auto' && config.provider !== provider) || (config.model || defaultModel(provider, process.env)) !== model) throw conflict()
    const key = sessionKey({ runId: ctx.item.run_id, bindingId, provider, model })
    return this.store.lock(key, sessionGeneration, () => {
      const m = this.store.load(key)
      if (!m || m.generation !== sessionGeneration || m.pathHash !== hash(binding.path) || m.jobs.some(active)) throw conflict()
      const latest = this.store.history(key, id).at(-1)
      if (!latest || latest.jobId !== jobId || latest.turn !== turn || latest.version !== proposalVersion ||
        !m.jobs.some(job => job.proposalId === id && job.jobId === jobId && job.status === 'completed') ||
        stale(binding.path, latest.report, binding.projectionDir)) throw conflict()
      const prefill = draft(ctx.item, latest.report)
      if (!prefill || prefill.action !== decision.action) throw conflict()
      return resolve()
    })
  }

  reconcile() {
    for (const work of [this.current, ...this.queue]) {
      if (!work) continue
      try { this.verify(work, this.store.load(work.key)!) }
      catch {
        try { this.stop(work) } catch { work.controller.abort() }
      }
    }
    try { this.store.collect() } catch { /* Another instance may be collecting or the private directory is unavailable. */ }
  }

  async shutdown() {
    this.closing = true
    clearInterval(this.timer)
    clearInterval(this.cancellation)
    for (const work of [...this.queue]) {
      try { this.stop(work) } catch { work.controller.abort() }
    }
    if (this.current) this.stop(this.current)
    await this.worker
  }
}
