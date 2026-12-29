import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { redact } from '../security/redact.js'
import { adapterInvocation, adapters, isolatedEnvironment, resolveAgentExecutable } from './adapters.js'
import { extractFinalText, parseAgentOutput } from './parse.js'
import {
  AgentError, agentProviders, type AgentOutput, type AgentProtocol, type AgentProvider,
  type AgentProviderSelection, type AgentRunRequest,
} from './types.js'

const STDOUT_LIMIT = 2 * 1024 * 1024
const STDERR_TAIL = 64 * 1024
const KILL_GRACE_MS = 3000
const PROBE_TIMEOUT_MS = 5000
const MODEL = /^(?!-)[A-Za-z0-9._:/@#-]{0,200}$/
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

export type AgentRunnerOptions = {
  home?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

function killGroup(child: Pick<ChildProcess, 'pid' | 'kill'>, signal: NodeJS.Signals, platform: NodeJS.Platform) {
  if (!child.pid) return
  if (platform !== 'win32') {
    try { process.kill(-child.pid, signal); return } catch { /* fall back to the direct child */ }
  }
  if (platform === 'win32' && signal === 'SIGKILL')
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', shell: false })
  try { child.kill(signal) } catch { /* already exited */ }
}

function prepareIsolation(root: string) {
  for (const name of ['', 'home', 'config', 'data', 'cache', 'state', 'claude', 'codex', 'pi', 'opencode']) {
    const directory = name ? join(root, name) : root
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
  }
}

function groupAlive(pid: number | undefined, platform: NodeJS.Platform) {
  if (!pid || platform === 'win32') return false
  try { process.kill(-pid, 0); return true } catch { return false }
}

function probe(executable: string, args: string[], provider: AgentProvider, work: string,
  env: NodeJS.ProcessEnv, platform: NodeJS.Platform, signal?: AbortSignal): Promise<string> {
  return new Promise((resolveProbe, reject) => {
    let settled = false
    let output = Buffer.alloc(0)
    const child = spawn(executable, args, {
      cwd: work, env, shell: false, detached: platform !== 'win32', windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const finish = (error: AgentError | undefined, value = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (error) reject(error)
      else resolveProbe(value)
    }
    const timer = setTimeout(() => {
      killGroup(child, 'SIGKILL', platform)
      finish(new AgentError('preflight_timeout', provider + ' preflight timed out'))
    }, PROBE_TIMEOUT_MS)
    const abort = () => {
      killGroup(child, 'SIGKILL', platform)
      finish(new AgentError('canceled', 'Agent run was canceled'))
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const capture = (chunk: Buffer) => {
      if (output.length < 256 * 1024) output = Buffer.concat([output, chunk.subarray(0, 256 * 1024 - output.length)])
    }
    child.stdout.on('data', capture)
    child.stderr.on('data', capture)
    child.on('error', (error) => finish(new AgentError('agent_unavailable', provider + ' could not start: ' + error.message)))
    child.on('close', (code, signal) => {
      if (code === 0) finish(undefined, output.toString('utf8'))
      else finish(new AgentError('preflight_failed', provider + ' ' + args[0] + ' failed (' + (signal ?? code) + ')'))
    })
  })
}

export class AgentRunner {
  private readonly home: string
  private readonly env: NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform

  constructor(options: AgentRunnerOptions = {}) {
    this.env = options.env ?? process.env
    this.home = resolve(options.home ?? this.env.GHOSTMEM_HOME ?? join(this.env.HOME ?? homedir(), '.ghostmem'))
    this.platform = options.platform ?? process.platform
  }

  private runsRoot() {
    mkdirSync(this.home, { recursive: true, mode: 0o700 })
    const root = join(realpathSync(this.home), 'agent-runs')
    mkdirSync(root, { recursive: true, mode: 0o700 })
    if (!lstatSync(root).isDirectory() || realpathSync(root) !== root)
      throw new AgentError('invalid_request', 'Unsafe agent workspace')
    chmodSync(root, 0o700)
    return root
  }

  private async preflight(provider: AgentProvider, executable: string, probeRoot: string, signal?: AbortSignal): Promise<string> {
    prepareIsolation(probeRoot)
    const work = join(probeRoot, 'work')
    mkdirSync(work, { mode: 0o700 })
    chmodSync(work, 0o700)
    const env = isolatedEnvironment(provider, probeRoot, this.env, dirname(executable))
    signal?.throwIfAborted()
    const adapter = adapters[provider]
    const [version, help] = await Promise.all([
      probe(executable, ['--version'], provider, work, env, this.platform, signal),
      probe(executable, adapter.helpArgs, provider, work, env, this.platform, signal),
    ])
    if (!version.trim()) throw new AgentError('preflight_failed', provider + ' did not report a version')
    const tokens = new Set(help.match(/[\w-]+/g))
    const missing = adapter.requiredHelp.filter(flag => !tokens.has(flag))
    if (missing.length)
      throw new AgentError('unsafe_provider', provider + ' is missing required read-only flags: ' + missing.join(', '))
    return version.trim().split(/\r?\n/)[0]
  }

  async capabilities(provider: AgentProvider): Promise<{ provider: AgentProvider; executable: string; version: string }> {
    if (!agentProviders.includes(provider)) throw new AgentError('invalid_request', 'Unknown background agent provider')
    const executable = resolveAgentExecutable(provider, this.env)
    if (!executable) throw new AgentError('agent_unavailable', provider + ' is not installed')
    const probeRoot = join(this.runsRoot(), '.probe-' + randomUUID())
    mkdirSync(probeRoot, { mode: 0o700 })
    try {
      return { provider, executable, version: await this.preflight(provider, executable, probeRoot) }
    }
    finally { rmSync(probeRoot, { recursive: true, force: true }) }
  }

  async run<P extends AgentProtocol>(request: AgentRunRequest<P>): Promise<AgentOutput<P>> {
    if (!request.prompt.trim()) throw new AgentError('invalid_request', 'Prompt is required')
    const model = request.model ?? ''
    if (typeof model !== 'string' || !MODEL.test(model))
      throw new AgentError('invalid_request', 'Invalid background agent model')
    let timeoutMs: number
    if (request.timeoutMs !== undefined) {
      if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 3_600_000)
        throw new AgentError('invalid_request', 'Invalid agent timeout')
      timeoutMs = request.timeoutMs
    } else {
      const seconds = request.timeoutSeconds ?? 600
      if (!Number.isInteger(seconds) || seconds < 30 || seconds > 3600)
        throw new AgentError('invalid_request', 'Invalid agent timeout')
      timeoutMs = seconds * 1000
    }
    const selection: AgentProviderSelection = request.provider ?? 'auto'
    if (selection !== 'auto' && !agentProviders.includes(selection))
      throw new AgentError('invalid_request', 'Unknown background agent provider')
    if (request.signal?.aborted) throw new AgentError('canceled', 'Agent run was canceled')
    const runId = request.runId ?? randomUUID()
    if (!RUN_ID.test(runId)) throw new AgentError('invalid_request', 'Invalid agent run ID')

    const runRoot = join(this.runsRoot(), runId)
    mkdirSync(runRoot, { mode: 0o700 })
    chmodSync(runRoot, 0o700)
    const work = join(runRoot, 'work')
    mkdirSync(work, { mode: 0o700 })
    chmodSync(work, 0o700)

    try {
      prepareIsolation(runRoot)
      const candidates: AgentProvider[] = selection === 'auto' ? [...agentProviders] : [selection]
      let selected: { provider: AgentProvider; executable: string; model: string; env: NodeJS.ProcessEnv } | undefined
      const failures: string[] = []
      for (const provider of candidates) {
        const executable = resolveAgentExecutable(provider, this.env)
        if (!executable) { failures.push(provider + ': not installed'); continue }
        try {
          const env = isolatedEnvironment(provider, runRoot, this.env, dirname(executable))
          const probeRoot = join(runRoot, 'preflight-' + randomUUID())
          mkdirSync(probeRoot, { mode: 0o700 })
          try {
            await this.preflight(provider, executable, probeRoot, request.signal)
          } finally {
            rmSync(probeRoot, { recursive: true, force: true })
          }
          request.signal?.throwIfAborted()
          selected = { provider, executable, model, env }
          break
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          failures.push(provider + ': ' + message)
          if (selection !== 'auto') throw new AgentError('agent_unavailable', message, { cause: error })
        }
      }
      if (!selected) throw new AgentError('agent_unavailable', 'No usable background agent: ' + failures.join('; '))

      const { provider, executable, env } = selected
      const invocation = adapterInvocation(provider, work, model, request.prompt, this.env)
      for (const file of invocation.files) {
        const target = resolve(runRoot, file.relativePath)
        if (!target.startsWith(runRoot + sep)) throw new AgentError('invalid_request', 'Invalid adapter file path')
        mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        writeFileSync(target, file.content, { mode: 0o600, flag: 'wx' })
        chmodSync(target, 0o600)
      }
      request.signal?.throwIfAborted()
      request.beforeDispatch?.()
      const result = await this.execute(provider, executable, invocation, work, env, runId, timeoutMs, request)
      return {
        provider, model, protocol: request.protocol, exitCode: 0,
        result: result.result as AgentOutput<P>['result'], stderrTail: result.stderrTail,
      }
    } finally {
      rmSync(runRoot, { recursive: true, force: true })
    }
  }

  private execute<P extends AgentProtocol>(
    provider: AgentProvider, executable: string,
    invocation: ReturnType<typeof adapterInvocation>, work: string,
    env: NodeJS.ProcessEnv, _runId: string, timeoutMs: number, request: AgentRunRequest<P>,
  ): Promise<{ result: unknown; stderrTail: string }> {
    return new Promise((resolveRun, reject) => {
      let stdout: Buffer[] = [], stdoutBytes = 0, settled = false
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let termination: AgentError | undefined
      let killTimer: NodeJS.Timeout | undefined
      const child = spawn(executable, invocation.args, {
        cwd: work, env, shell: false, detached: this.platform !== 'win32', windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const stop = (error: AgentError) => {
        if (termination || settled) return
        termination = error
        killGroup(child, 'SIGTERM', this.platform)
        killTimer = setTimeout(() => {
          killTimer = undefined
          killGroup(child, 'SIGKILL', this.platform)
        }, KILL_GRACE_MS)
      }
      const onAbort = () => stop(new AgentError('canceled', 'Agent run was canceled'))
      request.signal?.addEventListener('abort', onAbort, { once: true })
      const cleanup = () => {
        clearTimeout(timeout)
        const noGroupRemains = !termination || (this.platform !== 'win32' && !groupAlive(child.pid, this.platform))
        if (killTimer && noGroupRemains) { clearTimeout(killTimer); killTimer = undefined }
        request.signal?.removeEventListener('abort', onAbort)
      }
      const finish = (error: AgentError | undefined, value?: { result: unknown; stderrTail: string }) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolveRun(value!)
      }
      const timeout = setTimeout(() => stop(new AgentError('timeout', 'Agent run timed out after ' + timeoutMs + 'ms')), timeoutMs)
      child.stdin.on('error', () => { /* the child may exit before consuming stdin */ })
      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > STDOUT_LIMIT) {
          stdout = []
          stop(new AgentError('stdout_limit', 'Agent stdout exceeded ' + STDOUT_LIMIT + ' bytes'))
          return
        }
        stdout.push(chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        if (chunk.length >= STDERR_TAIL) stderr = chunk.subarray(chunk.length - STDERR_TAIL)
        else stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_TAIL)
      })
      child.on('error', (error) => finish(new AgentError('agent_unavailable', 'Background agent failed to start: ' + error.message)))
      child.on('close', (code, signal) => {
        if (termination) { finish(termination); return }
        const stderrTail = redact(stderr.toString('utf8'))
        if (code !== 0) {
          finish(new AgentError('agent_exit', 'Agent exited with ' + (signal ?? code) + (stderrTail ? ': ' + stderrTail.slice(-1000) : '')))
          return
        }
        try {
          const output = Buffer.concat(stdout).toString('utf8')
          const text = extractFinalText(provider, output)
          const result = request.protocol === 'import'
            ? parseAgentOutput('import', text, request.context)
            : parseAgentOutput('maintenance', text, request.context)
          finish(undefined, { result, stderrTail })
        } catch (error) {
          finish(error instanceof AgentError ? error : new AgentError('invalid_output', 'Invalid agent output', { cause: error }))
        }
      })
      if (request.signal?.aborted) { onAbort(); return }
      child.stdin.end(invocation.stdin)
    })
  }
}
