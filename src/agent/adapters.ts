import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path'
import type { AgentProvider } from './types.js'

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

export function adapterInvocation(provider: AgentProvider, work: string, model: string, prompt: string): AdapterInvocation {
  const modelArgs = model ? ['--model', model] : []
  switch (provider) {
    case 'pi':
      return {
        args: ['--print', '--mode', 'json', ...PI_DENY, ...modelArgs],
        stdin: prompt, files: [], requiredHelp: adapters.pi.requiredHelp,
      }
    case 'claude':
      return {
        args: ['-p', '--output-format', 'json', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...modelArgs],
        stdin: prompt, files: [], requiredHelp: adapters.claude.requiredHelp,
      }
    case 'codex':
      return {
        args: ['exec', '-C', work, '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--json', '--color', 'never', ...modelArgs, '-'],
        stdin: prompt,
        files: [{
          relativePath: 'codex/config.toml',
          content: '# Isolated GhostMem read-only execution environment\n[mcp_servers]\n[features]\ncodex_hooks = false\n',
        }],
        requiredHelp: adapters.codex.requiredHelp,
      }
    case 'opencode':
      return {
        args: ['run', '--standalone', '--format', 'json', '--agent', 'ghostmem-readonly', '--archived', ...modelArgs, '--file', join(work, 'prompt.md'), OPENCODE_PROMPT_MESSAGE],
        stdin: '',
        files: [
          { relativePath: 'work/prompt.md', content: prompt },
          {
            relativePath: 'opencode/opencode.json',
            content: JSON.stringify({
              $schema: 'https://opencode.ai/config.json',
              mcp: {},
              tools: { '*': false },
              agent: {
                'ghostmem-readonly': {
                  mode: 'primary',
                  tools: { '*': false },
                  permission: { '*': 'deny' },
                },
              },
            }),
          },
        ],
        requiredHelp: adapters.opencode.requiredHelp,
      }
    case 'gemini':
      return {
        args: ['-p', '--output-format', 'json', '--approval-mode', 'plan', ...modelArgs],
        stdin: prompt,
        files: [{
          relativePath: 'home/.gemini/settings.json',
          content: JSON.stringify({ mcpServers: {}, tools: { allowed: [], exclude: ['*'] } }),
        }],
        requiredHelp: adapters.gemini.requiredHelp,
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

function executable(path: string) {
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
