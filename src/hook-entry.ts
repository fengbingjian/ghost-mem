import { lstatSync, mkdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { resolveContext, snapshot } from './config.js'
import { loadMachine } from './machine-file.js'
import { redact } from './security/redact.js'
import { atomic, home, now, uuid } from './util.js'

const events = {
  'claude-code': { Stop: 'stop', PreCompact: 'pre_compact', SessionEnd: 'session_end' },
  'gemini-cli': { AfterAgent: 'stop', PreCompress: 'pre_compact', SessionEnd: 'session_end' },
  'codex-cli': { Stop: 'stop', PreCompact: 'pre_compact', SessionEnd: 'session_end' },
} as const

function cleanString(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength &&
    !/\p{Cc}/u.test(value) && redact(value) === value
}

function absolutePath(value: unknown): value is string {
  return cleanString(value, 4096) && isAbsolute(value)
}

async function readInput(): Promise<Record<string, unknown> | undefined> {
  if (process.stdin.isTTY) return
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > 8 * 1024 * 1024) return
    chunks.push(chunk)
  }
  const input: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
}

function flag(name: string) {
  const index = process.argv.indexOf(name, 2)
  return index === -1 ? undefined : process.argv[index + 1]
}

async function capture() {
  const source = flag('--source')
  if (source !== 'claude-code' && source !== 'gemini-cli' && source !== 'codex-cli') return
  const gemini = source === 'gemini-cli'
  try {
    const eventArg = flag('--event')
    const configured = Object.entries(events[source]).find(([name, normalized]) =>
      eventArg === normalized || eventArg === name)
    if (!configured) return
    const input = await readInput()
    if (!input) return
    const [hookName, event] = configured
    if (input.hook_event_name !== undefined && input.hook_event_name !== hookName) return
    const { cwd, session_id, transcript_path } = input
    if (!cleanString(session_id, 256) || !/^[a-zA-Z0-9_][a-zA-Z0-9._:-]*$/.test(session_id) || !absolutePath(cwd)) return
    if (!absolutePath(transcript_path)) {
      if (gemini && (transcript_path == null || transcript_path === '')) {
        process.stderr.write('GhostMem Gemini capture skipped because transcript_path is unavailable. Use ghostmem ingest to archive a transcript manually.\n')
      }
      return
    }
    let capturedMachineId: string | undefined
    try { capturedMachineId = loadMachine().machine_id } catch { /* machine.json is created lazily by the first SQLite opener */ }
    const config = snapshot()
    if (
      !config.config.hooks.enabled ||
      config.config.hooks.agents[source] === false
    )
      return
    const context = resolveContext(cwd, config)
    if (context.status !== 'linked') return

    const id = uuid()
    const envelope = {
      id,
      version: 1,
      source,
      event,
      external_session_id: session_id,
      cwd,
      captured_project_id: context.project.id,
      ...(capturedMachineId ? { captured_machine_id: capturedMachineId } : {}),
      transcript_path,
      ts: now(),
    }
    const inbox = join(home, 'inbox')
    mkdirSync(inbox, { recursive: true, mode: 0o700 })
    if (!lstatSync(inbox).isDirectory()) return
    atomic(join(inbox, `${id}.json`), JSON.stringify(envelope))
  } catch {
    // Hook stdin and exception messages may contain sensitive data.
  } finally {
    if (gemini) process.stdout.write('{}\n')
  }
}

await capture()
