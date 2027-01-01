import { Request, Response, Application } from 'express'
import {
  Context,
  Path,
  SignalKResourceType,
  SourceRef
} from '@signalk/server-api'
import { get as _get, isEqual, set as _set } from 'lodash'
import { createDebug } from './debug'
import {
  createRequest,
  updateRequest,
  Reply,
  RequestState
} from './requestResponse'
import * as skConfig from './config/config'
import { ConfigApp } from './config/config'
import { getMetadata, removeMetadataFields } from '@signalk/path-metadata'
import {
  narrowToListedCategory,
  resolveDisplayUnits,
  stripResolvedDisplayUnits,
  validateCategoryAssignment
} from './unitpreferences'
import { DisplayUnitsMetadata } from './unitpreferences/types'
import { WithSecurityStrategy } from './security'
import { wildcard } from './wildcardRoutes'
import type { ResourcesApi } from './api/resources'
import { ValidationError } from './api/resources/validate'

const debug = createDebug('signalk-server:put')

interface WsInterface {
  canHandlePut: (path: string, source: string | undefined) => boolean
  handlePut: (
    requestId: string,
    context: string,
    path: string,
    source: string | undefined,
    value: unknown
  ) => Promise<Reply>
}

interface PutAppInterfaces {
  ws?: WsInterface
  [key: string]: unknown
}

interface PutApp extends Application {
  config: ConfigApp['config']
  intervals: NodeJS.Timeout[]
  interfaces: PutAppInterfaces
  signalk: ConfigApp['signalk']
  handleMessage: ConfigApp['handleMessage']
  securityStrategy: WithSecurityStrategy['securityStrategy']
  registerActionHandler?: typeof registerActionHandler
  deRegisterActionHandler?: typeof deRegisterActionHandler
}

interface PathApp {
  intervals: NodeJS.Timeout[]
  interfaces: PutAppInterfaces
  config: ConfigApp['config']
  securityStrategy: WithSecurityStrategy['securityStrategy']
  resourcesApi?: ResourcesApi
}

interface NotificationApp {
  signalk: ConfigApp['signalk']
  handleMessage: ConfigApp['handleMessage']
}

const pathPrefix = '/signalk'
const versionPrefix = '/v1'
const apiPathPrefix = pathPrefix + versionPrefix + '/api/'

type ActionCallback = (reply: ActionResult) => void

interface ActionResult {
  state: RequestState | 'SUCCESS' | 'FAILURE' | 'PENDING'
  statusCode?: number
  message?: string
}

type ActionHandler = (
  context: string,
  path: string,
  value: unknown,
  callback: ActionCallback
) => ActionResult | Promise<ActionResult> | void

type DeleteHandler = (
  context: string,
  path: string,
  callback: ActionCallback
) => ActionResult | void

interface ActionHandlers {
  [context: string]: {
    [path: string]: {
      [source: string]: ActionHandler
    }
  }
}

interface PutBody {
  value: unknown
  source?: string
}

interface SkRequest extends Request {
  skPrincipal?: {
    identifier: string
  }
}

// Metadata is stored per path but resolved per user, so the handler needs the
// requesting user that the generic ActionHandler signature does not carry.
type MetaActionHandler = (
  ...args: [...Parameters<ActionHandler>, username?: string]
) => ReturnType<ActionHandler>

function canChangeRenderer(app: PathApp, req?: SkRequest | null): boolean {
  return (
    !req ||
    app.securityStrategy.isDummy() ||
    app.securityStrategy.hasAdminAccess?.(req) === true
  )
}

const RENDERER_PERMISSION_MESSAGE = 'Only an admin can set or change a renderer'

const actionHandlers: ActionHandlers = {}
let putMetaHandler: MetaActionHandler
let deleteMetaHandler: DeleteHandler
let putNotificationHandler: (
  context: string,
  path: string,
  value: unknown
) => ActionResult

// The registry has no entry for a path a plugin invents when the base delta
// was saved but its registry update never happened (a failed file write in
// setDefaultMetadata), so a delete still broadcasts an object.
function metadataForBroadcast(metaPath: string): Record<string, unknown> {
  return (
    (getMetadata('vessels.self.' + metaPath) as
      Record<string, unknown> | undefined) ?? {}
  )
}

// Drop a deleted metadata field from the live self leaf. Metadata is merged
// onto value-bearing leaves in the full model, so deleting it from the
// registry alone would leave the field stuck on the tree leaf.
const UPDATE_CONTRACTS: ReadonlySet<string> = new Set(['periodic', 'event'])

function removeLeafMetaField(app: PutApp, metaPath: string, name: string) {
  const leaf = _get(app.signalk.self, metaPath) as
    { meta?: Record<string, unknown> } | undefined
  if (leaf?.meta) {
    delete leaf.meta[name]
  }
}

export function start(app: PutApp): void {
  app.registerActionHandler = registerActionHandler
  app.deRegisterActionHandler = deRegisterActionHandler

  app.delete(wildcard(apiPathPrefix), function (req: SkRequest, res: Response) {
    let path = String(req.path).replace(apiPathPrefix, '')

    path = path.replace(/\/$/, '').replace(/\//g, '.')

    const parts = path.length > 0 ? path.split('.') : []

    if (parts.length < 3) {
      res.status(400).send('invalid path')
      return
    }

    const context = `${parts[0]}.${parts[1]}`
    const skpath = parts.slice(2).join('.')

    deletePath(app, context, skpath, req)
      .then((reply) => {
        res.status(reply.statusCode)
        res.json(reply)
      })
      .catch((err) => {
        console.error(err)
        res.status(500).send(err.message)
      })
  })

  app.put(wildcard(apiPathPrefix), function (req: SkRequest, res: Response) {
    let path = String(req.path).replace(apiPathPrefix, '')

    const value = req.body as PutBody

    if (value.value === undefined) {
      res.status(400).send('input is missing a value')
      return
    }

    path = path.replace(/\/$/, '').replace(/\//g, '.')

    const parts = path.length > 0 ? path.split('.') : []

    if (parts.length < 3) {
      res.status(400).send('invalid path')
      return
    }

    const context = `${parts[0]}.${parts[1]}`
    const skpath = parts.slice(2).join('.')

    putPath(app, context, skpath, value, req)
      .then((reply) => {
        res.status(reply.statusCode)
        res.json(reply)
      })
      .catch((err) => {
        console.error(err)
        res.status(500).send(err.message)
      })
  })

  putMetaHandler = (context, path, value, cb, username) => {
    const parts = path.split('.')
    let metaPath = path
    let metaValue = value as Record<string, unknown>

    // A PUT of one field states that field on purpose; only a PUT of the
    // whole metadata object can be echoing back what the client was shown.
    const singleField = parts[parts.length - 1] !== 'meta'
    if (singleField) {
      const name = parts[parts.length - 1]
      metaPath = parts.slice(0, parts.length - 2).join('.')

      metaValue = {
        ...app.config.baseDeltaEditor.getMeta(context, metaPath),
        [name]: value
      }
    } else {
      metaPath = parts.slice(0, parts.length - 1).join('.')
    }

    const submittedContract = singleField
      ? parts[parts.length - 1] === 'updateContract'
        ? value
        : undefined
      : metaValue.updateContract
    if (
      submittedContract !== undefined &&
      !UPDATE_CONTRACTS.has(submittedContract as string)
    ) {
      return {
        state: 'COMPLETED' as RequestState,
        statusCode: 400,
        message: `updateContract must be one of ${[...UPDATE_CONTRACTS].join(', ')}`
      }
    }

    // Validate displayUnits.category if present
    const displayUnits = metaValue.displayUnits as
      { category?: string } | undefined
    if (displayUnits?.category) {
      const schemaMeta = getMetadata('vessels.self.' + metaPath) as Record<
        string,
        unknown
      > | null
      // Allow override: use PUT's units if provided, otherwise use schema's units
      const pathSiUnit =
        (metaValue.units as string | undefined) ||
        (schemaMeta?.units as string | undefined)
      const validationError = validateCategoryAssignment(
        pathSiUnit,
        displayUnits.category
      )
      if (validationError) {
        return {
          state: 'COMPLETED' as RequestState,
          statusCode: 400,
          message: validationError
        }
      }
    }

    const previousMeta = app.config.baseDeltaEditor.getMeta(context, metaPath)

    // A client that sends back the metadata it was shown includes what the
    // path inherits: the specification's fields, the contract its subtree
    // declares and what a plugin supplied in a meta delta. Stored, each would
    // become an override that pins the path to today's value as if the user
    // had chosen it, and a later change from the plugin or the server would
    // no longer apply. Display units have their own handling below.
    if (!singleField) {
      const inherited = (getMetadata('vessels.self.' + metaPath) ??
        {}) as Record<string, unknown>
      const saved = (previousMeta ?? {}) as Record<string, unknown>
      for (const key of Object.keys(metaValue)) {
        if (
          key !== 'displayUnits' &&
          // A timeout of 'auto' takes effect only once stored.
          !(key === 'timeout' && typeof inherited[key] !== 'number') &&
          saved[key] === undefined &&
          inherited[key] !== undefined &&
          isEqual(metaValue[key], inherited[key])
        ) {
          delete metaValue[key]
        }
      }
    }

    // set empty zones array explicitly to null
    for (const prop in metaValue) {
      if (
        Array.isArray(metaValue[prop]) &&
        (metaValue[prop] as unknown[]).length === 0
      ) {
        metaValue[prop] = null
      }
    }

    if (metaValue.displayUnits) {
      // An echoed resolution is told from an override in the category it was
      // resolved in, so the category is narrowed only afterwards.
      const stored = stripResolvedDisplayUnits(
        metaValue.displayUnits as DisplayUnitsMetadata,
        (previousMeta as { displayUnits?: DisplayUnitsMetadata } | null)
          ?.displayUnits,
        username
      )
      metaValue.displayUnits =
        stored && narrowToListedCategory(metaPath, stored)
    }

    // Everything sent back was inherited and nothing is stored yet, so there
    // is nothing of the user's own to store.
    if (Object.keys(metaValue).length > 0 || previousMeta) {
      app.config.baseDeltaEditor.setMeta(context, metaPath, metaValue)
    }

    // Remove fields that were deleted from the in-memory metadata registry
    // so they don't get re-injected via the spread below
    if (previousMeta) {
      removeMetadataFields(
        'vessels.self.' + metaPath,
        Object.keys(previousMeta).filter((key) => !(key in metaValue))
      )
    }
    const full_meta = getMetadata('vessels.self.' + metaPath) as Record<
      string,
      unknown
    >

    // The delta is resolved with its override named, because the metadata
    // registry and each WebSocket connection resolve it again and need the
    // override to tell a path-specific unit from this user's preset.
    const metaUpdate: Record<string, unknown> = { ...full_meta, ...metaValue }
    if (metaValue.displayUnits) {
      const resolved = resolveDisplayUnits(
        metaValue.displayUnits as DisplayUnitsMetadata,
        (metaValue.units ?? full_meta?.units) as string | undefined,
        username,
        true
      )
      if (resolved) {
        metaUpdate.displayUnits = resolved
      }
    }

    app.handleMessage('defaults', {
      context: 'vessels.self' as Context,
      updates: [
        {
          meta: [
            {
              path: metaPath as Path,
              value: metaUpdate
            }
          ]
        }
      ]
    })

    if (app.config.hasOldDefaults) {
      let data: Record<string, unknown>

      try {
        data = skConfig.readDefaultsFile(app as unknown as ConfigApp) as Record<
          string,
          unknown
        >
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
          data = {}
        } else {
          console.error(e)
          cb({ state: 'FAILURE', message: 'Unable to read defaults file' })
          return
        }
      }

      // Write the merged, normalized object rather than the request value:
      // for a single-field PUT the raw value carries none of the
      // displayUnits stripping or empty-array normalization done above.
      _set(data, context + '.' + metaPath + '.meta', metaValue)

      skConfig.writeDefaultsFile(
        app as unknown as ConfigApp,
        data,
        (err: Error | null) => {
          if (err) {
            cb({ state: 'FAILURE', message: 'Unable to save to defaults file' })
          } else {
            cb({ state: 'SUCCESS' })
          }
        }
      )
    } else {
      skConfig
        .writeBaseDeltasFile(app as unknown as ConfigApp)
        .then(() => {
          cb({ state: 'SUCCESS' })
        })
        .catch(() => {
          cb({ state: 'FAILURE', message: 'Unable to save to defaults file' })
        })
    }

    return { state: 'PENDING' }
  }

  deleteMetaHandler = (context, path, cb) => {
    const parts = path.split('.')
    let metaPath = path
    let full_meta: Record<string, unknown>

    if (parts[parts.length - 1] !== 'meta') {
      const name = parts[parts.length - 1]
      metaPath = parts.slice(0, parts.length - 2).join('.')

      const metaValue: Record<string, unknown> = {
        ...app.config.baseDeltaEditor.getMeta(context, metaPath)
      }

      if (typeof metaValue[name] === 'undefined') {
        return { state: 'COMPLETED', statusCode: 404 }
      }

      delete metaValue[name]

      removeMetadataFields('vessels.self.' + metaPath, [name])
      full_meta = metadataForBroadcast(metaPath)

      removeLeafMetaField(app, metaPath, name)

      app.config.baseDeltaEditor.setMeta(context, metaPath, metaValue)

      if (Object.keys(metaValue).length === 0) {
        app.config.baseDeltaEditor.removeMeta(context, metaPath)
      }
    } else {
      metaPath = parts.slice(0, parts.length - 1).join('.')

      const metaValue = app.config.baseDeltaEditor.getMeta(context, metaPath)

      if (!metaValue) {
        return { state: 'COMPLETED', statusCode: 404 }
      }

      removeMetadataFields('vessels.self.' + metaPath, Object.keys(metaValue))
      Object.keys(metaValue).forEach((key) => {
        removeLeafMetaField(app, metaPath, key)
      })
      full_meta = metadataForBroadcast(metaPath)

      app.config.baseDeltaEditor.removeMeta(context, metaPath)
    }

    app.handleMessage('defaults', {
      context: 'vessels.self' as Context,
      updates: [
        {
          meta: [
            {
              path: metaPath as Path,
              value: full_meta
            }
          ]
        }
      ]
    })

    skConfig
      .writeBaseDeltasFile(app as unknown as ConfigApp)
      .then(() => {
        cb({ state: 'COMPLETED', statusCode: 200 })
      })
      .catch(() => {
        cb({
          state: 'COMPLETED',
          statusCode: 502,
          message: 'Unable to save to defaults file'
        })
      })

    return { state: 'PENDING' }
  }

  putNotificationHandler = (context, path, value) => {
    return putNotification(app, context, path, value)
  }
}

export function deletePath(
  app: PathApp,
  contextParam: string | null,
  path: string,
  req?: SkRequest | null,
  requestId?: string | null,
  updateCb?: (reply: Reply) => void
): Promise<Reply> {
  const context = contextParam || 'vessels.self'
  debug('received delete %s %s', context, path)
  return new Promise((resolve, reject) => {
    createRequest(
      app,
      'delete',
      {
        context: context,
        requestId: requestId ?? undefined,
        delete: { path: path }
      },
      req && req.skPrincipal ? req.skPrincipal.identifier : undefined,
      undefined,
      updateCb
    )
      .then((request) => {
        if (
          req &&
          app.securityStrategy.shouldAllowPut(req, context, null, path) ===
            false
        ) {
          updateRequest(request.requestId, 'COMPLETED', { statusCode: 403 })
            .then(resolve)
            .catch(reject)
          return
        }

        const parts = path.split('.')
        let handler: DeleteHandler | undefined

        if (
          (parts.length > 1 && parts[parts.length - 1] === 'meta') ||
          (parts.length > 1 && parts[parts.length - 2] === 'meta')
        ) {
          const field = parts[parts.length - 1]
          const metaPath = parts.slice(0, field === 'meta' ? -1 : -2).join('.')
          const savedMeta: Record<string, unknown> | null | undefined =
            app.config.baseDeltaEditor.getMeta(context, metaPath)
          if (
            !canChangeRenderer(app, req) &&
            (field === 'renderer' ||
              (field === 'meta' &&
                savedMeta !== null &&
                savedMeta !== undefined &&
                Object.hasOwn(savedMeta, 'renderer')))
          ) {
            updateRequest(request.requestId, 'COMPLETED', {
              statusCode: 403,
              message: RENDERER_PERMISSION_MESSAGE
            })
              .then(resolve)
              .catch(reject)
            return
          }
          handler = deleteMetaHandler
        }

        if (handler) {
          const actionResult = handler(context, path, (reply) => {
            debug('got result: %j', reply)
            updateRequest(request.requestId, reply.state as RequestState, reply)
              .then(() => undefined)
              .catch((err) => {
                console.error(err)
              })
          })

          Promise.resolve(actionResult)
            .then((result) => {
              debug('got result: %j', result)
              updateRequest(
                request.requestId,
                result!.state as RequestState,
                result!
              )
                .then((reply) => {
                  if (reply.state === 'PENDING') {
                    ;(reply as Reply & { action?: { href: string } }).action = {
                      href: reply.href
                    }
                  }
                  resolve(reply)
                })
                .catch(reject)
            })
            .catch((err) => {
              updateRequest(request.requestId, 'COMPLETED', {
                statusCode: 500,
                message: err.message
              })
                .then(resolve)
                .catch(reject)
            })
        } else {
          updateRequest(request.requestId, 'COMPLETED', {
            statusCode: 405,
            message: `DELETE not supported for ${path}`
          })
            .then(resolve)
            .catch(reject)
        }
      })
      .catch(reject)
  })
}

export function putPath(
  app: PathApp,
  contextParam: string | null,
  path: string,
  body: PutBody,
  req?: SkRequest | null,
  requestId?: string | null,
  updateCb?: (reply: Reply) => void
): Promise<Reply> {
  const context = contextParam || 'vessels.self'
  debug('received put %s %s %j', context, path, body)
  return new Promise((resolve, reject) => {
    createRequest(
      app,
      'put',
      {
        context: context,
        requestId: requestId ?? undefined,
        put: { path: path, value: body.value }
      },
      req && req.skPrincipal ? req.skPrincipal.identifier : undefined,
      undefined,
      updateCb
    )
      .then((request) => {
        if (
          req &&
          app.securityStrategy.shouldAllowPut(req, context, null, path) ===
            false
        ) {
          updateRequest(request.requestId, 'COMPLETED', { statusCode: 403 })
            .then(resolve)
            .catch(reject)
          return
        }

        let handler: ActionHandler | undefined
        const parts = path.split('.')

        if (
          (parts.length > 1 && parts[parts.length - 1] === 'meta') ||
          (parts.length > 1 && parts[parts.length - 2] === 'meta')
        ) {
          const field = parts[parts.length - 1]
          const metaPath = parts.slice(0, field === 'meta' ? -1 : -2).join('.')
          if (!canChangeRenderer(app, req)) {
            const submitted =
              field === 'meta' &&
              body.value !== null &&
              typeof body.value === 'object'
                ? body.value
                : null
            const hasRenderer =
              field === 'renderer' ||
              (submitted !== null && Object.hasOwn(submitted, 'renderer'))
            const current = getMetadata('vessels.self.' + metaPath) as
              { renderer?: unknown } | undefined
            const savedMeta: Record<string, unknown> | null | undefined =
              app.config.baseDeltaEditor.getMeta(context, metaPath)
            const hasSavedRenderer =
              savedMeta !== null &&
              savedMeta !== undefined &&
              Object.hasOwn(savedMeta, 'renderer')
            const renderer =
              field === 'renderer'
                ? body.value
                : submitted && Reflect.get(submitted, 'renderer')
            if (
              (hasRenderer && !isEqual(renderer, current?.renderer)) ||
              (hasRenderer &&
                (field === 'renderer' || hasSavedRenderer) &&
                !isEqual(renderer, savedMeta?.renderer)) ||
              (field === 'meta' &&
                submitted !== null &&
                !hasRenderer &&
                hasSavedRenderer)
            ) {
              updateRequest(request.requestId, 'COMPLETED', {
                statusCode: 403,
                message: RENDERER_PERMISSION_MESSAGE
              })
                .then(resolve)
                .catch(reject)
              return
            }
          }
          const username = req?.skPrincipal?.identifier
          handler = (metaContext, metaPath, value, cb) =>
            putMetaHandler(metaContext, metaPath, value, cb, username)
        } else {
          const handlers = actionHandlers[context]
            ? actionHandlers[context][path]
            : null

          if (handlers && Object.keys(handlers).length > 0) {
            if (body.source) {
              handler = handlers[body.source]
            } else if (Object.keys(handlers).length === 1) {
              handler = Object.values(handlers)[0]
            } else {
              updateRequest(request.requestId, 'COMPLETED', {
                statusCode: 400,
                message:
                  'there are multiple sources for the given path, but no source was specified in the request'
              })
                .then(resolve)
                .catch(reject)
              return
            }
          }

          if (!handler && parts[0] === 'notifications') {
            handler = putNotificationHandler
          }

          // A websocket source that claims the path takes priority over
          // the resources fallback.
          if (
            !handler &&
            parts[0] === 'resources' &&
            parts.length === 3 &&
            !app.interfaces.ws?.canHandlePut(path, body.source)
          ) {
            handler = resourcesPutHandler(app.resourcesApi, parts[1], parts[2])
          }
        }

        if (handler) {
          function fixReply(reply: ActionResult): void {
            if (reply.state === 'FAILURE') {
              reply.state = 'COMPLETED'
              reply.statusCode = 502
            } else if (reply.state === 'SUCCESS') {
              reply.state = 'COMPLETED'
              reply.statusCode = 200
            }
          }

          const actionResult = handler(context, path, body.value, (reply) => {
            debug('got result: %j', reply)
            fixReply(reply)
            updateRequest(request.requestId, reply.state as RequestState, reply)
              .then(() => undefined)
              .catch((err) => {
                console.error(err)
              })
          })

          Promise.resolve(actionResult)
            .then((result) => {
              debug('got result: %j', result)
              fixReply(result!)
              updateRequest(
                request.requestId,
                result!.state as RequestState,
                result!
              )
                .then((reply) => {
                  if (reply.state === 'PENDING') {
                    ;(reply as Reply & { action?: { href: string } }).action = {
                      href: reply.href
                    }
                  }
                  resolve(reply)
                })
                .catch(reject)
            })
            .catch((err) => {
              updateRequest(request.requestId, 'COMPLETED', {
                statusCode: 500,
                message: err.message
              })
                .then(resolve)
                .catch(reject)
            })
        } else if (
          app.interfaces.ws &&
          app.interfaces.ws.canHandlePut(path, body.source)
        ) {
          app.interfaces.ws
            .handlePut(
              request.requestId,
              context,
              path,
              body.source,
              body.value
            )
            .then(resolve)
            .catch(reject)
        } else {
          updateRequest(request.requestId, 'COMPLETED', {
            statusCode: 405,
            message: `PUT not supported for ${path}`
          })
            .then(resolve)
            .catch(reject)
        }
      })
      .catch(reject)
  })
}

export function registerActionHandler(
  context: string,
  path: string,
  source: string,
  callback: ActionHandler
): () => void {
  debug(`registered action handler for ${context} ${path} ${source}`)

  if (actionHandlers[context] === undefined) {
    actionHandlers[context] = {}
  }
  if (actionHandlers[context][path] === undefined) {
    actionHandlers[context][path] = {}
  }
  actionHandlers[context][path][source] = callback

  return () => {
    deRegisterActionHandler(context, path, source, callback)
  }
}

export function deRegisterActionHandler(
  context: string,
  path: string,
  source: string,
  callback: ActionHandler
): void {
  if (
    actionHandlers[context] &&
    actionHandlers[context][path][source] === callback
  ) {
    delete actionHandlers[context][path][source]
    debug(`de-registered action handler for ${context} ${path} ${source}`)
  }
}

/** Whether a handler serves PUT requests for the path in any context. */
export function hasActionHandler(path: string): boolean {
  return Object.values(actionHandlers).some(
    (paths) => Object.keys(paths[path] ?? {}).length > 0
  )
}

/** Writes `resources.<type>.<id>` through the Resources API provider, so v1
 * api path and websocket PUTs get the same validation, delta emission and
 * provider routing as the v2 resources REST route. */
const resourcesPutHandler =
  (
    resourcesApi: ResourcesApi | undefined,
    resType: string,
    resId: string
  ): ActionHandler =>
  (_context, _path, value) => {
    if (!resourcesApi) {
      return {
        state: 'COMPLETED',
        statusCode: 405,
        message: 'Resources api is not available'
      }
    }
    return resourcesApi
      .setResource(resType as SignalKResourceType, resId, value as object)
      .then(
        () => ({ state: 'COMPLETED' as RequestState, statusCode: 200 }),
        (err: Error) => ({
          state: 'COMPLETED' as RequestState,
          statusCode: err instanceof ValidationError ? 400 : 500,
          message: err.message
        })
      )
  }

function putNotification(
  app: NotificationApp,
  context: string,
  path: string,
  value: unknown
): ActionResult {
  const parts = path.split('.')
  const notifPath = parts.slice(0, parts.length - 1).join('.')
  const key = parts[parts.length - 1]

  const existing = _get(app.signalk.self, notifPath) as
    | { value: Record<string, unknown>; $source: string; timestamp?: string }
    | undefined

  if (existing === undefined || !existing.value) {
    return { state: 'COMPLETED', statusCode: 404 }
  }

  if (key !== 'method' && key !== 'state') {
    return { state: 'COMPLETED', statusCode: 405 }
  }

  existing.value[key] = value
  existing.timestamp = new Date().toISOString()

  const delta = {
    updates: [
      {
        $source: existing.$source as SourceRef,
        values: [
          {
            path: notifPath as Path,
            value: existing.value
          }
        ]
      }
    ]
  }
  app.handleMessage('server', delta)

  return { state: 'COMPLETED', statusCode: 200 }
}
