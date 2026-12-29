import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { chmodSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { redact } from '../security/redact.js'
import { adapterInvocation, adapters, claudeRepositoryFlags, defaultModel, executable as isExecutable, isolatedEnvironment,
  macSandbox, requiredHelp, resolveAgentExecutable, supportsMode, supportsRepository } from './adapters.js'
import { privateDirectory } from './private-directory.js'
import { prepareSession } from './session.js'
import { extractFinalText, parseAgentOutput } from './parse.js'
import {
  AgentError, agentProviders, memoryRef, type AgentExecutionMode, type AgentOutput, type AgentProtocol, type AgentProtocolOutput, type AgentProvider,
  type AgentProviderSelection, type AgentRunRequest,
} from './types.js'

const STDOUT_LIMIT = 2 * 1024 * 1024
const EXPLORE_LIMIT = 32 * 1024 * 1024
const FINAL_LIMIT = 512 * 1024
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

function createOwnedDirectory(path: string) {
  mkdirSync(path, { mode: 0o700 })
  try {
    const marker = join(path, '.owner.json')
    writeFileSync(marker, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { mode: 0o600, flag: 'wx' })
    chmodSync(marker, 0o600)
  } catch (error) {
    rmSync(path, { recursive: true, force: true })
    throw error
  }
}

function removeWorkspace(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    fchmodSync(fd, 0o700)
    for (const name of readdirSync(path)) {
      const child = join(path, name)
      if (lstatSync(child).isDirectory()) removeWorkspace(child)
    }
  } finally { closeSync(fd) }
  rmSync(path, { recursive: true, force: true })
}

const PROBE_NAME = /^\.probe-[0-9a-f-]{36}$/

function isGhostMemSkeleton(path: string, name: string) {
  if (!RUN_ID.test(name) && !PROBE_NAME.test(name) && !name.startsWith('.probe-')) return false
  const work = lstatSync(join(path, 'work'), { throwIfNoEntry: false })
  return Boolean(work?.isDirectory() && !work.isSymbolicLink())
}

function isOrphan(path: string, name: string, mtimeMs: number) {
  const marker = join(path, '.owner.json')
  const stat = lstatSync(marker, { throwIfNoEntry: false })
  if (!stat) return Date.now() - mtimeMs > 60_000 && isGhostMemSkeleton(path, name)
  if (!stat.isFile() || stat.size > 1024) return false
  const fd = openSync(marker, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const { pid } = JSON.parse(readFileSync(fd, 'utf8'))
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
    try { process.kill(pid, 0) }
    catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
    return false
  } finally { closeSync(fd) }
}

export function reapOrphanRuns(root: string) {
  let names: string[]
  try {
    if (!lstatSync(root).isDirectory() || realpathSync(root) !== root) return
    names = readdirSync(root)
  } catch { return }
  for (const name of names) {
    const path = join(root, name)
    try {
      const stat = lstatSync(path)
      if (stat.isDirectory() && isOrphan(path, name, stat.mtimeMs)) removeWorkspace(path)
    } catch { /* A concurrent cleanup or unreadable owner must not block new runs. */ }
  }
}

function verifyExploreRepository(request: AgentRunRequest) {
  if (request.verifyExploreRepository && !request.verifyExploreRepository())
    throw new AgentError('repository_changed', 'Repository authorization changed before dispatch')
}

function snapshotRefs(request: AgentRunRequest) {
  const invalid = () => new AgentError('invalid_request', 'Invalid agent mode or snapshot files')
  if (request.exploreRepository && request.mode !== 'explore-readonly') throw invalid()
  if (request.protocol === 'import') {
    if (request.mode !== 'stdin' || request.snapshotFiles !== undefined) throw invalid()
    return []
  }
  if (request.protocol === 'advisory') {
    if (request.mode !== 'advisory-readonly' || request.snapshotFiles !== undefined || !request.repoDir || !request.session?.dir ||
      !isAbsolute(request.repoDir) || !isAbsolute(request.session.dir) || (request.session.resume && !request.session.id))
      throw invalid()
    return []
  }
  if (request.protocol !== 'maintenance' || request.mode !== 'explore-readonly' || !Array.isArray(request.snapshotFiles))
    throw invalid()
  const refs = new Set<string>()
  let index = false
  let bytes = 0
  for (const file of request.snapshotFiles) {
    if (typeof file?.relativePath !== 'string' || typeof file.content !== 'string') throw invalid()
    const size = Buffer.byteLength(file.content)
    bytes += size
    if (size > 256 * 1024 || bytes > 8 * 1024 * 1024) throw invalid()
    if (file.relativePath === 'INDEX.md' && !index) {
      index = true
      continue
    }
    const ref = file.relativePath.slice(6, -3)
    if (file.relativePath !== 'items/' + ref + '.md' || !memoryRef.safeParse(ref).success || refs.has(ref)) throw invalid()
    refs.add(ref)
  }
  if (!index || !refs.size || refs.size > 1000) throw invalid()
  return [...refs]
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
  readonly platform: NodeJS.Platform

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
    reapOrphanRuns(root)
    return root
  }

  private async preflight(provider: AgentProvider, executable: string, probeRoot: string, mode: AgentExecutionMode, signal?: AbortSignal, model = '') {
    prepareIsolation(probeRoot)
    const work = join(probeRoot, 'work')
    mkdirSync(work, { mode: 0o700 })
    chmodSync(work, 0o700)
    const env = isolatedEnvironment(provider, probeRoot, this.env, dirname(executable))
    if (mode === 'advisory-readonly') {
      Object.assign(env, { TMPDIR: probeRoot, TMP: probeRoot, TEMP: probeRoot, PWD: work, OPENCODE_DISABLE_PROJECT_CONFIG: 'true' })
    }
    signal?.throwIfAborted()
    const adapter = adapters[provider]
    const [version, help] = await Promise.all([
      probe(executable, ['--version'], provider, work, env, this.platform, signal),
      probe(executable, adapter.helpArgs, provider, work, env, this.platform, signal),
    ])
    if (!version.trim()) throw new AgentError('preflight_failed', provider + ' did not report a version')
    const tokens = new Set(help.match(/[\w-]+/g))
    const flags = [...requiredHelp(provider, mode, this.platform)]
    if (mode === 'advisory-readonly' && model) flags.push('--model')
    const missing = flags.filter(flag => !tokens.has(flag))
    if (missing.length)
      throw new AgentError('unsafe_provider', provider + ' is missing required read-only flags: ' + missing.join(', '))
    return { version: version.trim().split(/\r?\n/)[0], repository: provider !== 'claude' || claudeRepositoryFlags.every(flag => tokens.has(flag)) }
  }

  async capabilities(provider: AgentProvider, mode: AgentExecutionMode = 'stdin', model = ''): Promise<{ provider: AgentProvider; executable: string; version: string }> {
    if (!agentProviders.includes(provider)) throw new AgentError('invalid_request', 'Unknown background agent provider')
    requiredHelp(provider, mode, this.platform)
    const executable = resolveAgentExecutable(provider, this.env)
    if (!executable) throw new AgentError('agent_unavailable', provider + ' is not installed')
    const probeRoot = join(this.runsRoot(), '.probe-' + randomUUID())
    createOwnedDirectory(probeRoot)
    try {
      return { provider, executable, version: (await this.preflight(provider, executable, probeRoot, mode, undefined, model)).version }
    }
    finally {
      privateDirectory(realpathSync(this.home), probeRoot, false)
      removeWorkspace(probeRoot)
    }
  }

  async run<P extends AgentProtocol>(request: AgentRunRequest<P>): Promise<AgentOutput<P>> {
    const refs = snapshotRefs(request)
    if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new AgentError('invalid_request', 'Prompt is required')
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
    if (selection !== 'auto') requiredHelp(selection, request.mode, this.platform)
    if (request.signal?.aborted) throw new AgentError('canceled', 'Agent run was canceled')
    const runId = request.runId ?? randomUUID()
    if (!RUN_ID.test(runId)) throw new AgentError('invalid_request', 'Invalid agent run ID')

    const deadline = Date.now() + timeoutMs
    const timeoutSignal = request.mode !== 'stdin' ? AbortSignal.timeout(timeoutMs) : undefined
    const signal = timeoutSignal && request.signal ? AbortSignal.any([request.signal, timeoutSignal]) : timeoutSignal ?? request.signal
    let repo: string | undefined
    if (request.protocol === 'advisory') {
      const invalid = new AgentError('invalid_request', 'Unsafe advisory repository')
      try {
        repo = realpathSync(request.repoDir!)
        const home = realpathSync(this.home)
        if (!lstatSync(repo).isDirectory() || repo === home ||
          home.startsWith(repo + sep) || repo.startsWith(home + sep) || repo === sep) throw invalid
      } catch { throw invalid }
    }
    const runRoot = join(this.runsRoot(), runId)
    const checkRun = () => privateDirectory(dirname(dirname(runRoot)), runRoot, false, repo)
    createOwnedDirectory(runRoot)
    const work = join(runRoot, 'work')
    const items = join(work, 'items')
    try {
      mkdirSync(work, { mode: 0o700 })
      prepareIsolation(runRoot)
      const candidates: AgentProvider[] = selection === 'auto' ? [...agentProviders] : [selection]
      let selected: { provider: AgentProvider; executable: string; model: string; env: NodeJS.ProcessEnv; repository: boolean } | undefined
      const failures: string[] = []
      for (const provider of candidates) {
        if (!supportsMode(provider, request.mode, this.platform)) continue
        const executable = resolveAgentExecutable(provider, this.env)
        if (!executable) { failures.push(provider + ': not installed'); continue }
        try {
          const env = isolatedEnvironment(provider, runRoot, this.env, dirname(executable))
          const candidateModel = model || (repo ? defaultModel(provider, this.env) : '')
          const probeRoot = join(runRoot, 'preflight-' + randomUUID())
          createOwnedDirectory(probeRoot)
          let capabilities
          try {
            capabilities = await this.preflight(provider, executable, probeRoot, request.mode, signal, candidateModel)
          } finally {
            if (repo) privateDirectory(dirname(dirname(runRoot)), probeRoot, false, repo)
            removeWorkspace(probeRoot)
          }
          request.signal?.throwIfAborted()
          selected = { provider, executable, model: candidateModel, env, repository: capabilities.repository }
          break
        } catch (error) {
          if (request.signal?.aborted) throw new AgentError('canceled', 'Agent run was canceled')
          if (timeoutSignal?.aborted) throw new AgentError('timeout', 'Agent preflight timed out')
          const message = error instanceof Error ? error.message : String(error)
          failures.push(provider + ': ' + message)
          if (selection !== 'auto') throw new AgentError('agent_unavailable', message, { cause: error })
        }
      }
      if (!selected) throw new AgentError('agent_unavailable', 'No usable background agent: ' + failures.join('; '))

      const { provider, executable, env, model: actualModel } = selected
      if (repo) checkRun()
      const native = repo ? prepareSession(provider, request.session!, runRoot, repo, this.home) : undefined
      if (native && request.session?.resume && (!actualModel || native.previousModel !== actualModel))
        throw new AgentError('invalid_session', 'Cannot verify the model of the previous session')
      const exploreRepository = selected.repository && request.exploreRepository && supportsRepository(provider, request.exploreRepository.path)
        && (!request.verifyExploreRepository || request.verifyExploreRepository()) ? request.exploreRepository : undefined
      if (repo || exploreRepository) {
        const tmp = join(runRoot, 'tmp')
        mkdirSync(tmp, { mode: 0o700 })
        Object.assign(env, { TMPDIR: tmp, TMP: tmp, TEMP: tmp, PWD: repo ?? work, OPENCODE_DISABLE_PROJECT_CONFIG: repo ? 'true' : '1',
          OPENCODE_DISABLE_CLAUDE_CODE: 'true', OPENCODE_DISABLE_AUTOUPDATE: 'true', OPENCODE_DISABLE_FILEWATCHER: 'true',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' })
      }
      const prompt = exploreRepository ? request.repositoryPrompt ?? request.prompt : request.prompt
      const invocation = adapterInvocation(provider, repo ? join(runRoot, 'prompt') : work, actualModel, prompt,
        this.env, request.mode, native?.invocation, exploreRepository)
      for (const file of invocation.files) {
        const target = resolve(runRoot, file.relativePath)
        if (!target.startsWith(runRoot + sep)) throw new AgentError('invalid_request', 'Invalid adapter file path')
        if (repo) privateDirectory(dirname(dirname(runRoot)), dirname(target), true, repo)
        else mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
        writeFileSync(target, file.content, { mode: 0o600, flag: 'wx' })
        chmodSync(target, 0o600)
      }
      if (request.mode === 'explore-readonly') {
        mkdirSync(items, { mode: 0o700 })
        for (const file of request.snapshotFiles) {
          const target = join(work, file.relativePath)
          writeFileSync(target, file.content, { mode: 0o400, flag: 'wx' })
          chmodSync(target, 0o400)
        }
        if (provider === 'opencode') chmodSync(join(work, 'TASK.md'), 0o400)
        chmodSync(items, 0o500)
        chmodSync(work, 0o500)
      }
      request.signal?.throwIfAborted()
      const remaining = timeoutSignal ? deadline - Date.now() : timeoutMs
      if (remaining <= 0) throw new AgentError('timeout', 'Agent timed out before dispatch')
      if (exploreRepository) verifyExploreRepository(request)
      request.beforeDispatch?.()
      const result = await this.execute(provider, executable, invocation, repo ?? work, env, runId, remaining, request, refs, exploreRepository?.path)
      request.signal?.throwIfAborted()
      let nativeSessionId: string | undefined
      let effectiveModel: string | undefined
      if (native) {
        request.beforeSessionSave?.(result.result as AgentProtocolOutput['advisory'])
        const staged = native.stage(result.nativeSessionId)
        if (result.effectiveModel && staged.model && result.effectiveModel !== staged.model)
          throw new AgentError('invalid_session', 'Conflicting native model identity')
        effectiveModel = result.effectiveModel || staged.model
        if (effectiveModel && !MODEL.test(effectiveModel)) throw new AgentError('invalid_session', 'Invalid native model identity')
        if (request.session?.resume && effectiveModel !== actualModel)
          throw new AgentError('invalid_session', 'Native model changed during the turn')
        nativeSessionId = staged.nativeId
        if (request.stageSession) request.stageSession(staged.commit)
        else staged.commit()
      }
      return {
        ...(native && { nativeSessionId, effectiveModel }),
        ...(exploreRepository && { repoInspected: true }),
        provider, model: actualModel, protocol: request.protocol, exitCode: 0,
        result: result.result as AgentOutput<P>['result'], stderrTail: result.stderrTail,
      }
    } finally {
      if (repo) checkRun()
      removeWorkspace(runRoot)
    }
  }

  private execute<P extends AgentProtocol>(
    provider: AgentProvider, executable: string,
    invocation: ReturnType<typeof adapterInvocation>, work: string,
    env: NodeJS.ProcessEnv, _runId: string, timeoutMs: number, request: AgentRunRequest<P>, refs: string[], repositoryPath?: string,
  ): Promise<{ result: unknown; stderrTail: string; nativeSessionId?: string; effectiveModel?: string }> {
    return new Promise((resolveRun, reject) => {
      const limit = request.mode !== 'stdin' ? EXPLORE_LIMIT : STDOUT_LIMIT
      let stdout: Buffer[] = [], stdoutBytes = 0, settled = false
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0)
      let termination: AgentError | undefined
      let killTimer: NodeJS.Timeout | undefined
      // Pi locks project settings even with --no-approve. Prevent temporary writes by the CLI itself.
      const protectedPath = request.mode === 'advisory-readonly' ? work : repositoryPath
      const protect = protectedPath && this.platform === 'darwin' && (!repositoryPath || isExecutable(macSandbox))
      const args = protect ? ['-p', '(version 1)(allow default)(deny file-write* (subpath ' + JSON.stringify(protectedPath) + '))',
        executable, ...invocation.args] : invocation.args
      if (repositoryPath) verifyExploreRepository(request)
      const child = spawn(protect ? macSandbox : executable, args, {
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
      const finish = (error: AgentError | undefined, value?: { result: unknown; stderrTail: string; nativeSessionId?: string }) => {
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
        if (stdoutBytes > limit) {
          stdout = []
          stop(new AgentError('stdout_limit', 'Agent stdout exceeded ' + limit + ' bytes'))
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
          const metadata: { nativeSessionId?: string; effectiveModel?: string } = {}
          const text = extractFinalText(provider, output, request.protocol === 'advisory' ? metadata : undefined)
          if (request.mode !== 'stdin' && Buffer.byteLength(text) > FINAL_LIMIT)
            throw new AgentError('stdout_limit', 'Final agent output exceeds 512 KiB')
          const result = request.protocol === 'import' ? parseAgentOutput('import', text, request.context)
            : request.protocol === 'advisory' ? parseAgentOutput('advisory', text)
              : parseAgentOutput('maintenance', text, { refs, repositoryPath, statePath: this.home, redactPaths: request.context?.redactPaths })
          finish(undefined, { result, stderrTail, ...metadata })
        } catch (error) {
          finish(error instanceof AgentError ? error : new AgentError('invalid_output', 'Invalid agent output', { cause: error }))
        }
      })
      if (request.signal?.aborted) { onAbort(); return }
      child.stdin.end(invocation.stdin)
    })
  }
}
