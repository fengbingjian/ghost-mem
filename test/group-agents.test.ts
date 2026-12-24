import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, expect, test } from 'vitest'

const cli = resolve('dist/cli.js')
const hookEntry = resolve('dist/hook-entry.js')
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function setupHome(label: string) {
  const root = mkdtempSync(join(tmpdir(), `ghostmem-${label}-`))
  dirs.push(root)
  const userHome = join(root, 'home'), stateHome = join(root, 'state'), logs = join(root, 'logs')
  for (const dir of [userHome, stateHome, logs]) mkdirSync(dir, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: userHome,
    GHOSTMEM_HOME: stateHome,
    GHOSTMEM_CWD: '',
    GHOSTMEM_PROJECT: '',
    NODE_ENV: 'test',
  }
  delete env.CLAUDE_CONFIG_DIR
  delete env.CODEX_HOME
  delete env.GHOSTMEM_FAULT
  delete env.GHOSTMEM_PAUSE
  return { root, userHome, stateHome, logs, env }
}
function createRepo(dir: string, name: string) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`)
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  git('init', '-b', 'main')
  git('add', '.')
  const tree = git('write-tree')
  const head = git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit-tree', tree, '-m', 'init')
  git('update-ref', 'refs/heads/main', head)
  return dir
}
function gitStatus(repo: string) {
  const result = spawnSync('git', ['-C', repo, 'status', '--porcelain=v1', '-uall'], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}
function cliResult(env: NodeJS.ProcessEnv, cwd: string, args: string[], input?: string) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd, env, input, encoding: 'utf8', timeout: 25_000,
  })
}
function cliOk(env: NodeJS.ProcessEnv, cwd: string, args: string[], input?: string) {
  const result = cliResult(env, cwd, args, input)
  expect(result.status, result.stderr).toBe(0)
  return result.stdout
}
function cliJson(env: NodeJS.ProcessEnv, cwd: string, args: string[]) {
  const stdout = cliOk(env, cwd, args)
  return JSON.parse(stdout)
}

test('A39 per-agent hook switches skip inject and hook capture only for the disabled source', () => {
  const f = setupHome('agents')
  const project = createRepo(join(f.root, 'project'), 'agent-demo')
  cliJson(f.env, project, ['link', project, '--project', 'agent-demo', '--mode', 'full'])
  const memory = cliJson(f.env, project, [
    'add', '--cwd', project, '--title', 'Agent Toggle Rule',
    '--content', 'AGENTTOGGLEMARKER9X always enabled by default', '--tier', 'core',
  ])
  expect(memory.status).toBe('active')

  const enabledClaude = cliOk(f.env, project, ['inject', '--source', 'claude-code', '--cwd', project])
  expect(enabledClaude).toContain('Agent Toggle Rule')

  expect(cliJson(f.env, project, ['config', 'set', 'hooks.agents.claude-code', 'false'])).toBe(false)
  expect(cliJson(f.env, project, ['config', 'get', 'hooks.agents.claude-code'])).toBe(false)
  expect(cliJson(f.env, project, ['config', 'get', 'hooks.agents.gemini-cli'])).toBe(true)
  expect(cliJson(f.env, project, ['config', 'get', 'hooks.agents.codex-cli'])).toBe(true)

  const disabledClaude = cliResult(f.env, project, ['inject', '--source', 'claude-code', '--cwd', project])
  expect(disabledClaude.status, disabledClaude.stderr).toBe(0)
  expect(disabledClaude.stdout).toBe('')
  const geminiStillEnabled = cliJson(f.env, project, ['inject', '--source', 'gemini-cli', '--cwd', project])
  expect(geminiStillEnabled.hookSpecificOutput.additionalContext).toContain('Agent Toggle Rule')

  const transcript = join(f.root, 'transcript.jsonl')
  writeFileSync(transcript, '{}\n')
  const inbox = join(f.stateHome, 'inbox')
  const capture = (source: string, event: string, hookName: string) =>
    spawnSync(process.execPath, [hookEntry, '--source', source, '--event', event], {
      cwd: project,
      env: f.env,
      input: JSON.stringify({
        cwd: project,
        session_id: 'agent-toggle-session',
        hook_event_name: hookName,
        transcript_path: transcript,
      }),
      encoding: 'utf8',
      timeout: 25_000,
    })
  const skippedCapture = capture('claude-code', 'Stop', 'Stop')
  expect(skippedCapture.status, skippedCapture.stderr).toBe(0)
  expect(skippedCapture.stdout).toBe('')
  expect(existsSync(inbox)).toBe(false)

  const geminiCapture = capture('gemini-cli', 'AfterAgent', 'AfterAgent')
  expect(geminiCapture.status, geminiCapture.stderr).toBe(0)
  expect(geminiCapture.stdout).toBe('{}\n')
  expect(existsSync(inbox)).toBe(true)
  expect(readdirSync(inbox)).toHaveLength(1)

  expect(cliJson(f.env, project, ['config', 'set', 'hooks.agents.claude-code', 'true'])).toBe(true)
  expect(cliOk(f.env, project, ['inject', '--source', 'claude-code', '--cwd', project])).toContain('Agent Toggle Rule')
  const restoredCapture = capture('claude-code', 'Stop', 'Stop')
  expect(restoredCapture.status, restoredCapture.stderr).toBe(0)
  expect(restoredCapture.stdout).toBe('')
  expect(readdirSync(inbox)).toHaveLength(2)
}, 35_000)

test('A40 multi-group collaboration projects group memories only to members with cleanup and restore', () => {
  const f = setupHome('groups')
  const frontend = createRepo(join(f.root, 'repos', 'frontend'), 'frontend')
  const backend = createRepo(join(f.root, 'repos', 'backend'), 'backend')
  const mobile = createRepo(join(f.root, 'repos', 'mobile-app'), 'mobile-app')
  const repos = [frontend, backend, mobile]
  for (const [dir, name] of [[frontend, 'frontend'], [backend, 'backend'], [mobile, 'mobile-app']] as const)
    expect(cliJson(f.env, f.root, ['link', dir, '--project', name, '--mode', 'full']).name).toBe(name)

  cliJson(f.env, f.root, ['config', 'set', 'projection.inline_doc_max_entries', '0'])
  const ecommerce = cliJson(f.env, f.root, ['group', 'create', 'ecommerce'])
  const web = cliJson(f.env, f.root, ['group', 'create', 'web-platform'])
  expect(ecommerce.slug).toBe('ecommerce')
  expect(web.slug).toBe('web-platform')
  for (const project of ['frontend', 'backend', 'mobile-app'])
    cliJson(f.env, f.root, ['group', 'add', 'ecommerce', '--project', project])
  for (const project of ['frontend', 'backend'])
    cliJson(f.env, f.root, ['group', 'add', 'web-platform', '--project', project])

  const webMarker = 'WEBPLATFORMSHAREDMARKER9X'
  const webMemory = cliJson(f.env, frontend, [
    'add', '--cwd', frontend, '--group', 'web-platform', '--title', 'Web Platform Shared Contract',
    '--content', `${webMarker} shared by frontend and backend only`, '--tier', 'core',
  ])
  expect(webMemory).toMatchObject({ status: 'active', scope_type: 'group', scope_id: web.id })
  const webFile = (repo: string) => join(repo, '.memory', 'groups', 'web-platform', 'conventions.md')
  expect(existsSync(webFile(frontend))).toBe(true)
  expect(existsSync(webFile(backend))).toBe(true)
  expect(existsSync(join(mobile, '.memory', 'groups', 'web-platform'))).toBe(false)
  expect(cliJson(f.env, f.root, ['search', webMarker, '--cwd', frontend]).some((item: any) => item.id === webMemory.id)).toBe(true)
  expect(cliJson(f.env, f.root, ['search', webMarker, '--cwd', backend]).some((item: any) => item.id === webMemory.id)).toBe(true)
  expect(cliJson(f.env, f.root, ['search', webMarker, '--cwd', mobile])).toEqual([])
  expect(cliOk(f.env, frontend, ['inject', '--cwd', frontend])).toContain('Web Platform Shared Contract')
  expect(cliOk(f.env, backend, ['inject', '--cwd', backend])).toContain('Web Platform Shared Contract')
  const mobileInject = cliOk(f.env, mobile, ['inject', '--cwd', mobile])
  expect(mobileInject).not.toContain('Web Platform Shared Contract')
  expect(mobileInject).not.toContain('groups/web-platform/')
  expect(readFileSync(join(mobile, '.memory', 'index.md'), 'utf8')).not.toContain('Web Platform Shared Contract')
  for (const repo of repos) expect(gitStatus(repo), repo).toBe('')

  const ecomMarker = 'ECOMMERCENEWSHAREDMARKER9X'
  const ecomMemory = cliJson(f.env, frontend, [
    'add', '--cwd', frontend, '--group', 'ecommerce', '--title', 'Ecommerce Shared Contract',
    '--content', `${ecomMarker} shared by every ecommerce member`, '--tier', 'core',
  ])
  expect(ecomMemory).toMatchObject({ status: 'active', scope_type: 'group', scope_id: ecommerce.id })
  const ecomFile = (repo: string) => join(repo, '.memory', 'groups', 'ecommerce', 'conventions.md')
  for (const repo of repos) {
    expect(existsSync(ecomFile(repo)), repo).toBe(true)
    expect(readFileSync(ecomFile(repo), 'utf8')).toContain('Ecommerce Shared Contract')
    expect(cliJson(f.env, f.root, ['search', ecomMarker, '--cwd', repo]).some((item: any) => item.id === ecomMemory.id)).toBe(true)
    expect(gitStatus(repo), repo).toBe('')
  }

  cliJson(f.env, f.root, ['group', 'remove', 'ecommerce', '--project', 'mobile-app'])
  expect(existsSync(ecomFile(mobile))).toBe(false)
  expect(existsSync(join(mobile, '.memory', 'groups', 'ecommerce'))).toBe(false)
  expect(cliJson(f.env, f.root, ['search', ecomMarker, '--cwd', mobile])).toEqual([])
  expect(cliOk(f.env, mobile, ['inject', '--cwd', mobile])).not.toContain('Ecommerce Shared Contract')
  expect(readFileSync(join(mobile, '.memory', 'index.md'), 'utf8')).not.toContain('Ecommerce Shared Contract')
  for (const repo of [frontend, backend]) {
    expect(existsSync(ecomFile(repo)), repo).toBe(true)
    expect(cliJson(f.env, f.root, ['search', ecomMarker, '--cwd', repo]).some((item: any) => item.id === ecomMemory.id)).toBe(true)
  }
  expect(cliJson(f.env, f.root, ['search', webMarker, '--cwd', mobile])).toEqual([])
  for (const repo of repos) expect(gitStatus(repo), repo).toBe('')

  cliJson(f.env, f.root, ['group', 'add', 'ecommerce', '--project', 'mobile-app'])
  expect(existsSync(ecomFile(mobile))).toBe(true)
  expect(readFileSync(ecomFile(mobile), 'utf8')).toContain('Ecommerce Shared Contract')
  expect(cliJson(f.env, f.root, ['search', ecomMarker, '--cwd', mobile]).some((item: any) => item.id === ecomMemory.id)).toBe(true)
  expect(cliOk(f.env, mobile, ['inject', '--cwd', mobile])).toContain('Ecommerce Shared Contract')
  expect(cliJson(f.env, f.root, ['search', webMarker, '--cwd', mobile])).toEqual([])
  expect(existsSync(join(mobile, '.memory', 'groups', 'web-platform'))).toBe(false)
  for (const repo of repos) expect(gitStatus(repo), repo).toBe('')

  const config = cliJson(f.env, f.root, ['config', 'show'])
  expect(config.groups.map((group: any) => group.slug).sort()).toEqual(['ecommerce', 'web-platform'])
  for (const name of ['frontend', 'backend', 'mobile-app']) {
    const project = config.projects.find((item: any) => item.name === name)
    expect(project.groups.includes(ecommerce.id), `${name} ecommerce`).toBe(true)
    expect(project.groups.includes(web.id), `${name} web-platform`).toBe(name !== 'mobile-app')
  }
}, 60_000)

test('A41 human CLI creates global and empty-group memories without any linked project', () => {
  const f = setupHome('human-scopes')
  const group = cliJson(f.env, f.root, ['group', 'create', 'empty-team'])
  expect(group.slug).toBe('empty-team')
  const globalMemory = cliJson(f.env, f.root, [
    'add', '--global', '--title', 'Global standalone rule', '--content', 'GLOBALSCOPEMARKER always applies',
  ])
  expect(globalMemory).toMatchObject({ scope_type: 'global', scope_id: 'global', tier: 'core', status: 'active', source: 'manual' })
  const groupMemory = cliJson(f.env, f.root, [
    'add', '--group', 'empty-team', '--title', 'Empty group rule', '--content', 'EMPTYGROUPSCOPEMARKER for future members',
  ])
  expect(groupMemory).toMatchObject({ scope_type: 'group', scope_id: group.id, tier: 'core', status: 'active', source: 'manual' })
  expect(cliJson(f.env, f.root, ['config', 'show']).projects).toEqual([])
}, 30_000)
