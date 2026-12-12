import type { IRouter, Request, Response } from 'express'
import {
  AlertNotFoundError,
  AlertsProviderUnavailableError,
  InvalidAlertRequestError,
  isAlertsError,
  type AlertActor,
  type AlertFilter,
  type AlertHistoryQuery,
  type AlertsApi,
  type AlertsErrorCode,
  type RaiseAlertRequest,
  type SourceRef
} from '@signalk/server-api'
import {
  AcknowledgeAlertRequestSchema,
  AlertConditionRequestSchema,
  EscalateAlertRequestSchema,
  SilenceAlertRequestSchema
} from '@signalk/server-api/typebox'
import type { TSchema, Static } from '@sinclair/typebox'
import { createDebug } from '../../debug'
import { Responses } from '..'
import { check } from '../validate'
import { ALERTS_API_SOURCE, type AlertsApiRegistry } from './registry'

const debug = createDebug('signalk-server:api:alerts')

export const ALERTS_API_PATH = '/signalk/v2/api/alerts'

/** The authenticated principal the security middleware attaches. */
interface SkRequest extends Request {
  skPrincipal?: { identifier: string }
}

const HTTP_BAD_REQUEST = 400
const HTTP_NOT_FOUND = 404
const HTTP_CONFLICT = 409
const HTTP_INTERNAL_ERROR = 500
const HTTP_UNAVAILABLE = 503

/**
 * The response status of every alerts error. A `Record` so that a new code
 * cannot be added to server-api without a status here.
 */
const ERROR_STATUS: Record<AlertsErrorCode, number> = {
  ALERT_NOT_FOUND: HTTP_NOT_FOUND,
  INVALID_ESCALATION: HTTP_BAD_REQUEST,
  INVALID_SILENCE_DURATION: HTTP_BAD_REQUEST,
  ALERT_LIMIT_REACHED: HTTP_CONFLICT,
  INVALID_HISTORY_CURSOR: HTTP_BAD_REQUEST,
  INVALID_ALERT_PATH: HTTP_BAD_REQUEST,
  INVALID_ALERT_PRIORITY: HTTP_BAD_REQUEST,
  INVALID_ALERT_DESCRIPTION: HTTP_BAD_REQUEST,
  INVALID_ALERT_REQUEST: HTTP_BAD_REQUEST,
  ALERT_OCCURRENCE_MISMATCH: HTTP_CONFLICT,
  ALERTS_PROVIDER_UNAVAILABLE: HTTP_UNAVAILABLE,
  // Registration happens inside the server, never in answer to a request.
  ALERTS_PROVIDER_ALREADY_REGISTERED: HTTP_INTERNAL_ERROR
}

const INTEGER = /^-?\d+$/

function failure(statusCode: number, message: string) {
  return { state: 'FAILED', statusCode, message }
}

/** Answer a failed request from the error's code, never its class or text. */
function fail(res: Response, error: unknown): void {
  if (isAlertsError(error)) {
    const status = ERROR_STATUS[error.code]
    res.status(status).json(failure(status, error.message))
    return
  }
  console.error('Alerts API request failed:', error)
  res
    .status(HTTP_INTERNAL_ERROR)
    .json(failure(HTTP_INTERNAL_ERROR, 'Internal server error.'))
}

function body<S extends TSchema>(
  schema: S,
  req: Request,
  name: string
): Static<S> {
  const result = check(schema, req.body ?? {}, name)
  if (!result.ok) {
    throw new InvalidAlertRequestError(result.error)
  }
  return result.value
}

/**
 * Copy the named query parameters, turning the strings Express parses into
 * the types the schemas expect where they read as one. A string that does
 * not convert is left as it is, for the schema check to reject by name.
 */
function coerceQuery(
  query: Request['query'],
  booleans: readonly string[],
  integers: readonly string[],
  strings: readonly string[]
): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of strings) {
    if (query[key] !== undefined) {
      result[key] = query[key]
    }
  }
  for (const key of booleans) {
    const value = query[key]
    if (value !== undefined) {
      result[key] = value === 'true' ? true : value === 'false' ? false : value
    }
  }
  for (const key of integers) {
    const value = query[key]
    if (value !== undefined) {
      result[key] =
        typeof value === 'string' && INTEGER.test(value) ? Number(value) : value
    }
  }
  return result
}

/**
 * Mount the alerts REST routes. Every route but `/status` answers 503 while
 * no alerts provider is registered; `/status` is how a client learns why.
 *
 * Routes go through the registry's validated facade with the requesting
 * principal as the actor, so REST and plugins are checked and audited alike.
 */
export function initAlertsRoutes(
  app: IRouter,
  registry: AlertsApiRegistry
): void {
  const api = (req: Request): AlertsApi => {
    const userId = (req as SkRequest).skPrincipal?.identifier
    const actor: AlertActor =
      userId === undefined
        ? { $source: ALERTS_API_SOURCE as SourceRef }
        : { $source: ALERTS_API_SOURCE as SourceRef, userId }
    return registry.api(() => actor)
  }

  const route =
    (handler: (req: Request, res: Response) => Promise<void> | void) =>
    async (req: Request, res: Response) => {
      debug.enabled && debug(`** ${req.method} ${req.path}`)
      try {
        if (!registry.hasProvider()) {
          throw new AlertsProviderUnavailableError()
        }
        await handler(req, res)
      } catch (error) {
        fail(res, error)
      }
    }

  // Static routes first: Express matches in registration order, and /status
  // would otherwise arrive as an alert id.
  app.get(`${ALERTS_API_PATH}/status`, (req: Request, res: Response) => {
    debug.enabled && debug(`** ${req.method} ${req.path}`)
    res.status(200).json(registry.status())
  })

  app.get(
    `${ALERTS_API_PATH}/history`,
    route(async (req, res) => {
      const query = coerceQuery(
        req.query,
        [],
        ['limit'],
        ['from', 'to', 'alertId', 'path', 'context', 'eventType', 'before']
      )
      res
        .status(200)
        .json(await api(req).history(query as unknown as AlertHistoryQuery))
    })
  )

  app.get(
    ALERTS_API_PATH,
    route((req, res) => {
      const filter = coerceQuery(
        req.query,
        ['stale'],
        [],
        ['state', 'priority', 'group']
      )
      res.status(200).json(api(req).list(filter as unknown as AlertFilter))
    })
  )

  app.post(
    ALERTS_API_PATH,
    route(async (req, res) => {
      res
        .status(201)
        .json(await api(req).raise((req.body ?? {}) as RaiseAlertRequest))
    })
  )

  app.post(
    `${ALERTS_API_PATH}/silence-all`,
    route(async (req, res) => {
      await api(req).silenceAll()
      res.status(200).json(Responses.ok)
    })
  )

  app.get(
    `${ALERTS_API_PATH}/:id`,
    route((req, res) => {
      const alert = api(req).get(req.params.id)
      if (!alert) {
        throw new AlertNotFoundError(req.params.id)
      }
      res.status(200).json(alert)
    })
  )

  app.post(
    `${ALERTS_API_PATH}/:id/acknowledge`,
    route(async (req, res) => {
      const { occurrence } = body(
        AcknowledgeAlertRequestSchema,
        req,
        'acknowledge request'
      )
      res
        .status(200)
        .json(
          await api(req).acknowledge(
            req.params.id,
            occurrence === undefined ? {} : { occurrence }
          )
        )
    })
  )

  app.post(
    `${ALERTS_API_PATH}/:id/silence`,
    route(async (req, res) => {
      const { duration } = body(
        SilenceAlertRequestSchema,
        req,
        'silence request'
      )
      res.status(200).json(await api(req).silence(req.params.id, duration))
    })
  )

  app.post(
    `${ALERTS_API_PATH}/:id/escalate`,
    route(async (req, res) => {
      const { priority } = body(
        EscalateAlertRequestSchema,
        req,
        'escalate request'
      )
      res.status(200).json(await api(req).escalate(req.params.id, priority))
    })
  )

  app.put(
    `${ALERTS_API_PATH}/:id/condition`,
    route(async (req, res) => {
      const { active } = body(
        AlertConditionRequestSchema,
        req,
        'condition request'
      )
      const alerts = api(req)
      if (active) {
        // An active condition on an alert that exists is what raising it
        // again means, and raising needs the whole alert, so this only
        // reports the current state.
        const alert = alerts.get(req.params.id)
        if (!alert) {
          throw new AlertNotFoundError(req.params.id)
        }
        res
          .status(200)
          .json({ alert, cleared: false, previousState: alert.state })
        return
      }
      res.status(200).json(await alerts.clearCondition(req.params.id))
    })
  )
}
