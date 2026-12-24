/*
 * Copyright 2014-2015 Fabian Tollenaar <fabian@starting-point.nl>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import cookie from 'cookie'
import { Server } from 'http'
import { Socket } from 'net'
import Primus from 'primus'
import WebSocket from 'ws'
import { getMetadata } from '@signalk/path-metadata'
import {
  requestAccess,
  InvalidTokenError,
  SecurityStrategy,
  SkPrincipal,
  WithSecurityStrategy
} from '../security'
import { LOGIN_RATE_LIMIT_MESSAGE } from '../login-rate-limiter'
import { getSourceId } from '@signalk/server-api'
import { WithConfig } from '../app'
import {
  findRequest,
  updateRequest,
  queryRequest,
  Reply,
  RequestState,
  UpdateOptions
} from '../requestResponse'
import { putPath, deletePath } from '../put'
import { type DeviceConnection, type DeviceTracker } from '../deviceTracker'
import { createDebug } from '../debug'
import { JsonWebTokenError, TokenExpiredError } from 'jsonwebtoken'
import { startEvents, startServerEvents } from '../events'
import {
  BackpressureManager,
  parseBackpressureThresholds
} from '../BackpressureManager'
import { getExternalPort } from '../ports'
import { ClientAddressObserver } from '../exposureWarning'
import {
  isUnsubscribeAll,
  UnknownSubscriptionIdError
} from '../unsubscribe-message'
import { resolvePathDisplayUnits, PathUnitsMetadata } from '../unitpreferences'
import { Delta, hasMeta, hasValues } from '@signalk/server-api'
import { userAgentOf } from '../userAgent'

const debug = createDebug('signalk-server:interfaces:ws')
const debugConnection = createDebug('signalk-server:interfaces:ws:connections')

function incrementIpCount(
  ipConnectionCounts: Map<string, number>,
  ip: string
): void {
  ipConnectionCounts.set(ip, (ipConnectionCounts.get(ip) ?? 0) + 1)
}

function decrementIpCount(
  ipConnectionCounts: Map<string, number>,
  ip: string
): void {
  const count = ipConnectionCounts.get(ip)
  if (count !== undefined && count > 1) {
    ipConnectionCounts.set(ip, count - 1)
  } else {
    ipConnectionCounts.delete(ip)
  }
}

interface SignalKSparkRequest {
  skPrincipal?: SkPrincipal
  skIsAuthenticated?: boolean
  token?: string
  source?: string
  cookies?: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  query?: Record<string, string>
  socket: Socket
  connection: { remoteAddress: string }
  /** Resolved client IP, accounting for trustProxy / X-Forwarded-For */
  _resolvedIp: string
}

type SourcePolicy = 'preferred' | 'all'

interface Spark {
  id: string
  query: {
    subscribe?: string
    sendMeta?: string
    startTime?: string
    playbackRate?: number
    serverevents?: string
    events?: string
    sendCachedValues?: string
    sourcePolicy?: SourcePolicy
    displayUnitsOverride?: string
  }
  request: SignalKSparkRequest
  sendMetaDeltas: boolean
  sendDisplayUnitsOverride: boolean
  sourcePolicy: SourcePolicy
  sentMetaData: Record<string, boolean>
  backpressureManager?: BackpressureManager
  skConnectedAt?: string
  skPendingAccessRequest?: boolean
  skTrackedDevice?: DeviceConnection
  skEnded?: boolean
  logUnsubscribe?: () => void
  onDisconnects: Array<() => void>
  hasServerEvents?: boolean
  isHistory?: boolean
  wsAlive?: boolean
  socket: WebSocket
  write: (data: unknown) => void
  end: (message?: unknown, options?: { reconnect?: boolean }) => void
  on: (event: string, handler: (data: unknown) => void) => void
  removeListener: (event: string, handler: (data: unknown) => void) => void
}

interface WsMessage {
  updates?: Delta['updates']
  subscribe?: Array<{ path: string }> | string
  unsubscribe?: Array<{ path: string }> | string[]
  accessRequest?: unknown
  login?: { username: string; password: string }
  put?: { path: string; value: unknown; source?: string }
  delete?: { path: string }
  requestId?: string
  query?: boolean
  context?: string
  state?: string
  statusCode?: number
  message?: string
  sourcePolicy?: SourcePolicy
  excludeSources?: string[]
  excludeSelf?: boolean
}

interface WsRequestReply extends UpdateOptions {
  requestId: string
  state: RequestState | null
}

function isWsRequestReply(msg: unknown): msg is WsRequestReply {
  if (!msg || typeof msg !== 'object') {
    return false
  }

  const candidate = msg as Record<string, unknown>
  const state = candidate.state

  return (
    typeof candidate.requestId === 'string' &&
    (state === 'PENDING' || state === 'COMPLETED' || state === null)
  )
}

function normalizeStatusCode(statusCode: unknown): number | null {
  return typeof statusCode === 'number' && Number.isFinite(statusCode)
    ? statusCode
    : null
}

function normalizeMessage(message: unknown): string | null {
  return typeof message === 'string' ? message : null
}

function normalizePercentComplete(percentComplete: unknown): number | null {
  return typeof percentComplete === 'number' &&
    Number.isFinite(percentComplete) &&
    percentComplete >= 0 &&
    percentComplete <= 100
    ? percentComplete
    : null
}

type PathSources = Map<string, Map<string, Spark>>

interface SubscriptionManager {
  subscribe: (
    msg: WsMessage,
    unsubscribes: Array<() => void>,
    write: (data: unknown) => void,
    onChange: (delta: Delta) => void,
    principal?: SkPrincipal,
    sourcePolicy?: string,
    excludeSources?: string[]
  ) => void
  unsubscribe: (msg: WsMessage, unsubscribes: Array<() => void>) => void
}

interface HistoryProvider {
  hasAnyData: (
    options: HistoryOptions,
    callback: (hasResults: boolean) => void
  ) => void
  streamHistory: (
    spark: Spark,
    options: HistoryOptions,
    onChange: (delta: Delta) => void
  ) => () => void
}

interface HistoryOptions {
  startTime: Date
  playbackRate: number
  subscribe?: string
}

interface WithContext {
  context: string
}

interface DeltaCache {
  getCachedDeltas: (
    filter: (delta: WithContext) => boolean,
    principal?: SkPrincipal,
    context?: string,
    sourcePolicy?: string
  ) => Delta[]
}

interface WsAppConfig {
  settings: {
    ssl?: boolean
    wsCompression?: boolean
    wsPingInterval?: number | false
  }
  isExternalSsl: () => boolean
  maxSendBufferSize?: number
  maxSendBufferCheckTime?: number
}

type TrustProxyFn = (address: string, hop: number) => boolean

interface WsApp {
  server: unknown
  noteClientAddress: ClientAddressObserver
  config: WsAppConfig
  selfContext: string
  selfId: string
  securityStrategy: SecurityStrategy
  subscriptionmanager: SubscriptionManager
  historyProvider?: HistoryProvider
  deltaCache: DeltaCache
  streambundle: {
    getAvailablePaths: () => string[]
  }
  signalk: {
    on: (event: string, handler: (delta: Delta) => void) => void
    removeListener: (event: string, handler: (delta: Delta) => void) => void
  }
  logging: {
    getLog: () => unknown[]
  }
  on: (event: string, handler: (data: unknown) => void) => void
  removeListener: (event: string, handler: (data: unknown) => void) => void
  emit: (event: string, data: unknown) => boolean
  listenerCount: (event: string) => number
  handleMessage: (source: string, msg: WsMessage) => void
  setProviderError: (provider: string, message: string) => void
  get: (setting: 'trust proxy fn') => TrustProxyFn
  getHello: () => Record<string, unknown>
  deviceTracker?: DeviceTracker
}

export interface WsApi {
  mdns: {
    name: string
    type: string
    port: number
  }
  numClients: () => number
  getClients: () => WebSocketClient[]
  canHandlePut: (path: string, source: string | undefined) => boolean
  handlePut: (
    requestId: string,
    context: string,
    path: string,
    source: string | undefined,
    value: unknown
  ) => Promise<Reply>
  start: () => void
  stop: () => void
}

export interface WebSocketClient {
  id: string
  ip: string
  userAgent?: string
  principal?: string
  connectedAt?: string
  // Whether the client subscribed to server events (serverevents=all).
  serverEvents: boolean
}

const DEFAULT_MAX_WS_CONNECTIONS_PER_IP = 30

// Folds a burst of connects and disconnects, such as a page reload or a
// client reconnecting in a loop, into one client list for the admin UIs.
const CLIENTS_EVENT_DELAY_MS = 500

// With read-only access allowed, tokensecurity gives a client without a
// token a principal too, but marks it unauthenticated: it names no user or
// device. Other security strategies may leave the flag unset.
function namedPrincipal(spark: Spark): string | undefined {
  return spark.request.skIsAuthenticated === false
    ? undefined
    : spark.request.skPrincipal?.identifier
}

// RFC 6455 Going Away; older clients reject the newer 1012 Service Restart
const WS_CLOSE_GOING_AWAY = 1001

// The User-Agent ESP-IDF's WebSocket client sends unless the application sets
// its own. See https://github.com/SignalK/SensESP/pull/1096 for background.
// TODO: remove once SensESP releases up to 3.6.0 are out of use
const ESP_IDF_WS_USER_AGENT = 'ESP32 Websocket Client'

function isEspIdfWsClient(spark: Spark): boolean {
  return spark.request.headers['user-agent'] === ESP_IDF_WS_USER_AGENT
}

type CloseFrameMode = 'all' | 'none' | 'notESP32'

const CLOSE_FRAME_MODES: Record<string, CloseFrameMode> = {
  all: 'all',
  none: 'none',
  notesp32: 'notESP32'
}

function getCloseFrameMode(): CloseFrameMode {
  const value = process.env.SEND_WS_CLOSE_FRAME
  if (value === undefined || value === '') {
    return 'none'
  }
  const mode = CLOSE_FRAME_MODES[value.toLowerCase()]
  if (mode) {
    return mode
  }
  console.warn(
    `Ignoring SEND_WS_CLOSE_FRAME=${value}: recognised values are 'all', 'none' and 'notESP32'`
  )
  return 'none'
}

function wsInterface(app: WsApp): WsApi {
  const maxWsConnectionsPerIp = parseInt(
    process.env.MAX_WS_CONNECTIONS_PER_IP ??
      String(DEFAULT_MAX_WS_CONNECTIONS_PER_IP),
    10
  )

  const closeFrameMode = getCloseFrameMode()
  const sendsCloseFrame = (spark: Spark): boolean =>
    closeFrameMode === 'all' ||
    (closeFrameMode === 'notESP32' && !isEspIdfWsClient(spark))

  const backpressureThresholds = parseBackpressureThresholds({
    maxSendBufferSize: app.config.maxSendBufferSize,
    maxSendBufferCheckTime: app.config.maxSendBufferCheckTime
  })
  debug(
    'Backpressure thresholds: enter=%d, exit=%d, max=%d, maxTime=%d',
    backpressureThresholds.enterThreshold,
    backpressureThresholds.exitThreshold,
    backpressureThresholds.maxBufferSize,
    backpressureThresholds.maxBufferCheckTime
  )

  let primuses: Primus[] = []
  let stopping = false
  const pathSources: PathSources = new Map()
  const ipConnectionCounts = new Map<string, number>()
  let clientsEventTimer: ReturnType<typeof setTimeout> | undefined

  const announceClients = () => {
    if (clientsEventTimer || stopping) return
    clientsEventTimer = setTimeout(() => {
      clientsEventTimer = undefined
      if (app.listenerCount('serverAdminEvent') === 0) return
      app.emit('serverAdminEvent', {
        type: 'WEBSOCKET_CLIENTS',
        data: api.getClients()
      })
    }, CLIENTS_EVENT_DELAY_MS)
  }

  const api: WsApi = {
    mdns: {
      name:
        app.config.settings.ssl || app.config.isExternalSsl()
          ? '_signalk-wss'
          : '_signalk-ws',
      type: 'tcp',
      port: getExternalPort(
        app as unknown as Parameters<typeof getExternalPort>[0]
      )
    },

    numClients: function () {
      let count = 0
      primuses.forEach((primus) =>
        primus.forEach(() => {
          count++
          return true
        })
      )
      return count
    },

    getClients: function () {
      const clients: WebSocketClient[] = []
      for (const primus of primuses) {
        primus.forEach((primusSpark: unknown) => {
          const spark = primusSpark as Spark
          clients.push({
            id: spark.id,
            ip: spark.request._resolvedIp,
            userAgent: userAgentOf(spark.request.headers),
            principal: namedPrincipal(spark),
            connectedAt: spark.skConnectedAt,
            serverEvents: spark.hasServerEvents === true
          })
          return true
        })
      }
      return clients
    },

    canHandlePut: function (path: string, source: string | undefined) {
      const sources = pathSources.get(path)
      return sources !== undefined && (!source || sources.has(source))
    },

    handlePut: function (
      requestId: string,
      context: string,
      path: string,
      source: string | undefined,
      value: unknown
    ): Promise<Reply> {
      return new Promise((resolve, reject) => {
        const sources = pathSources.get(path)
        if (sources) {
          let spark: Spark | undefined
          if (source) {
            spark = sources.get(source)
          } else if (sources.size === 1) {
            spark = sources.values().next().value
          } else {
            updateRequest(requestId, 'COMPLETED', {
              statusCode: 400,
              message:
                'there are multiple sources for the given path, but no source was specified in the request'
            })
              .then(resolve)
              .catch(reject)
            return
          }

          if (!spark) {
            reject(new Error('no spark found'))
            return
          }

          const listener = (msg: unknown) => {
            let parsedMsg = msg
            if (typeof parsedMsg === 'string' || Buffer.isBuffer(parsedMsg)) {
              try {
                parsedMsg = JSON.parse(String(parsedMsg))
              } catch (_err) {
                return
              }
            }

            if (
              isWsRequestReply(parsedMsg) &&
              parsedMsg.requestId === requestId
            ) {
              const updateOptions: UpdateOptions = {
                statusCode: normalizeStatusCode(parsedMsg.statusCode),
                data: parsedMsg.data ?? null,
                message: normalizeMessage(parsedMsg.message),
                percentComplete: normalizePercentComplete(
                  parsedMsg.percentComplete
                )
              }

              updateRequest(requestId, parsedMsg.state, updateOptions)
                .then((reply) => {
                  if (reply.state !== 'PENDING') {
                    spark!.removeListener(
                      'data',
                      listener as (data: unknown) => void
                    )
                  }
                })
                .catch(() => {
                  console.error(`could not update requestId ${requestId}`)
                })
            }
          }
          spark.on('data', listener as (data: unknown) => void)
          setTimeout(() => {
            const request = findRequest((r) => r.requestId === requestId)
            if (request && request.state === 'PENDING') {
              spark!.removeListener('data', listener as (data: unknown) => void)
              updateRequest(requestId, 'COMPLETED', { statusCode: 504 })
            }
          }, 60 * 1000)

          spark.write({
            requestId: requestId,
            context: context,
            put: [{ path: path, value: value }]
          })

          updateRequest(requestId, 'PENDING', { statusCode: 202 })
            .then(resolve)
            .catch(reject)
        } else {
          reject(new Error('no source found'))
        }
      })
    },

    start: function () {
      debug('Starting Primus/WS interface')

      const wsPingInterval = app.config.settings.wsPingInterval ?? 30000

      let baseOptions: Record<string, unknown> = {
        transformer: 'websockets',
        pingInterval: false
      }
      if (app.config.settings.wsCompression) {
        baseOptions = {
          ...baseOptions,
          compression: true,
          transport: {
            perMessageDeflate: { threshold: 0 }
          }
        }
      }

      const allWsOptions = [
        {
          ...baseOptions,
          pathname: '/signalk/v1/stream',
          isPlayback: false
        },
        {
          ...baseOptions,
          pathname: '/signalk/v1/playback',
          isPlayback: true
        }
      ]

      primuses = allWsOptions.map((primusOptions) => {
        const primus = new Primus(app.server as Server, primusOptions)

        if (wsPingInterval) {
          const interval = setInterval(() => {
            primus.forEach((primusSpark: unknown) => {
              const spark = primusSpark as Spark
              if (spark.wsAlive === false) {
                debug('heartbeat timeout for spark %s, closing', spark.id)
                return spark.end(undefined, { reconnect: true })
              }
              spark.wsAlive = false
              if (spark.socket && spark.socket.readyState === WebSocket.OPEN) {
                spark.socket.ping()
              }
            })
          }, wsPingInterval)
          primus.once('close', () => clearInterval(interval))
        }

        primus.authorize(
          createPrimusAuthorize(
            app.securityStrategy.canAuthorizeWS()
              ? app.securityStrategy.authorizeWS
              : undefined,
            ipConnectionCounts,
            maxWsConnectionsPerIp,
            app.get('trust proxy fn'),
            () => stopping
          )
        )

        primus.on('connection', function (primusSpark: unknown) {
          const spark = primusSpark as Spark
          const sparkIp = spark.request._resolvedIp
          incrementIpCount(ipConnectionCounts, sparkIp)
          app.noteClientAddress(sparkIp)
          spark.skConnectedAt = new Date().toISOString()

          let principalId: string | undefined
          if (spark.request.skPrincipal) {
            principalId = spark.request.skPrincipal.identifier
          }

          debugConnection.enabled &&
            debugConnection(
              `${spark.id} connected ${JSON.stringify(spark.query)} ${spark.request._resolvedIp}:${principalId} (ip connections: ${ipConnectionCounts.get(spark.request._resolvedIp) ?? '?'}) user-agent: ${JSON.stringify(userAgentOf(spark.request.headers))}`
            )

          trackDeviceConnect(app, spark)

          spark.sendMetaDeltas = spark.query.sendMeta === 'all'
          // An editor needs to tell a path-specific display unit override
          // from the preset's setting; nothing else does, so it comes only
          // when asked for.
          spark.sendDisplayUnitsOverride =
            spark.query.displayUnitsOverride === 'true'
          spark.sourcePolicy = spark.query.sourcePolicy || 'preferred'
          spark.sentMetaData = {}

          spark.backpressureManager = new BackpressureManager(
            {
              get id() {
                return spark.id
              },
              getBufferLength() {
                return spark.request.socket.writableLength
              },
              write(delta) {
                spark.write(delta)
              },
              destroy() {
                spark.end({
                  errorMessage:
                    'Server outgoing buffer overflow, terminating connection'
                })
              }
            },
            {
              ...backpressureThresholds,
              beforeWrite: (delta) => {
                sendMetaData(app, spark, delta)
                return withMetaResolvedForSpark(spark, delta)
              }
            }
          )

          spark.request.socket.on('drain', () => {
            spark.backpressureManager!.onDrain()
          })

          if (wsPingInterval) {
            spark.wsAlive = true
            spark.socket.on('pong', () => {
              spark.wsAlive = true
            })
          }

          const selfOnly = isSelfSubscription(spark.query)
          const subscribeNone = spark.query.subscribe === 'none'
          const canVerify = app.securityStrategy.canAuthorizeWS()

          const onChange: (delta: Delta) => void = (delta: Delta) => {
            if (canVerify) {
              try {
                app.securityStrategy.verifyWS(spark.request)
              } catch (error) {
                handleVerifyWSError(spark, error as Error)
                return
              }
            }
            if (subscribeNone) return
            if (
              selfOnly &&
              delta.context &&
              delta.context !== app.selfContext
            ) {
              return
            }
            const filtered = app.securityStrategy.filterReadDelta(
              spark.request.skPrincipal,
              delta
            )
            if (filtered === null) return
            spark.backpressureManager!.send(filtered)
          }

          const unsubscribes: Array<() => void> = []

          if (primusOptions.isPlayback) {
            spark.on('data', () => {
              console.error('Playback does not support ws upstream messages')
              spark.end('Playback does not support ws upstream messages')
            })
          } else {
            spark.on('data', function (msg: unknown) {
              let parsedMsg: WsMessage
              try {
                parsedMsg = JSON.parse(String(msg))
              } catch (e) {
                debug('Failed to parse message: ' + (e as Error).message)
                return
              }
              // Guard to avoid JSON.stringify on every inbound message
              // when the debug namespace is disabled — the argument to
              // debug() would otherwise be eagerly evaluated for each
              // message. Pattern mirrors tcp.ts:169/181.
              debug.enabled && debug('<' + JSON.stringify(parsedMsg))

              if (typeof parsedMsg !== 'object' || parsedMsg === null) {
                return
              }
              // Writes are checked against the current token too, so a
              // revoked token stops writing even on a socket that is sent
              // nothing.
              if (
                canVerify &&
                (parsedMsg.updates || parsedMsg.put || parsedMsg.delete)
              ) {
                try {
                  app.securityStrategy.verifyWS(spark.request)
                } catch (error) {
                  handleVerifyWSError(spark, error as Error)
                  return
                }
              }

              try {
                if (parsedMsg.updates) {
                  processUpdates(app, pathSources, spark, parsedMsg)
                }

                if (parsedMsg.subscribe) {
                  processSubscribe(app, unsubscribes, spark, parsedMsg)
                }

                if (parsedMsg.unsubscribe) {
                  processUnsubscribe(
                    app,
                    unsubscribes,
                    parsedMsg,
                    onChange,
                    spark
                  )
                }

                if (parsedMsg.accessRequest) {
                  processAccessRequest(app, spark, parsedMsg)
                }

                if (parsedMsg.login && app.securityStrategy.supportsLogin()) {
                  processLoginRequest(app, spark, parsedMsg)
                }

                if (parsedMsg.put) {
                  processPutRequest(app, spark, parsedMsg)
                }

                if (parsedMsg.delete) {
                  processDeleteRequest(app, spark, parsedMsg)
                }

                if (parsedMsg.requestId && parsedMsg.query) {
                  processRequestQuery(spark, parsedMsg)
                }
              } catch (e) {
                console.error(e)
              }
            })
          }

          spark.on('end', function () {
            debugConnection(
              `${spark.id} end ${JSON.stringify(spark.query)} ${spark.request._resolvedIp}:${principalId}`
            )

            spark.skEnded = true
            if (spark.skTrackedDevice && app.deviceTracker) {
              app.deviceTracker.onDisconnect(spark.skTrackedDevice)
            }
            spark.skTrackedDevice = undefined

            unsubscribes.forEach((unsubscribe) => unsubscribe())

            for (const [path, sources] of pathSources) {
              for (const [source, sourceSpark] of sources) {
                if (sourceSpark === spark) {
                  debug('removing source for %s', path)
                  sources.delete(source)
                }
              }
            }
          })

          spark.onDisconnects = [
            () => spark.backpressureManager?.clear(),
            () => decrementIpCount(ipConnectionCounts, sparkIp)
          ]

          if (primusOptions.isPlayback) {
            if (!spark.query.startTime) {
              spark.end(
                'startTime is a required query parameter for playback connections'
              )
            } else {
              handlePlaybackConnection(app, spark, onChange)
            }
          } else {
            handleRealtimeConnection(app, spark, onChange)
          }
          announceClients()
        })

        primus.on('disconnection', function (primusSpark: unknown) {
          const spark = primusSpark as Spark
          spark.onDisconnects.forEach((f) => f())
          debug(spark.id + ' disconnected')
          announceClients()
        })

        return primus
      })
      app.deviceTracker?.on('tokensRevoked', closeRevokedDevice)
    },

    stop: function () {
      debug('Destroying primuses...')
      stopping = true
      app.deviceTracker?.removeListener('tokensRevoked', closeRevokedDevice)
      clearTimeout(clientsEventTimer)
      primuses.forEach((primus) => {
        primus.forEach((primusSpark: unknown) => {
          const spark = primusSpark as Spark
          if (sendsCloseFrame(spark)) {
            spark.socket?.close(WS_CLOSE_GOING_AWAY)
          } else {
            spark.socket?.terminate()
          }
        })
        primus.destroy({ close: false, timeout: 500, reconnect: false }, () => {
          /* noop */
        })
      })
    }
  }

  // A socket that already holds the device's new token, such as the one
  // that asked again and got its approval, stays open.
  function closeRevokedDevice(clientId: string): void {
    const device = app.securityStrategy
      .getConfiguration()
      ?.devices?.find((d: { clientId: string }) => d.clientId === clientId)
    const currentVersion =
      device === undefined ? undefined : (device.tokenVersion ?? 0)
    for (const primus of primuses) {
      primus.forEach((primusSpark: unknown) => {
        const spark = primusSpark as Spark
        const principal = spark.request.skPrincipal
        if (
          principal?.principalType === 'device' &&
          principal.identifier === clientId &&
          principal.tokenVersion !== currentVersion
        ) {
          spark.end(
            '{message: "Connection disconnected by security constraint"}',
            { reconnect: true }
          )
        }
      })
    }
  }

  function processRequestQuery(spark: Spark, msg: WsMessage): void {
    queryRequest(msg.requestId!)
      .then((reply) => {
        spark.write(reply)
      })
      .catch(() => {
        spark.write({
          requestId: msg.requestId,
          statusCode: 404
        })
      })
  }

  function processPutRequest(app: WsApp, spark: Spark, msg: WsMessage): void {
    putPath(
      app as unknown as Parameters<typeof putPath>[0],
      msg.context || null,
      msg.put!.path,
      msg.put!,
      spark.request as unknown as Parameters<typeof putPath>[4],
      msg.requestId || null,
      (reply) => {
        debug('sending put update %j', reply)
        spark.write(reply)
      }
    ).catch((err) => {
      console.error(err)
      spark.write({
        requestId: msg.requestId,
        state: 'COMPLETED',
        statusCode: 502,
        message: err.message
      })
    })
  }

  function processDeleteRequest(
    app: WsApp,
    spark: Spark,
    msg: WsMessage
  ): void {
    deletePath(
      app as unknown as Parameters<typeof deletePath>[0],
      msg.context || null,
      msg.delete!.path,
      spark.request as unknown as Parameters<typeof deletePath>[3],
      msg.requestId || null,
      (reply) => {
        debug('sending delete update %j', reply)
        spark.write(reply)
      }
    ).catch((err) => {
      console.error(err)
      spark.write({
        requestId: msg.requestId,
        state: 'COMPLETED',
        statusCode: 502,
        message: err.message
      })
    })
  }

  function processAccessRequest(
    app: WsApp,
    spark: Spark,
    msg: WsMessage
  ): void {
    if (spark.skPendingAccessRequest) {
      spark.write({
        requestId: msg.requestId,
        state: 'COMPLETED',
        statusCode: 400,
        message: 'A request has already been submitted'
      })
    } else {
      const clientIp = spark.request._resolvedIp
      requestAccess(
        app as unknown as WithSecurityStrategy & WithConfig,
        { ...msg, userAgent: userAgentOf(spark.request.headers) },
        clientIp,
        (res: Reply) => {
          if (res.state === 'COMPLETED') {
            spark.skPendingAccessRequest = false

            if (res.accessRequest && res.accessRequest.token) {
              spark.request.token = res.accessRequest.token
              app.securityStrategy.authorizeWS(spark.request)
              spark.request.source =
                'ws.' +
                spark.request.skPrincipal!.identifier.replace(/\./g, '_')
              trackDeviceConnect(app, spark)
            }
          }
          spark.write(res)
        }
      )
        .then((res: Reply) => {
          if (res.state === 'PENDING') {
            spark.skPendingAccessRequest = true
          }
        })
        .catch((err: Error) => {
          console.log(err.stack)
          spark.write({
            requestId: msg.requestId,
            state: 'COMPLETED',
            statusCode: 502,
            message: err.message
          })
        })
    }
  }

  function processLoginRequest(app: WsApp, spark: Spark, msg: WsMessage): void {
    if (!app.securityStrategy.login) {
      spark.write({
        requestId: msg.requestId,
        state: 'COMPLETED',
        statusCode: 501,
        message: 'Login is not supported'
      })
      return
    }
    const rateLimiter = app.securityStrategy.loginRateLimiter
    if (rateLimiter) {
      const { allowed } = rateLimiter.check(spark.request._resolvedIp)
      if (!allowed) {
        spark.write({
          requestId: msg.requestId,
          state: 'COMPLETED',
          statusCode: 429,
          message: LOGIN_RATE_LIMIT_MESSAGE
        })
        return
      }
    }

    app.securityStrategy
      .login(msg.login!.username, msg.login!.password)
      .then((reply) => {
        if (reply.token) {
          spark.request.token = reply.token
          app.securityStrategy.authorizeWS(spark.request)
          trackDeviceConnect(app, spark)
        }
        spark.write({
          requestId: msg.requestId,
          state: 'COMPLETED',
          statusCode: reply.statusCode,
          login: {
            timeToLive: reply.timeToLive,
            token: reply.token
          }
        })
      })
      .catch((err) => {
        console.error(err)
        spark.write({
          requestId: msg.requestId,
          state: 'COMPLETED',
          statusCode: 502,
          message: err.message
        })
      })
  }

  return api
}

// The same walk as Express' req.ip: back from the socket's peer through
// X-Forwarded-For, up to the first address that is not a trusted proxy. With
// a hop count or a list of proxies, entries a client prepends itself are never
// taken as its address; trust proxy `true` trusts every hop and so takes the
// leftmost entry.
function resolveClientIp(
  req: SignalKSparkRequest,
  trustProxy: TrustProxyFn
): string {
  const forwardedFor = req.headers['x-forwarded-for']
  const addresses = [req.connection.remoteAddress]
  if (typeof forwardedFor === 'string') {
    addresses.push(
      ...forwardedFor
        .split(',')
        .map((address) => address.trim())
        .filter((address) => address !== '')
        .reverse()
    )
  }
  for (let hop = 0; hop < addresses.length - 1; hop++) {
    if (!trustProxy(addresses[hop], hop)) {
      return addresses[hop]
    }
  }
  return addresses[addresses.length - 1]
}

function createPrimusAuthorize(
  authorizeWS: ((req: SignalKSparkRequest) => void) | undefined,
  ipConnectionCounts: Map<string, number>,
  maxConnectionsPerIp: number,
  trustProxy: TrustProxyFn,
  isStopping: () => boolean
): (req: unknown, authorized: (err?: Error) => void) => void {
  return function (
    primusReq: unknown,
    authorized: (err?: Error) => void
  ): void {
    const req = primusReq as SignalKSparkRequest

    // The HTTP server keeps listening until every interface has stopped. A
    // client accepted meanwhile would be closed with a close frame, which
    // clients that only reconnect after a dropped connection never recover
    // from, so a stopping server turns new connections away instead.
    if (isStopping()) {
      authorized(
        Object.assign(new Error('Server is stopping'), { statusCode: 503 })
      )
      return
    }

    req._resolvedIp = resolveClientIp(req, trustProxy)
    const ip = req._resolvedIp
    const isWebSocketUpgrade =
      String(req.headers.upgrade || '').toLowerCase() === 'websocket'
    if (
      isWebSocketUpgrade &&
      (ipConnectionCounts.get(ip) ?? 0) >= maxConnectionsPerIp
    ) {
      debugConnection(
        'IP %s exceeded max connections (%d)',
        ip,
        maxConnectionsPerIp
      )
      const err = Object.assign(
        new Error(
          JSON.stringify({
            error:
              'Too many concurrent websocket connections from same IP address'
          })
        ),
        { statusCode: 429 }
      )
      authorized(err)
      return
    }

    if (!authorizeWS) {
      authorized()
      return
    }

    try {
      const cookieHeader = req.headers.cookie
      if (typeof cookieHeader === 'string') {
        req.cookies = cookie.parse(cookieHeader)
      }

      authorizeWS(req)
      authorized()

      const identifier = req.skPrincipal?.identifier
      if (identifier) {
        debug(`authorized username: ${identifier}`)
        req.source = 'ws.' + identifier.replace(/\./g, '_')
      }
    } catch (error) {
      if (
        error instanceof InvalidTokenError ||
        error instanceof JsonWebTokenError ||
        error instanceof TokenExpiredError
      ) {
        authorized(error as Error)
      } else {
        // If the error is not related to token validation, we still want to allow
        // the connection to proceed to support authentication over WebSocket
        authorized()
      }
    }
  }
}

function processUpdates(
  app: WsApp,
  pathSources: PathSources,
  spark: Spark,
  msg: WsMessage
): void {
  if (!app.securityStrategy.shouldAllowWrite(spark.request, msg)) {
    debug('security disallowed update')
    app.setProviderError(
      'ws',
      spark.request.connection.remoteAddress + ' needs authentication'
    )
    return
  }
  app.handleMessage(spark.request.source || 'ws', msg)

  msg.updates?.forEach((update) => {
    if (hasValues(update)) {
      let source = update.$source
      if (!source && update.source) {
        source = getSourceId(update.source)
      }

      if (source) {
        update.values.forEach((valuePath) => {
          let sources = pathSources.get(valuePath.path)
          if (!sources) {
            sources = new Map()
            pathSources.set(valuePath.path, sources)
          }
          const existing = sources.get(source!)
          if (existing !== spark) {
            if (existing) {
              console.log(
                `WARNING: got a new ws client for path ${valuePath.path} source ${source}`
              )
            }
            debug(
              'registered spark for source %s path %s = %s',
              source,
              valuePath.path,
              spark.id
            )

            sources.set(source!, spark)
          }
        })
      }
    }
  })
}

let canonical_meta_contextpath_values: Record<
  string,
  Record<string, string>
> = {}
const getContextPathMetaKey = (context: string, path: string): string => {
  const contextPaths =
    canonical_meta_contextpath_values[context] ||
    (canonical_meta_contextpath_values[context] = {})
  const result =
    contextPaths[path] || (contextPaths[path] = `${context}.${path}`)
  return result
}
setInterval(
  () => {
    canonical_meta_contextpath_values = {}
  },
  30 * 60 * 1000
)

interface MetaHandlerContext {
  context: string
  spark: Spark
  timestamp?: string
}

/**
 * Clone a path's metadata with its displayUnits resolved for the
 * connection's user, as every metadata object sent to a client must be.
 * A meta delta carries only the fields it changes, so `registered` supplies
 * the path's stored displayUnits and units where the delta leaves them out.
 */
function resolveMetaForSpark(
  spark: Spark,
  path: string,
  meta: Record<string, unknown>,
  registered?: Record<string, unknown> | null
): Record<string, unknown> {
  const metaClone = structuredClone(meta)
  const enhanced = resolvePathDisplayUnits(
    path,
    {
      units: metaClone.units ?? registered?.units,
      displayUnits: metaClone.displayUnits ?? registered?.displayUnits
    } as PathUnitsMetadata,
    spark.request.skPrincipal?.identifier,
    spark.sendDisplayUnitsOverride
  )
  if (enhanced) {
    metaClone.displayUnits = enhanced
  }
  return metaClone
}

function carriesMeta(delta: Delta): boolean {
  if (!delta.updates) return false
  for (const update of delta.updates) {
    if (hasMeta(update)) return true
  }
  return false
}

/**
 * Metadata deltas from providers and PUT handlers are fanned out to every
 * connection as sent, so their displayUnits are either missing or resolved
 * for someone else. Only deltas carrying metadata are copied.
 */
function withMetaResolvedForSpark(spark: Spark, delta: Delta): Delta {
  if (!carriesMeta(delta)) {
    return delta
  }
  const context = delta.context || ''
  return {
    ...delta,
    updates: delta.updates!.map((update) =>
      hasMeta(update)
        ? {
            ...update,
            meta: update.meta.map((entry) =>
              entry.value && typeof entry.value === 'object'
                ? {
                    path: entry.path,
                    value: resolveMetaForSpark(
                      spark,
                      entry.path,
                      entry.value as Record<string, unknown>,
                      getMetadata(
                        getContextPathMetaKey(context, entry.path)
                      ) as Record<string, unknown> | null
                    ) as typeof entry.value
                  }
                : entry
            )
          }
        : update
    )
  }
}

function handleValuesMeta(
  this: MetaHandlerContext,
  kp: { path: string }
): void {
  const fullContextPathKey = getContextPathMetaKey(this.context, kp.path)
  if (kp.path && !this.spark.sentMetaData[fullContextPathKey]) {
    const split = kp.path.split('.')
    // The first segment of a nested path is a group with no meta of its own;
    // a path with one segment is the leaf itself.
    const shortest = Math.min(split.length, 2)
    for (let i = split.length; i >= shortest; i--) {
      const path = split.slice(0, i).join('.')
      const partialContextPathKey = getContextPathMetaKey(this.context, path)
      if (this.spark.sentMetaData[partialContextPathKey]) {
        break
      } else {
        this.spark.sentMetaData[partialContextPathKey] = true
        const meta = getMetadata(partialContextPathKey) as Record<
          string,
          unknown
        > | null
        if (meta) {
          const metaClone = resolveMetaForSpark(this.spark, path, meta)
          this.spark.write({
            context: this.context,
            updates: [
              {
                timestamp: this.timestamp,
                meta: [
                  {
                    path: path,
                    value: metaClone
                  }
                ]
              }
            ]
          })
        }
      }
    }
  }
}

function handleUpdatesMeta(
  this: MetaHandlerContext,
  update: NonNullable<Delta['updates']>[number]
): void {
  if (hasValues(update)) {
    this.timestamp = update.timestamp
    update.values.forEach(handleValuesMeta, this)
  }
}

function sendMetaData(app: WsApp, spark: Spark, delta: Delta): void {
  if (spark.sendMetaDeltas && delta.updates) {
    const thisContext: MetaHandlerContext = {
      context: delta.context || '',
      spark
    }
    delta.updates.forEach(handleUpdatesMeta, thisContext)
  }
}

function processSubscribe(
  app: WsApp,
  unsubscribes: Array<() => void>,
  spark: Spark,
  msg: WsMessage
): void {
  if (
    Array.isArray(msg.subscribe) &&
    msg.subscribe.length > 0 &&
    msg.subscribe[0].path === 'log'
  ) {
    if (
      !app.securityStrategy.isDummy() &&
      !app.securityStrategy.hasAdminAccess?.(spark.request)
    ) {
      debug('server log subscription denied: admin access required')
      spark.write({
        errorMessage: 'Server log access requires admin permissions'
      })
      return
    }
    if (!spark.logUnsubscribe) {
      spark.logUnsubscribe = startServerLog(app, spark)
    }
  } else {
    // Per-message sourcePolicy is honoured: subscriptionmanager.subscribe
    // attaches its own listener on the chosen bus (filtered or unfiltered)
    // for each subscribe call, independent of the connection-wide delta
    // listener attached in handleRealtimeConnection. Falling back to the
    // spark-level policy keeps the URL-query default working for clients
    // that never send a per-message override.
    //
    // excludeSelf is only meaningful for plugin subscriptions (where
    // the server can resolve it to the plugin's id); WebSocket clients
    // have no identity to resolve against, so it's logged and ignored.
    // Explicit excludeSources is forwarded as-is.
    if (msg.excludeSelf) {
      debug(
        'WebSocket subscribe ignores excludeSelf: there is no plugin identity to resolve; use excludeSources instead'
      )
    }
    app.subscriptionmanager.subscribe(
      msg,
      unsubscribes,
      spark.write.bind(spark),
      (message: Delta) => {
        const filtered = app.securityStrategy.filterReadDelta(
          spark.request.skPrincipal,
          message
        )
        if (!filtered) return
        spark.backpressureManager!.send(filtered)
      },
      spark.request.skPrincipal,
      msg.sourcePolicy ?? spark.sourcePolicy,
      Array.isArray(msg.excludeSources) && msg.excludeSources.length > 0
        ? msg.excludeSources
        : undefined
    )
  }
}

function processUnsubscribe(
  app: WsApp,
  unsubscribes: Array<() => void>,
  msg: WsMessage,
  onChange: (delta: Delta) => void,
  spark: Spark
): void {
  try {
    if (
      Array.isArray(msg.unsubscribe) &&
      msg.unsubscribe.length > 0 &&
      typeof msg.unsubscribe[0] === 'object' &&
      msg.unsubscribe[0].path === 'log'
    ) {
      if (spark.logUnsubscribe) {
        spark.logUnsubscribe()
        spark.logUnsubscribe = undefined
      }
    } else {
      app.subscriptionmanager.unsubscribe(msg, unsubscribes)
      // Ending single subscriptions leaves the ?subscribe= stream running
      if (isUnsubscribeAll(msg)) {
        const deltaEvent =
          spark.sourcePolicy === 'all' ? 'unfilteredDelta' : 'delta'
        app.signalk.removeListener(deltaEvent, onChange)
        spark.sentMetaData = {}
      }
    }
  } catch (e) {
    // An id the client no longer holds is its mistake to hear about, not a
    // reason to drop the connection and its other subscriptions.
    if (e instanceof UnknownSubscriptionIdError) {
      spark.write(e.message)
      return
    }
    console.log(e)
    spark.write((e as Error).message)
    spark.end()
  }
}

const isSelfSubscription = (query: Spark['query']): boolean =>
  !query.subscribe || query.subscribe === 'self'

// A connection may authenticate after the upgrade (login or access-request
// messages), so device tracking keys on the spark, not on the principal
// captured at connect time. Only device principals are tracked: a later
// authentication on the same socket re-keys the tracked device, or stops
// tracking when the socket no longer belongs to a device.
function trackDeviceConnect(app: WsApp, spark: Spark): void {
  // An access request or login can complete after its socket has ended
  if (!app.deviceTracker || spark.skEnded) {
    return
  }
  const principal = spark.request.skPrincipal
  const deviceId =
    principal?.principalType === 'device' ? principal.identifier : undefined
  const tracked = spark.skTrackedDevice
  const stillTracked = deviceId
    ? tracked?.clientId === deviceId &&
      app.deviceTracker.getState(deviceId) === tracked.state
    : !tracked
  if (stillTracked) {
    return
  }
  if (tracked) {
    app.deviceTracker.onDisconnect(tracked)
  }
  spark.skTrackedDevice = deviceId
    ? app.deviceTracker.onConnect(
        deviceId,
        spark.request._resolvedIp,
        userAgentOf(spark.request.headers)
      )
    : undefined
}

function handleVerifyWSError(spark: Spark, error: Error): void {
  if (!spark.skPendingAccessRequest) {
    spark.end('{message: "Connection disconnected by security constraint"}', {
      reconnect: true
    })
  }
  const identifier =
    spark.request.skPrincipal?.identifier ||
    spark.request.connection.remoteAddress ||
    'unknown'
  console.error(`WebSocket security error for ${identifier}: ${error.message}`)
}

function wrapWithVerifyWS(
  securityStrategy: SecurityStrategy,
  spark: Spark,
  theFunction: (delta: Delta) => void
): (delta: Delta) => void {
  if (!securityStrategy.canAuthorizeWS()) {
    return theFunction
  }
  return (msg: Delta) => {
    try {
      securityStrategy.verifyWS(spark.request)
      theFunction(msg)
    } catch (error) {
      handleVerifyWSError(spark, error as Error)
      return
    }
  }
}

function sendHello(
  app: WsApp,
  helloProps: Record<string, unknown>,
  spark: Spark
): void {
  spark.write({
    ...app.getHello(),
    ...helloProps
  })
}

function handlePlaybackConnection(
  app: WsApp,
  spark: Spark,
  onChange: (delta: Delta) => void
): void {
  if (app.historyProvider === undefined) {
    spark.end('No history provider')
    return
  }

  const startTimeStr = spark.query.startTime
  if (!startTimeStr) {
    spark.end('startTime is required')
    return
  }

  const options: HistoryOptions = {
    startTime: new Date(startTimeStr),
    playbackRate: spark.query.playbackRate || 1
  }

  sendHello(app, options as unknown as Record<string, unknown>, spark)

  options.subscribe = spark.query.subscribe
  app.historyProvider.hasAnyData(options, (hasResults: boolean) => {
    if (hasResults) {
      spark.onDisconnects.push(
        app.historyProvider!.streamHistory(spark, options, onChange)
      )
      spark.isHistory = true
    } else {
      spark.end('No data found')
    }
  })
}

function handleRealtimeConnection(
  app: WsApp,
  spark: Spark,
  onChange: (delta: Delta) => void
): void {
  sendHello(app, {}, spark)

  const deltaEvent = spark.sourcePolicy === 'all' ? 'unfilteredDelta' : 'delta'
  app.signalk.on(deltaEvent, onChange)
  spark.onDisconnects.push(() => {
    app.signalk.removeListener(deltaEvent, onChange)
  })

  if (spark.sendMetaDeltas) {
    const onUnitPrefsChanged = (event: unknown) => {
      const username = spark.request.skPrincipal?.identifier
      const ev = event as { username?: string } | null
      if (ev?.username && ev.username !== username) return

      const allPaths = app.streambundle.getAvailablePaths()
      const meta = allPaths.reduce(
        (
          acc: Array<{ path: string; value: Record<string, unknown> }>,
          path: string
        ) => {
          const fullPath = 'vessels.self.' + path
          const pathMeta =
            (getMetadata(fullPath) as Record<string, unknown>) || {}
          const displayUnits = resolvePathDisplayUnits(
            path,
            pathMeta as PathUnitsMetadata,
            username,
            spark.sendDisplayUnitsOverride
          )
          if (displayUnits) {
            acc.push({ path, value: { ...pathMeta, displayUnits } })
          }
          return acc
        },
        []
      )

      if (meta.length > 0) {
        const timestamp = new Date().toISOString()
        spark.write({
          context: 'vessels.' + app.selfId,
          updates: [{ timestamp, meta }]
        })
      }
    }

    app.on('unitpreferencesChanged', onUnitPrefsChanged as () => void)
    spark.onDisconnects.push(() => {
      app.removeListener(
        'unitpreferencesChanged',
        onUnitPrefsChanged as () => void
      )
    })
  }

  if (spark.request.query?.sendCachedValues !== 'false') {
    sendLatestDeltas(app, app.deltaCache, app.selfContext, spark)
  }

  // Server events are not accumulated by the BackpressureManager (they
  // are not deltas), but they share the socket with it. Without this
  // check a client that cannot keep up with a burst of server events
  // — or a plugin emitting them in a loop — grows the send buffer
  // without bound and never hits the overflow limit deltas already
  // enforce.
  const writeEvent = (event: Delta) => {
    spark.write(event)
    spark.backpressureManager?.assertBufferSize()
  }

  if (spark.query.serverevents === 'all') {
    spark.hasServerEvents = true
    startServerEvents(
      app,
      spark,
      wrapWithVerifyWS(app.securityStrategy, spark, writeEvent)
    )
  }

  if (spark.query.events) {
    startEvents(
      app,
      spark,
      wrapWithVerifyWS(app.securityStrategy, spark, writeEvent),
      spark.query.events
    )
  }
}

function sendLatestDeltas(
  app: WsApp,
  deltaCache: DeltaCache,
  selfContext: string,
  spark: Spark
): void {
  let deltaFilter: (delta: WithContext) => boolean = () => false
  if (!spark.query.subscribe || spark.query.subscribe === 'self') {
    deltaFilter = (delta: WithContext): boolean => delta.context === selfContext
  } else if (spark.query.subscribe === 'all') {
    deltaFilter = (): boolean => true
  }

  deltaCache
    .getCachedDeltas(
      deltaFilter,
      spark.request.skPrincipal,
      undefined,
      spark.sourcePolicy
    )
    .forEach((delta) => {
      sendMetaData(app, spark, delta)
      spark.write(delta)
    })
}

function startServerLog(app: WsApp, spark: Spark): () => void {
  const onServerLogEvent = wrapWithVerifyWS(
    app.securityStrategy,
    spark,
    spark.write.bind(spark) as (delta: Delta) => void
  )
  app.on('serverlog', onServerLogEvent as (data: unknown) => void)
  spark.onDisconnects.push(() => {
    app.removeListener('serverlog', onServerLogEvent as (data: unknown) => void)
  })
  app.logging.getLog().forEach((log) => {
    spark.write({
      type: 'LOG',
      data: log
    })
  })
  return () => {
    app.removeListener('serverlog', onServerLogEvent as (data: unknown) => void)
  }
}

module.exports = wsInterface
