import { accessSync, constants, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import { AgentError, type AgentExecutionMode, type AgentProvider, type AgentSession, type ExplorationRepository } from './types.js'

export type AdapterFile = { relativePath: string; content: string }
export type AdapterInvocation = {
  args: string[]
  stdin: string
  files: AdapterFile[]
  requiredHelp: string[]
}
export const OPENCODE_PROMPT_MESSAGE = 'Follow the attached prompt and return only the requested JSON.'
const PI_DENY = ['--no-session', '--no-tools', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-mcp', '--no-approve']

export const adapters: Record<AgentProvider, {
  binary: string
  helpArgs: string[]
  requiredHelp: string[]
}> = {
  pi: { binary: 'pi', helpArgs: ['--help'], requiredHelp: ['--print', '--mode', 'json', ...PI_DENY] },
  claude: { binary: 'claude', helpArgs: ['--help'], requiredHelp: ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '--strict-mcp-config', '--mcp-config'] },
  codex: { binary: 'codex', helpArgs: ['exec', '--help'], requiredHelp: ['-C', '--sandbox', '--skip-git-repo-check', '--ephemeral', '--json', '--color'] },
  opencode: { binary: 'opencode', helpArgs: ['run', '--help'], requiredHelp: ['--standalone', '--format', '--agent', '--archived', '--file'] },
  gemini: { binary: 'gemini', helpArgs: ['--help'], requiredHelp: ['-p', '--output-format', '--approval-mode', 'plan'] },
}

export const macSandbox = '/usr/bin/sandbox-exec'
export const claudeRepositoryFlags = ['--add-dir', '--setting-sources', '--disable-slash-commands']

export function supportsRepository(provider: AgentProvider, path: string) {
  return provider !== 'opencode' || !/[?*\[\]{}!()@+|\\]/.test(path)
}

export function supportsMode(provider: AgentProvider, mode: AgentExecutionMode, platform = process.platform) {
  // Pi can migrate project commands and lock project settings before its tool allowlist takes effect.
  if (provider === 'pi' && mode === 'advisory-readonly') return platform === 'darwin' && executable(macSandbox)
  return mode === 'stdin' || ((mode === 'explore-readonly' || mode === 'advisory-readonly') && ['pi', 'claude', 'opencode'].includes(provider))
}

export function requiredHelp(provider: AgentProvider, mode: AgentExecutionMode, platform = process.platform) {
  if (!supportsMode(provider, mode, platform))
    throw new AgentError('unsafe_provider', provider + ' does not have a verified read-only file tool allowlist for ' + mode)
  const flags = adapters[provider].requiredHelp
  if (mode === 'stdin') return flags
  if (mode === 'advisory-readonly') {
    switch (provider) {
      case 'pi': return ['--print', '--mode', 'json', '--tools', '--session-dir', '--session-id', ...PI_DENY.slice(2)]
      case 'claude': return ['-p', '--output-format', 'json', '--tools', '--allowedTools', '--strict-mcp-config',
        '--mcp-config', '--session-id', '--resume', '--setting-sources', '--disable-slash-commands']
      case 'opencode': return [...flags, 'json', '--session']
    }
  }
  switch (provider) {
    case 'pi': return flags.map(flag => flag === '--no-tools' ? '--tools' : flag)
    case 'claude': return [...flags, '--allowedTools']
    case 'opencode': return [...flags, 'json']
    default: throw new AgentError('unsafe_provider', provider + ' is unavailable for exploration')
  }
}

const MAX_AUTH_FILE_BYTES = 2 * 1024 * 1024

function readSafeFile(path: string): string | undefined {
  try {
    const st = lstatSync(path)
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_AUTH_FILE_BYTES) return undefined
    return readFileSync(path, 'utf8')
  } catch { return undefined }
}

function readSafeJson(path: string): Record<string, unknown> | undefined {
  const raw = readSafeFile(path)
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined
  } catch { return undefined }
}

function pickKeys(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key]
  return out
}

function copyIfPresent(files: AdapterFile[], sourcePath: string, relativePath: string) {
  const content = readSafeFile(sourcePath)
  if (content !== undefined) files.push({ relativePath, content })
}

export function defaultModel(provider: AgentProvider, source: NodeJS.ProcessEnv) {
  const home = source.HOME || source.USERPROFILE || ''
  const settings = provider === 'pi' ? readSafeJson(join(source.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'), 'settings.json'))
    : provider === 'claude' ? readSafeJson(join(source.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json'))
      : readSafeJson(source.OPENCODE_CONFIG || join(source.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json'))
  const model = provider === 'pi' ? (settings?.defaultProvider && settings.defaultModel ? settings.defaultProvider + '/' + settings.defaultModel : '')
    : provider === 'claude' ? source.ANTHROPIC_MODEL || settings?.model : settings?.model
  return typeof model === 'string' && /^(?!-)[A-Za-z0-9._:/@#-]{1,200}$/.test(model) ? model : ''
}

export function adapterInvocation(provider: AgentProvider, work: string, model: string, prompt: string, source?: NodeJS.ProcessEnv,
  mode: AgentExecutionMode = 'stdin', session?: AgentSession, exploreRepository?: ExplorationRepository): AdapterInvocation {
  const repoPath = mode === 'explore-readonly' && exploreRepository && supportsRepository(provider, exploreRepository.path)
    ? exploreRepository.path : undefined
  const advisory = mode === 'advisory-readonly'
  const explore = mode !== 'stdin'
  if (advisory && (!session || (!session.id && (provider !== 'opencode' || session.resume))))
    throw new AgentError('invalid_request', 'Missing advisory session')
  const help = requiredHelp(provider, mode)
  if (repoPath && provider === 'claude') help.push(...claudeRepositoryFlags)
  const modelArgs = model ? ['--model', model] : []
  const home = source?.HOME || source?.USERPROFILE || ''
  switch (provider) {
    case 'pi': {
      const files: AdapterFile[] = []
      const dir = source?.PI_CODING_AGENT_DIR || (home ? join(home, '.pi', 'agent') : '')
      if (dir) {
        for (const name of ['auth.json', 'models.json', 'models-store.json'])
          copyIfPresent(files, join(dir, name), 'pi/' + name)
        const settings = readSafeJson(join(dir, 'settings.json'))
        if (settings) {
          const safe = pickKeys(settings, ['defaultProvider', 'defaultModel', 'defaultThinkingLevel', 'enabledModels'])
          if (Object.keys(safe).length) files.push({ relativePath: 'pi/settings.json', content: JSON.stringify(safe) })
        }
      }
      return {
        args: ['--print', '--mode', 'json', ...PI_DENY.filter(flag => !(explore && flag === '--no-tools') && !(advisory && flag === '--no-session')),
          ...(advisory ? ['--session-dir', session!.dir, '--session-id', session!.id!] : []),
          ...(explore ? ['--tools', 'read,grep,find,ls'] : []), ...modelArgs],
        stdin: prompt, files, requiredHelp: help,
      }
    }
    case 'claude': {
      const files: AdapterFile[] = []
      const permissions = explore
        ? { allow: ['Read', 'Glob', 'Grep'], deny: ['Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Task', 'Agent'] }
        : { allow: [], deny: ['*'] }
      const dir = source?.CLAUDE_CONFIG_DIR || (home ? join(home, '.claude') : '')
      if (dir) {
        copyIfPresent(files, join(dir, '.credentials.json'), 'claude/.credentials.json')
        const settings = readSafeJson(join(dir, 'settings.json'))
        if (settings) {
          const safeEnv: Record<string, string> = {}
          if (settings.env && typeof settings.env === 'object' && !Array.isArray(settings.env)) {
            for (const [key, value] of Object.entries(settings.env as Record<string, unknown>)) {
              if (typeof value === 'string' && (providerKey.test(key) || cloudKeys.has(key) || /^ANTHROPIC_(?:MODEL|DEFAULT_[A-Z_]+_MODEL)$/.test(key)))
                safeEnv[key] = value
            }
          }
          const safe: Record<string, unknown> = {
            ...(typeof settings.model === 'string' ? { model: settings.model } : {}),
            ...(Object.keys(safeEnv).length ? { env: safeEnv } : {}),
            hooks: {},
            permissions,
          }
          if (explore || Object.keys(safeEnv).length || typeof settings.model === 'string')
            files.push({ relativePath: 'claude/settings.json', content: JSON.stringify(safe) })
        }
      }
      if (explore && !files.some(file => file.relativePath === 'claude/settings.json')) {
        files.push({ relativePath: 'claude/settings.json', content: JSON.stringify({ hooks: {}, permissions }) })
      }
      if (home) {
        const rootCfg = readSafeJson(join(home, '.claude.json'))
        if (rootCfg?.oauthAccount !== undefined)
          files.push({ relativePath: 'home/.claude.json', content: JSON.stringify({ oauthAccount: rootCfg.oauthAccount }) })
      }
      return {
        args: ['-p', '--output-format', 'json',
          ...(advisory ? ['--setting-sources', 'user', '--disable-slash-commands', session!.resume ? '--resume' : '--session-id', session!.id!]
            : ['--no-session-persistence']),
          ...(repoPath ? ['--add-dir', repoPath, '--setting-sources', 'user', '--disable-slash-commands'] : []),
          '--tools', explore ? 'Read,Glob,Grep' : '',
          ...(explore ? ['--allowedTools', 'Read', 'Glob', 'Grep'] : []), '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...modelArgs],
        stdin: prompt, files, requiredHelp: help,
      }
    }
    case 'codex': {
      const files: AdapterFile[] = [{
        relativePath: 'codex/config.toml',
        content: '# Isolated GhostMem read-only execution environment\n[mcp_servers]\n[features]\ncodex_hooks = false\n',
      }]
      const dir = source?.CODEX_HOME || (home ? join(home, '.codex') : '')
      if (dir) copyIfPresent(files, join(dir, 'auth.json'), 'codex/auth.json')
      return {
        args: ['exec', '-C', work, '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--json', '--color', 'never', ...modelArgs, '-'],
        stdin: prompt, files, requiredHelp: help,
      }
    }
    case 'opencode': {
      const task = explore ? 'TASK.md' : 'prompt.md'
      const files: AdapterFile[] = [{ relativePath: (advisory ? 'prompt/' : 'work/') + task, content: prompt }]
      const dataBase = source?.XDG_DATA_HOME || (home ? join(home, '.local', 'share') : '')
      if (dataBase) copyIfPresent(files, join(dataBase, 'opencode', 'auth.json'), 'data/opencode/auth.json')
      const cfgPath = source?.OPENCODE_CONFIG || (home ? join(source?.XDG_CONFIG_HOME || join(home, '.config'), 'opencode', 'opencode.json') : '')
      const hostCfg = cfgPath ? readSafeJson(cfgPath) : undefined
      const safeHost = hostCfg ? pickKeys(hostCfg, ['provider', 'model', 'small_model']) : {}
      files.push({
        relativePath: 'opencode/opencode.json',
        content: JSON.stringify({
          ...safeHost,
          $schema: 'https://opencode.ai/config.json',
          mcp: {},
          plugin: [],
          ...(!explore && { tools: { '*': false } }),
          agent: {
            'ghostmem-readonly': {
              mode: 'primary',
              tools: explore ? { '*': false, read: true, glob: true, grep: true, list: true } : { '*': false },
              permission: explore ? {
                '*': 'deny', bash: 'deny', edit: 'deny', write: 'deny', task: 'deny',
                external_directory: repoPath ? { '*': 'deny', [repoPath]: 'allow', [repoPath + '/**']: 'allow' } : 'deny',
                read: 'allow', glob: 'allow', grep: 'allow', list: 'allow',
              } : { '*': 'deny' },
            },
          },
        }),
      })
      return {
        args: ['run', '--standalone', '--format', 'json', '--agent', 'ghostmem-readonly', '--archived',
          ...(advisory && session!.resume ? ['--session', session!.id!] : []), ...modelArgs, '--file', join(work, task), OPENCODE_PROMPT_MESSAGE],
        stdin: '', files, requiredHelp: help,
      }
    }
    case 'gemini': {
      const files: AdapterFile[] = [{
        relativePath: 'home/.gemini/settings.json',
        content: JSON.stringify({ mcpServers: {}, tools: { allowed: [], exclude: ['*'] } }),
      }]
      const dir = home ? join(home, '.gemini') : ''
      if (dir) {
        for (const name of ['oauth_creds.json', 'gemini-credentials.json', 'google_accounts.json', '.env'])
          copyIfPresent(files, join(dir, name), 'home/.gemini/' + name)
      }
      return {
        args: ['-p', '--output-format', 'json', '--approval-mode', 'plan', ...modelArgs],
        stdin: prompt, files, requiredHelp: help,
      }
    }
  }
}

const systemKeys = new Set([
  'PATH', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TZ', 'TERM', 'TMPDIR', 'TMP', 'TEMP',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
])
const providerKey = /^(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|OPENROUTER|DEEPSEEK|ZHIPU|Z_AI|BIGMODEL|AZURE_OPENAI|AWS|VERTEX|XAI|GROQ|MISTRAL|OLLAMA)_(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|BASE_URL|API_BASE|API_URL|API_ENDPOINT|ENDPOINT|ENDPOINT_URL|HOST)$/
const cloudKeys = new Set([
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION',
  'AWS_BEARER_TOKEN_BEDROCK', 'AWS_ENDPOINT_URL_BEDROCK_RUNTIME', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'VERTEX_PROJECT', 'VERTEX_LOCATION',
  'AZURE_OPENAI_API_VERSION', 'OPENAI_ORG_ID', 'OPENAI_PROJECT_ID',
])

export function isolatedEnvironment(provider: AgentProvider, runRoot: string, source: NodeJS.ProcessEnv, executableDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && (systemKeys.has(key) || /^LC_[A-Z_]+$/.test(key) || providerKey.test(key) || cloudKeys.has(key)))
      env[key] = value
  }
  if (executableDir) {
    const existing = (env.PATH ?? '').split(delimiter).filter(Boolean)
    if (!existing.includes(executableDir))
      env.PATH = [executableDir, ...existing].join(delimiter)
  }
  const home = join(runRoot, 'home')
  const config = join(runRoot, provider === 'claude' ? 'claude' : 'config')
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: join(runRoot, 'data'),
    XDG_CACHE_HOME: join(runRoot, 'cache'),
    XDG_STATE_HOME: join(runRoot, 'state'),
    CLAUDE_CONFIG_DIR: join(runRoot, 'claude'),
    CODEX_HOME: join(runRoot, 'codex'),
    PI_CODING_AGENT_DIR: join(runRoot, 'pi'),
    OPENCODE_CONFIG: join(runRoot, 'opencode', 'opencode.json'),
    OPENCODE_CONFIG_DIR: join(runRoot, 'opencode'),
    NODE_ENV: 'production',
  })
  return env
}

export function executable(path: string) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}

function semverDesc(a: string, b: string) {
  const pa = a.replace(/^v/, '').split('.').map(part => Number.parseInt(part, 10) || 0)
  const pb = b.replace(/^v/, '').split('.').map(part => Number.parseInt(part, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (diff !== 0) return diff
  }
  return b.localeCompare(a)
}

function nvmBinDirs(home: string): string[] {
  const root = join(home, '.nvm', 'versions', 'node')
  let entries: string[]
  try { entries = readdirSync(root) } catch { return [] }
  const versions = entries.filter(name => /^v?\d+/.test(name)).sort(semverDesc)
  if (!versions.length) return []
  try {
    const alias = readFileSync(join(home, '.nvm', 'alias', 'default'), 'utf8').trim()
    if (alias) {
      const normalized = alias.startsWith('v') ? alias : 'v' + alias
      const preferred = versions.find(v => v === alias || v === normalized || v.startsWith(normalized + '.'))
      if (preferred) {
        versions.splice(versions.indexOf(preferred), 1)
        versions.unshift(preferred)
      }
    }
  } catch { /* no default alias */ }
  return versions.map(version => join(root, version, 'bin'))
}

function searchDirs(env: NodeJS.ProcessEnv): string[] {
  const dirs = (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)
  const home = env.HOME || env.USERPROFILE || ''
  if (home) {
    dirs.push(
      ...nvmBinDirs(home),
      join(home, '.local', 'bin'),
      join(home, '.opencode', 'bin'),
      join(home, '.volta', 'bin'),
      join(home, '.fnm', 'current', 'bin'),
      join(home, '.bun', 'bin'),
      join(home, '.npm-global', 'bin'),
      join(home, '.pnpm'),
      join(home, '.cargo', 'bin'),
    )
  }
  if (env.NODE_ENV !== 'test' && process.platform !== 'win32')
    dirs.push('/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin')
  return [...new Set(dirs)]
}

export function resolveAgentExecutable(provider: AgentProvider, env: NodeJS.ProcessEnv): string | undefined {
  const override = env.NODE_ENV === 'test' ? env['GHOSTMEM_AGENT_BIN_' + provider.toUpperCase()] : undefined
  if (override) {
    if (/[\0\r\n]/.test(override)) return undefined
    const path = isAbsolute(override) ? override : resolve(override)
    return executable(path) ? path : undefined
  }
  const extensions = process.platform === 'win32'
    ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : ['']
  for (const directory of searchDirs(env)) {
    for (const extension of extensions) {
      const candidate = join(directory, adapters[provider].binary + (extension && !extname(adapters[provider].binary) ? extension : ''))
      if (executable(candidate)) return candidate
    }
  }
  return undefined
}
