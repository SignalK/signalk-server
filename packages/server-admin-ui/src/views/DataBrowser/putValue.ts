import { pathToUrlSegments } from './pathUtils'

export type PutOutcome =
  | { result: 'completed' }
  | {
      result: 'failed'
      statusCode?: number
      message?: string
      /** Set when several handlers serve the path and none was named. */
      sources?: string[]
    }
  | { result: 'unanswered' }

interface Reply {
  state: string
  statusCode: number
  message?: string
  href?: string
  sources?: unknown
}

// A handler that answers PENDING reports the outcome later through the
// request it was given, which the server keeps for the client to read.
const REQUEST_POLL_INTERVAL_MS = 1000
const REQUEST_POLL_ATTEMPTS = 30
// A handler whose answer never settles holds the PUT response back, so
// each exchange gets a deadline. Giving up does not cancel the action.
const EXCHANGE_TIMEOUT_MS = 30000

const HTTP_SUCCESS_MIN = 200
const HTTP_SUCCESS_MAX = 299

const LINK = /<a\b[^>]*>(.*?)<\/a>/gi

// A reply that names no status of its own, such as a rate limiter's,
// ends with the status of the response that carried it.
async function readReply(res: Response): Promise<Reply> {
  const text = await res.text()
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed !== null && typeof parsed === 'object') {
      return { state: 'COMPLETED', statusCode: res.status, ...parsed }
    }
  } catch {
    // Errors raised before the request reaches a handler are plain text,
    // and the security layer's carry a login link as HTML.
  }
  return {
    state: 'COMPLETED',
    statusCode: res.status,
    message: text.replace(LINK, '$1').trim() || res.statusText
  }
}

async function exchange(url: string, init: RequestInit): Promise<Reply> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), EXCHANGE_TIMEOUT_MS)
  try {
    return await readReply(
      await fetch(url, { ...init, signal: controller.signal })
    )
  } finally {
    clearTimeout(timer)
  }
}

function outcomeOf(reply: Reply): PutOutcome {
  if (reply.state === 'PENDING') return { result: 'unanswered' }
  const { statusCode, message, sources } = reply
  if (statusCode >= HTTP_SUCCESS_MIN && statusCode <= HTTP_SUCCESS_MAX) {
    return { result: 'completed' }
  }
  return Array.isArray(sources) &&
    sources.length > 0 &&
    sources.every((s) => typeof s === 'string')
    ? { result: 'failed', statusCode, message, sources }
    : { result: 'failed', statusCode, message }
}

/**
 * Sends a PUT for a path of the own vessel and waits for its outcome.
 * `source` names the handler, for a path that several handlers serve.
 */
export async function putValue(
  path: string,
  value: unknown,
  source?: string
): Promise<PutOutcome> {
  try {
    let reply = await exchange(
      `/signalk/v1/api/vessels/self/${pathToUrlSegments(path)}`,
      {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          source === undefined ? { value } : { value, source }
        )
      }
    )
    const href = reply.href
    for (
      let attempt = 0;
      reply.state === 'PENDING' && href && attempt < REQUEST_POLL_ATTEMPTS;
      attempt++
    ) {
      await new Promise((resolve) =>
        setTimeout(resolve, REQUEST_POLL_INTERVAL_MS)
      )
      reply = await exchange(href, { credentials: 'include' })
    }
    return outcomeOf(reply)
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { result: 'unanswered' }
    }
    return {
      result: 'failed',
      message: err instanceof Error ? err.message : String(err)
    }
  }
}
