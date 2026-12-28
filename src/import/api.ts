import { z } from 'zod'
import { detectAgents } from '../automation/queue.js'
import { snapshot } from '../config.js'
import { wakeExecutor } from '../daemon.js'
import type { DB } from '../db.js'
import { categories } from '../taxonomy.js'
import { apply, editProposal } from './review.js'
import { cancel, createSession, detail, listSessions, queueScan, session } from './sessions.js'
import { cleanup, maxChunk, maxFile, openFolder, upload } from './staging.js'

export async function importApi(db: DB, path: string, method: string, body: Record<string, unknown>, allowRoots: string[], params?: URLSearchParams) {
  if (path === '/api/import/options' && method === 'GET') {
    const snap = snapshot()
    const { projects, groups, templates, imports, background_agent } = snap.config
    return { agent: await detectAgents(snap, { refresh: params?.get('refresh') === '1' }), configHash: snap.hash, background_agent, imports, allowRoots, categories,
      projects, groups, templates, maxChunk, maxFile }
  }
  if (path === '/api/import/staging' && method === 'POST')
    return createSession(db, { ...body, sourceKind: 'staging' }, allowRoots)
  if (path === '/api/import/sessions') {
    if (method === 'GET') return { sessions: listSessions(db) }
    if (method === 'POST') return createSession(db, body, allowRoots)
  }
  const match = /^\/api\/import\/sessions\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/.exec(path)
  if (match) {
    const [, id, action, proposal] = match
    if (method === 'GET' && !action) return detail(db, id)
    if (method === 'PATCH' && action === 'proposals' && proposal) return editProposal(db, id, proposal, body)
    if (method === 'POST' && !proposal) {
      if (action === 'files' || action === 'chunks' || action === 'text') return upload(db, id, action, body)
      if (action === 'apply') return apply(db, id, body)
      if (action === 'scan') {
        const result = await queueScan(db, id, body, allowRoots)
        wakeExecutor()
        return result
      }
      z.strictObject({}).parse(body)
      if (action === 'cancel') return cancel(db, id)
      if (action === 'cleanup') return cleanup(db, id)
      if (action === 'open-folder') return openFolder(session(db, id))
    }
  }
  throw Object.assign(Error('Import endpoint not found'), { code: 'NOT_FOUND' })
}
