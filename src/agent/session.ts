import { randomUUID } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { atomic } from '../util.js'
import { privateDirectory } from './private-directory.js'
import { AgentError, type AgentProvider, type AgentSession } from './types.js'

const invalid = () => new AgentError('invalid_session', 'Missing, inconsistent or unsafe native session')
const maxBytes = 32 * 1024 * 1024

function history(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat?.isFile() || stat.nlink !== 1 || !stat.size || stat.size > maxBytes) throw invalid()
  return path
}

// OpenCode 2.6.7, user_version 0. Only the tables required by a private standalone session may contain rows.
const allowedTables = new Set(['session_v2', 'session_message', 'session_part', 'migration', 'project', 'space',
  'event_sequence', 'instruction_blob', 'instruction_state', 'kv'])
const credential = /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|oauth[-_]?account|credentials?|password|client[-_]?secret|authorization|secret[-_]?key|private[-_]?key)$/i
function checkKeys(value: unknown) {
  if (!value || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (credential.test(key)) throw invalid()
    checkKeys(child)
  }
}

function database(source: string, id: string, repo: string, target?: string) {
  const db = new DatabaseSync(history(source), { readOnly: true, allowExtension: false })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (db.prepare('PRAGMA user_version').get()?.user_version !== 0) throw invalid()
    const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    for (const { name } of tables) {
      if (typeof name !== 'string' || !/^[a-zA-Z0-9_]+$/.test(name)) throw invalid()
      if (!allowedTables.has(name) && db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get()) throw new AgentError('invalid_session', 'Unexpected native table: ' + name)
    }
    const rows = db.prepare('SELECT id, directory, version, model FROM session_v2').all()
    const session = rows[0]
    if (rows.length !== 1 || session.id !== id || session.directory !== repo || session.version !== '2.6.7') throw invalid()
    if (tables.some(t => t.name === 'kv') && db.prepare("SELECT 1 FROM kv WHERE key != 'project.icon.discovery_version' LIMIT 1").get()) throw invalid()
    for (const table of ['session_message', 'session_part', 'instruction_state']) {
      if (tables.some(t => t.name === table) && db.prepare(`SELECT 1 FROM ${table} WHERE session_id != ? LIMIT 1`).get(id)) throw invalid()
    }
    const model = JSON.parse(String(session.model))
    checkKeys(model)
    if (typeof model.providerID !== 'string' || typeof model.id !== 'string') throw invalid()
    for (const table of ['session_message', 'session_part']) {
      for (const row of db.prepare(`SELECT data FROM ${table}`).iterate()) {
        const data = JSON.parse(String(row.data))
        checkKeys(data)
        if (data.model && (data.model.providerID !== model.providerID || data.model.id !== model.id)) throw invalid()
      }
    }
    // VACUUM INTO includes committed WAL frames and produces a standalone database.
    if (target) db.prepare('VACUUM INTO ?').run(target)
    return model.providerID + '/' + model.id
  } finally { db.close() }
}

const piTypes = new Set(['message', 'model_change', 'thinking_level_change', 'compaction', 'branch_summary', 'session_info', 'label', 'custom_message'])
function checkTranscript(path: string, provider: AgentProvider, id: string, repo: string) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(history(path)))
  let matched = false, first = true, model: string | undefined
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    const entry = JSON.parse(line)
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
    checkKeys(entry)
    if (entry.cwd !== undefined && entry.cwd !== repo) throw invalid()
    if (entry.sessionId !== undefined && entry.sessionId !== id) throw invalid()
    if (provider === 'pi') {
      if (first) {
        if (entry.type !== 'session' || entry.id !== id || entry.cwd !== repo) throw invalid()
        matched = true
      } else {
        if (!piTypes.has(entry.type) || typeof entry.id !== 'string' || !entry.id || typeof entry.timestamp !== 'string' ||
          (entry.parentId !== null && typeof entry.parentId !== 'string')) throw invalid()
        if (entry.type === 'message') {
          if (!entry.message || typeof entry.message.role !== 'string' || !('content' in entry.message)) throw invalid()
          if (entry.message.role === 'assistant' && entry.message.provider && entry.message.model)
            model = entry.message.provider + '/' + entry.message.model
        }
        if (entry.type === 'model_change' && (typeof entry.provider !== 'string' || typeof entry.modelId !== 'string')) throw invalid()
      }
    } else {
      if (entry.sessionId === id) matched = true
      if (entry.type === 'assistant' && typeof entry.message?.model === 'string') model = entry.message.model
    }
    first = false
  }
  if (!matched) throw invalid()
  return model
}

function transcript(dir: string, id: string, provider: AgentProvider) {
  const names = readdirSync(dir).filter(name => name === id + '.jsonl' ||
    (provider === 'pi' && name.endsWith('_' + id + '.jsonl')))
  if (names.length !== 1) throw invalid()
  return history(join(dir, names[0]))
}

export function prepareSession(provider: AgentProvider, session: AgentSession, runRoot: string, repo: string, configuredHome: string) {
  const { resume } = session
  const id = session.id ?? (provider === 'opencode' ? undefined : randomUUID())
  if (resume && !session.id) throw invalid()
  if (provider !== 'opencode' && !z.uuid().safeParse(id).success) throw invalid()
  if (provider === 'opencode' && id && (!resume || !/^ses_[a-zA-Z0-9_-]{1,120}$/.test(id))) throw invalid()
  const home = dirname(dirname(runRoot))
  const dir = session.dir.startsWith(configuredHome + sep) ? join(home, session.dir.slice(configuredHome.length)) : session.dir
  if (resolve(session.dir) !== session.dir || !dir.startsWith(join(home, 'agent-sessions') + sep)) throw invalid()
  const check = () => privateDirectory(home, dir, false, repo)
  privateDirectory(home, dir, !resume, repo)
  const local = provider === 'pi' ? join(runRoot, 'sessions') : provider === 'claude'
    ? join(runRoot, 'claude', 'projects', repo.replace(/[^a-zA-Z0-9]/g, '-'))
    : join(runRoot, 'data', 'opencode')
  privateDirectory(home, local, true, repo)
  const name = provider === 'opencode' ? 'opencode.db' : id + '.jsonl'
  const stored = join(dir, name)
  let previousModel: string | undefined
  if (resume) {
    const target = join(local, name)
    copyFileSync(history(stored), target)
    chmodSync(target, 0o600)
    try {
      previousModel = provider === 'opencode' ? database(target, id!, repo) : checkTranscript(target, provider, id!, repo)
    } catch { throw invalid() }
  } else if (existsSync(stored)) throw invalid()
  return {
    invocation: { dir: local, id, resume }, previousModel,
    stage(reported?: string) {
      const nativeId = provider === 'pi' ? id! : reported
      if (!nativeId || (id && id !== (reported ?? nativeId)) || (provider === 'opencode' && !/^ses_[a-zA-Z0-9_-]{1,120}$/.test(nativeId)))
        throw invalid()
      try {
        check()
        privateDirectory(home, local, false, repo)
        const temporary = join(runRoot, 'history-' + randomUUID())
        let model: string | undefined
        if (provider === 'opencode') model = database(join(local, 'opencode.db'), nativeId, repo, temporary)
        else {
          const source = transcript(local, nativeId, provider)
          model = checkTranscript(source, provider, nativeId, repo)
          copyFileSync(source, temporary)
        }
        chmodSync(history(temporary), 0o600)
        const data = readFileSync(temporary)
        return { nativeId, model, commit() {
          check()
          const old = resume ? readFileSync(history(stored)) : undefined
          if (!resume && existsSync(stored)) throw invalid()
          atomic(stored, data, 0o600, check)
          return () => {
            check()
            if (old) atomic(stored, old, 0o600, check)
            else unlinkSync(stored)
          }
        } }
      } catch (cause) { throw new AgentError('invalid_session', 'Unsafe native session', { cause }) }
    },
  }
}
