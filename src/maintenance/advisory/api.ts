import { z } from 'zod'
import { AdvisoryError } from './context.js'
import type { AdvisoryManager } from './manager.js'

export const advisoryRoute = /^\/api\/maintenance\/proposals\/([^/]+)\/advisory(?:\/(options|start|follow-up|cancel|reset|prefill))?$/
const bindingId = z.uuidv7()
const expectedVersion = z.int().positive()
const sessionGeneration = z.int().positive()
const selection = { bindingId, sessionGeneration, expectedTurn: z.int().nonnegative() }
const question = z.string().trim().min(1).max(2000)
const start = { bindingId, expectedVersion, expectedConfigHash: z.string().min(1).max(128), requestId: z.string().trim().min(1).max(128) }
const status = z.strictObject({ bindingId: bindingId.optional(), jobId: z.uuid().optional() })

export async function advisoryApi(manager: AdvisoryManager, route: RegExpExecArray, method: string, body: unknown, params: URLSearchParams) {
  const [, id, action] = route
  if (!z.uuidv7().safeParse(id).success) throw new AdvisoryError(404, 'Proposal unavailable')
  if (method !== (!action || action === 'options' ? 'GET' : 'POST')) throw new AdvisoryError(405, 'Method not allowed')
  if (action && params.size || params.size !== new Set(params.keys()).size) throw new AdvisoryError(400, 'Invalid advisory query')
  try {
    switch (action) {
      case 'options': return manager.options(id)
      case 'start': return manager.start(id, z.strictObject({ ...start, question: question.optional() }).parse(body))
      case 'follow-up': {
        const input = z.strictObject({ ...start, ...selection, question }).parse(body)
        return manager.start(id, input, input)
      }
      case 'cancel': {
        const input = z.strictObject({ jobId: z.uuid(), sessionGeneration }).parse(body)
        return manager.cancel(id, input.jobId, input.sessionGeneration)
      }
      case 'reset': return manager.review(id, z.strictObject(selection).parse(body))
      case 'prefill': {
        const input = z.strictObject({ ...selection, expectedVersion }).parse(body)
        try { return await manager.review(id, input, input.expectedVersion) }
        catch (error) {
          if (error instanceof AdvisoryError && error.status === 404) throw new AdvisoryError(409, 'Proposal changed')
          throw error
        }
      }
      default: {
        const query = status.parse(Object.fromEntries(params))
        return manager.status(id, query.bindingId, query.jobId)
      }
    }
  } catch (error) {
    if (error instanceof z.ZodError) throw new AdvisoryError(400, 'Invalid advisory request')
    throw error
  }
}
