/* eslint-disable @typescript-eslint/no-require-imports */
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-this-alias */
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

import './networkConfig'
import './baconjs-compat'
import {
  Context,
  Delta,
  DeltaInputHandler,
  FullSignalK,
  getSourceId,
  hasForbiddenPathSegment,
  hasUnsafeSourceKey,
  Path,
  PropertyValues,
  SKVersion,
  SignalKApiId,
  SourceRef,
  Timestamp,
  Update,
  WithFeatures
} from '@signalk/server-api'
import { randomUUID } from 'crypto'
import express, { IRouter, NextFunction, Request, Response } from 'express'
import http from 'http'
import https from 'https'
import _ from 'lodash'
import path from 'path'
import { startApis } from './api'
import type { CourseApi } from './api/course'
import type { HistoryApiHttpRegistry } from './api/history'
import { ServerApp, SignalKMessageHub, WithConfig } from './app'
import { ConfigApp, load, sendBaseDeltas } from './config/config'
import { createDebug } from './debug'
import DeltaCache, { buildSrcToCanonicalMap } from './deltacache'
import {
  removeSavedDeltaCache,
  restoreDeltaCache,
  saveDeltaCacheWithin,
  StopOptions
} from './deltacachePersistence'
import DeltaChain from './deltachain'
import {
  getToPreferredDelta,
  sourceRefIdentity,
  ToPreferredDelta
} from './deltaPriority'
import { filterStaticSelfData } from './staticDataFilter'
import { incDeltaStatistics, startDeltaStatistics } from './deltastats'
import { checkForNewServerVersion } from './modules'
import { ConnectionTracker } from './connectionTracker'
import { getExternalPort, getPrimaryPort, getSecondaryPort } from './ports'
import {
  getCertificateOptions,
  getSecurityConfig,
  saveSecurityConfig,
  SecurityConfig,
  startSecurity,
  WithSecurityStrategy
} from './security.js'
import { setupCors } from './cors'
import {
  createExposureObserver,
  observeClientAddresses
} from './exposureWarning'
import SubscriptionManager from './subscriptionmanager'
import { PluginId, PluginManager } from './interfaces/plugins'
import { OpenApiDescription, OpenApiRecord } from './api/swagger'
import { WithProviderStatistics } from './deltastats'
import { buildProviderTalkerLookups } from './nmea0183TalkerGroups'
import { pipedProviders } from './pipedproviders'
import { EventsActorId, WithWrappedEmitter, wrapEmitter } from './events'
import { StalenessEnforcer } from './staleness'
import { ThrottledCaller } from './throttledCaller'
import { Zones } from './zones'
import { isManagingNotifications } from './api/notifications'
import checkNodeVersion from './version'
import { hostWithoutPort } from './hostHeader'
import helmet from 'helmet'
import {
  API_PATH_PREFIXES,
  apiContentSecurityPolicy
} from './apiContentSecurityPolicy'
const debug = createDebug('signalk-server')

import { migrateSourceRef } from './sourceref-migration'
import { StreamBundle } from './streambundle'

/**
 * Shallow-clones a delta so that an `unfilteredDelta` consumer mutating a
 * value or meta entry cannot corrupt the delta still travelling through
 * the main pipeline. The top-level delta and the `updates`/`values`/`meta`
 * arrays are copied; each value/meta entry is shallow-spread.
 *
 * **Contract:** consumers must not mutate nested objects within a `value`
 * (e.g. `value.position.latitude = …`). Deep cloning would isolate those
 * too but is too expensive on the per-delta hot path; if a consumer needs
 * to mutate nested fields it must `structuredClone` the value itself.
 */
function cloneDelta(delta: any): any {
  return {
    ...delta,
    updates: delta.updates?.map((update: any) => ({
      ...update,
      values: update.values
        ? update.values.map((v: any) => ({ ...v }))
        : update.values,
      meta: update.meta ? update.meta.map((m: any) => ({ ...m })) : update.meta
    }))
  }
}

// setPluginStatus / setProviderStatus each carry the full status list, and
// serverevents are written to every admin-UI WebSocket without backpressure,
// so a plugin calling them in a tight loop can push megabytes per second into
// each socket. Throttling the emit bounds that; the admin UI still sees the
// latest status within one interval.
const PROVIDER_STATUS_MIN_INTERVAL_MS = 1000
const PROVIDER_STATUS_REFRESH_INTERVAL_MS = 5 * 1000

class Server {
  app: ServerApp &
    WithConfig &
    WithFeatures &
    SignalKMessageHub &
    PluginManager &
    WithSecurityStrategy &
    IRouter &
    WithWrappedEmitter &
    WithProviderStatistics & {
      apis?: Array<SignalKApiId>
    }
  // Pending sourceRef migration timers; cleared on stop() so a deferred
  // migration scheduled before a restart cannot fire on a torn-down app.
  pendingSourceRefMigrations?: Set<NodeJS.Timeout>
  private providerStatusEmitter: ThrottledCaller
  private connections?: ConnectionTracker
  private secondaryConnections?: ConnectionTracker

  constructor(opts: { securityConfig: SecurityConfig }) {
    checkNodeVersion()
    const FILEUPLOADSIZELIMIT = process.env.FILEUPLOADSIZELIMIT || '10mb'
    const bodyParser = require('body-parser')
    const app = express() as any
    // First, so that requests CORS or the body parsers end are noted too.
    app.noteClientAddress = createExposureObserver(app)
    app.use(observeClientAddresses(app.noteClientAddress))
    app.use(require('compression')())
    app.use(
      helmet({
        // ENABLED (safe, no compatibility impact):
        xContentTypeOptions: true,
        xDnsPrefetchControl: true,
        xDownloadOptions: true,
        xPermittedCrossDomainPolicies: true,
        // Other sites get the origin only (scheme, host, port), never the path
        // or query; tile servers that require a Referer accept webapp requests.
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
        // Added after load(), since it depends on httpAlongsideSsl
        hsts: false,

        // DISABLED (would break chart plotters, plugins, webapps):
        frameguard: false, // Allow embedding in iframes (chart plotters, MFDs)
        // Webapps need different policies; API responses get their own below
        contentSecurityPolicy: false,
        crossOriginEmbedderPolicy: false,
        crossOriginOpenerPolicy: false,
        crossOriginResourcePolicy: false
      })
    )
    app.use(API_PATH_PREFIXES, apiContentSecurityPolicy)
    app.use(bodyParser.json({ limit: FILEUPLOADSIZELIMIT }))
    app.use(bodyParser.urlencoded({ extended: true }))

    this.app = app
    app.started = false
    _.merge(app, opts)

    load(app)

    // HSTS covers every port of a host, so a browser that saw it would
    // rewrite http:// on the plain port to https:// and fail. While the plain
    // HTTP listener runs, HTTPS responses carry max-age=0 instead, which
    // clears a policy a browser kept from before. The listener, not the saved
    // httpAlongsideSsl, decides: the setting takes effect on restart, and a
    // listener that failed to bind is cleared.
    const hsts = helmet.strictTransportSecurity()
    const clearHsts = helmet.strictTransportSecurity({ maxAge: 0 })
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (!app.plainHttpServer) {
        hsts(req, res, next)
      } else if (req.secure) {
        clearHsts(req, res, next)
      } else {
        next()
      }
    })

    // Apply trust proxy setting if configured
    if (app.config.settings.trustProxy !== undefined) {
      app.set('trust proxy', app.config.settings.trustProxy)
    }

    app.logging = require('./logging')(app)
    app.version = '0.0.1'

    setupCors(app, getSecurityConfig(app))
    startSecurity(app, opts ? opts.securityConfig : null)

    require('./serverroutes')(app, saveSecurityConfig, getSecurityConfig)
    require('./put').start(app)

    app.signalk = new FullSignalK(app.selfId, app.selfType)

    const maxListeners = process.env.EVENT_EMITTER_MAX_LISTENERS
      ? parseInt(process.env.EVENT_EMITTER_MAX_LISTENERS, 10)
      : 50
    if (maxListeners > 0) {
      app.signalk.setMaxListeners(maxListeners)
    }

    app.propertyValues = new PropertyValues()

    const deltachainV1 = new DeltaChain()
    const deltachainV2 = new DeltaChain()
    app.registerDeltaInputHandler = (handler: DeltaInputHandler) => {
      const unRegisterHandlers = [
        deltachainV1.register(handler),
        deltachainV2.register(handler)
      ]
      return () => unRegisterHandlers.forEach((f) => f())
    }

    app.providerStatus = {}

    // feature detection
    app.getFeatures = async (enabled?: boolean) => {
      return {
        apis: enabled === false ? [] : app.apis,
        plugins: await app.getPluginsList(enabled)
      }
    }

    // create first temporary pluginManager to get typechecks, as
    // app is any and not typechecked
    // TODO separate app.plugins and app.pluginsMap from app
    const pluginManager: PluginManager = {
      setPluginOpenApi: (pluginId: PluginId, openApi: OpenApiDescription) => {
        app.pluginsMap[pluginId].openApi = openApi
      },
      getPluginOpenApi: (pluginId: PluginId) => ({
        name: `plugins/${pluginId}`,
        path: `/plugins/${pluginId}`,
        apiDoc: app.pluginsMap[pluginId].openApi
      }),
      getPluginOpenApiRecords: () =>
        Object.keys(app.pluginsMap).reduce<OpenApiRecord[]>((acc, pluginId) => {
          if (app.pluginsMap[pluginId].openApi) {
            acc.push({
              name: `plugins/${pluginId}`,
              path: `/plugins/${pluginId}`,
              apiDoc: app.pluginsMap[pluginId].openApi
            })
          }
          return acc
        }, [])
    }
    Object.assign(app, pluginManager)

    const providerStatusEmitter = new ThrottledCaller(() => {
      app.emit('serverevent', {
        type: 'PROVIDERSTATUS',
        from: 'signalk-server',
        data: app.getProviderStatus()
      })
    }, PROVIDER_STATUS_MIN_INTERVAL_MS)
    this.providerStatusEmitter = providerStatusEmitter

    app.setPluginStatus = (providerId: string, statusMessage: string) => {
      doSetProviderStatus(providerId, statusMessage, 'status', 'plugin')
    }

    app.setPluginError = (providerId: string, errorMessage: string) => {
      doSetProviderStatus(providerId, errorMessage, 'error', 'plugin')
    }

    app.setProviderStatus = (providerId: string, statusMessage: string) => {
      doSetProviderStatus(providerId, statusMessage, 'status')
    }

    app.setProviderError = (providerId: string, errorMessage: string) => {
      doSetProviderStatus(providerId, errorMessage, 'error')
    }

    function doSetProviderStatus(
      providerId: string,
      statusMessage: string,
      type: string,
      statusType = 'provider'
    ) {
      if (!statusMessage) {
        delete app.providerStatus[providerId]
        return
      }

      if (_.isUndefined(app.providerStatus[providerId])) {
        app.providerStatus[providerId] = {}
      }
      const status = app.providerStatus[providerId]

      if (status.type === 'error' && status.message !== statusMessage) {
        status.lastError = status.message
        status.lastErrorTimeStamp = status.timeStamp
      }

      status.type = type
      status.id = providerId
      status.statusType = statusType
      status.timeStamp = new Date().toISOString()

      status.message = statusMessage

      providerStatusEmitter.request()
    }

    app.getProviderStatus = () => {
      const providerStatus = _.values(app.providerStatus)

      if (app.plugins) {
        app.plugins.forEach((plugin: any) => {
          try {
            if (
              typeof plugin.statusMessage === 'function' &&
              _.isUndefined(app.providerStatus[plugin.id])
            ) {
              let message = plugin.statusMessage()
              if (message) {
                message = message.trim()
                if (message.length > 0) {
                  providerStatus.push({
                    message,
                    type: 'status',
                    id: plugin.id,
                    statusType: 'plugin'
                  })
                }
              }
            }
          } catch (e) {
            console.error(e)
            providerStatus.push({
              message:
                'Error fetching provider status, see server log for details',
              type: 'status',
              id: plugin.id
            })
          }
        })
      }
      return providerStatus
    }

    app.registerHistoryProvider = (provider: any) => {
      app.historyProvider = provider
    }

    app.unregisterHistoryProvider = () => {
      delete app.historyProvider
    }

    // Initial passthrough — replaced by activateSourcePriorities() once
    // the engine is built. Keeps the type-shape compatible with the
    // routesPath property toPreferredDelta carries.
    const initialPassthrough = ((delta: any) =>
      delta) as unknown as ToPreferredDelta
    initialPassthrough.routesPath = () => false
    initialPassthrough.getMaxFailoverTimeoutMs = () => 0
    let toPreferredDelta: ToPreferredDelta = initialPassthrough

    // Terminal of the delta input handler chain: once every handler has
    // run on the raw delta, cache it, fan it out unfiltered, apply
    // source-priority filtering and dispatch the result. Defined once
    // (not per delta) and reads `toPreferredDelta` through the closure so
    // it picks up engine rebuilds. now / version are passed in by the
    // chain so this stays a single hoisted function on the hot path.
    const dispatchDelta = (handled: Delta, now: Date, version: SKVersion) => {
      if (app.deltaCache) {
        app.deltaCache.ingestDelta(handled)
      }
      app.signalk.emit('unfilteredDelta', cloneDelta(handled))
      const preferred = toPreferredDelta(handled, now, app.selfContext)
      if (version === SKVersion.v1) {
        app.signalk.addDelta(preferred)
      } else {
        app.signalk.emit('delta', preferred)
      }
    }
    // Translate `<label>.<numeric>` deltas to their `<label>.<canName>`
    // form so a saved canName-form ranking matches incoming refs from
    // providers that have useCanName off. The cache is keyed by the
    // sources tree's last-mutation marker (Object reference comparison
    // would suffice if signalk-schema replaced the object on every
    // change, but it mutates in place, so we rebuild on each call and
    // rely on Map construction being cheap for typical fleets).
    let cachedCanonicalMap: Map<string, string> | null = null
    let cachedCanonicalSnapshot: unknown = null
    const canonicaliseSourceRef = (sourceRef: string): string => {
      const sources = (app.signalk as any)?.sources
      if (sources !== cachedCanonicalSnapshot || cachedCanonicalMap === null) {
        cachedCanonicalSnapshot = sources
        cachedCanonicalMap = buildSrcToCanonicalMap(sources)
      }
      return cachedCanonicalMap.get(sourceRef) ?? sourceRef
    }
    // Refresh the canonical cache whenever a new device is observed or
    // a numeric-keyed source is replaced by a canName-keyed one. This
    // covers the cold-boot window where an early delta arrives before
    // the address claim and the engine briefly treats it as unknown.
    app.on('sourceRefChanged', () => {
      cachedCanonicalSnapshot = null
    })
    app.activateSourcePriorities = () => {
      try {
        cachedCanonicalSnapshot = null
        const s = app.config.settings
        // Seed the engine's per-path publisher tracking from the
        // already-loaded delta cache. After a server restart, the
        // cache holds every source the disk-persisted snapshot knows
        // about, but the engine's in-memory tracking is empty —
        // routesPath would return false for every path until two
        // distinct publishers' first live deltas arrive, and the
        // admin UI would briefly flash "no priority configured"
        // warnings on every multi-publisher path. Seeding closes
        // that window without persisting the engine's tracking
        // state separately on disk.
        const seenPublishersByPath = app.deltaCache?.getSelfPathPublishers
          ? app.deltaCache.getSelfPathPublishers()
          : undefined
        toPreferredDelta = getToPreferredDelta({
          groups: s.priorityGroups ?? [],
          overrides: s.priorityOverrides ?? {},
          fallbackMs: s.priorityDefaults?.fallbackMs,
          canonicalise: canonicaliseSourceRef,
          seenPublishersByPath
        })
        // Inject the engine's routes-this-path predicate into the
        // delta cache so onValue can avoid recording a "preferred"
        // winner for pass-through paths (no override, source not in
        // any active group, dormant override). Otherwise the admin
        // UI's Priority-filtered view would suppress every other
        // source on a path the engine isn't actually filtering.
        // setRoutesPathPredicate handles the bootstrap-snapshot
        // cleanup: it walks preferredSources and drops every entry
        // the new predicate no longer routes. Replaces the older
        // resetPreferredSourcesNotIn call which only knew about
        // overrides + group membership and not about path-claim
        // state inside the engine closure.
        app.deltaCache?.setRoutesPathPredicate?.(toPreferredDelta.routesPath)
      } catch (e) {
        console.error('getToPreferredDelta failed:', e)
      }
    }
    // Indirection through the live closure so the staleness enforcer
    // always reads the engine that activateSourcePriorities last built —
    // a hot-reload of priorities replaces the closure without the
    // enforcer needing to re-subscribe.
    app.getMaxFailoverTimeoutMs = (path: string): number =>
      toPreferredDelta.getMaxFailoverTimeoutMs(path)
    app.activateSourcePriorities()

    // Build a per-subscription priority engine that runs the user's
    // ranking with a sourceRef exclusion mask. Used by
    // SubscribeMessage.excludeSources / excludeSelf: a derived-data
    // plugin that publishes on the same path it consumes can still
    // receive the priority cascade across the upstream sources
    // without seeing its own output in the candidate set.
    //
    // Reads groups / overrides / fallbackMs from the live settings
    // each time so a per-subscription engine reflects whatever the
    // user has currently saved, and shares the canonicaliseSourceRef
    // closure so canName matching behaves the same as the global
    // engine. Seeding seenPublishersByPath is not needed — the
    // resulting engine is consumed by a single subscriber callback
    // and never feeds routesPath consumers.
    app.buildSubscriptionEngine = (
      excludeSourceRefs: string[]
    ): ToPreferredDelta => {
      const excludeIdentities = new Set<string>()
      for (const ref of excludeSourceRefs) {
        if (typeof ref === 'string' && ref.length > 0) {
          excludeIdentities.add(sourceRefIdentity(canonicaliseSourceRef(ref)))
        }
      }
      const s = app.config.settings
      return getToPreferredDelta({
        groups: s.priorityGroups ?? [],
        overrides: s.priorityOverrides ?? {},
        fallbackMs: s.priorityDefaults?.fallbackMs,
        canonicalise: canonicaliseSourceRef,
        excludeIdentities
      })
    }

    // Defer migration so that the moved device's own re-arbitration
    // address claim has time to land in app.signalk.sources first.
    // Without this delay, every legitimate address takeover would be
    // misclassified as a reclaim by the takeover guard, since the
    // arbitration loser only re-claims a fraction of a second later.
    // 10s is well within an admin-attention window and well past the
    // worst-case bus settling time observed on busy fleets.
    const SOURCE_REF_MIGRATION_DELAY_MS = 10_000
    const pendingSourceRefMigrations = new Set<NodeJS.Timeout>()
    this.pendingSourceRefMigrations = pendingSourceRefMigrations
    app.on(
      'sourceRefChanged',
      ({ oldRef, newRef }: { oldRef: string; newRef: string }) => {
        const handle = setTimeout(() => {
          pendingSourceRefMigrations.delete(handle)
          migrateSourceRef(app, oldRef, newRef)
        }, SOURCE_REF_MIGRATION_DELAY_MS)
        pendingSourceRefMigrations.add(handle)
      }
    )

    let providerTalkerLookups = buildProviderTalkerLookups(
      app.config.settings.pipedProviders
    )
    app.on('pipedProvidersStarted', () => {
      providerTalkerLookups = buildProviderTalkerLookups(
        app.config.settings.pipedProviders
      )
    })

    app.handleMessage = (
      providerId: string,
      data: Partial<Delta>,
      skVersion = SKVersion.v1
    ) => {
      if (data && Array.isArray(data.updates)) {
        incDeltaStatistics(app, providerId, data)

        if (
          typeof data.context === 'undefined' ||
          data.context === 'vessels.self'
        ) {
          data.context = ('vessels.' + app.selfId) as Context
        }

        if (
          typeof data.context === 'string' &&
          hasForbiddenPathSegment(data.context)
        ) {
          console.warn(
            `Discarding delta from ${providerId}: prototype key in context`
          )
          return
        }

        const now = new Date()
        data.updates = data.updates
          .map((update: Partial<Update>) => {
            if (!isValidUpdate(update)) {
              console.warn(
                `Discarding update from ${providerId}: invalid values entry (null or missing path)`
              )
              return undefined
            }

            if (hasPrototypeKey(update)) {
              console.warn(
                `Discarding update from ${providerId}: prototype key in source or path`
              )
              return undefined
            }

            if (typeof update.source !== 'undefined') {
              if (typeof update.source.src === 'number') {
                update.source.src = String(update.source.src)
              }
              // Respect an existing label if the upstream provider has
              // already set one that is schema-conformant (no slashes
              // or other special characters that would fail Signal K
              // $source validation). Remote Signal K servers forward
              // deltas that already carry their own label (e.g. canhat,
              // ydwg02); preserving that lets the receiving server
              // recognise the same physical device across transports.
              // Native providers and providers that set illegal labels
              // (e.g. a raw device path /dev/actisense) get normalised
              // to providerId.
              const existing = update.source.label
              if (
                typeof existing !== 'string' ||
                existing.length === 0 ||
                !/^[A-Za-z0-9-_.]+$/.test(existing)
              ) {
                update.source.label = providerId
              }
              if (!update.$source) {
                update.$source = getSourceId(update.source)
              }
              // Talker-group rewriting is a local-provider feature: only
              // apply it when this provider actually owns the label.
              if (
                update.source.type === 'NMEA0183' &&
                update.source.talker &&
                update.source.label === providerId
              ) {
                const lookup = providerTalkerLookups.get(providerId)
                if (lookup) {
                  const groupName = lookup.get(update.source.talker)
                  if (groupName) {
                    update.$source = (providerId + '.' + groupName) as SourceRef
                    update.source.talker = groupName
                  }
                }
              }
            } else {
              if (typeof update.$source === 'undefined') {
                update.$source = providerId as SourceRef
              }
            }
            if (!update.timestamp || app.config.overrideTimestampWithNow) {
              update.timestamp = now.toISOString() as Timestamp
            }

            if ('meta' in update && !Array.isArray(update.meta)) {
              debug(`handleMessage: ignoring invalid meta`, update.meta)
              delete update.meta
            }

            if ('values' in update || 'meta' in update) {
              return update as Update
            }
          })
          .filter((update) => update !== undefined)

        // No valid updates, discarding
        if (data.updates.length < 1) return

        try {
          // data.updates was just rebuilt above, so the resulting Partial<Delta>
          // is in practice a full Delta by the time it reaches the chain.
          const delta = filterStaticSelfData(data, app.selfContext) as Delta

          // Input handlers intercept the raw delta first, per the
          // registerDeltaInputHandler contract ("before they are
          // processed by the server"). Whatever a handler passes to
          // next() — modified or original — is what the cache, the
          // unfiltered bus, source-priority filtering and the full
          // model then see. A handler that never calls next() drops
          // the delta here, before any of that runs.
          const chain = skVersion === SKVersion.v1 ? deltachainV1 : deltachainV2
          chain.process(delta, dispatchDelta, now, skVersion)
        } catch (err) {
          console.error(err)
        }
      }
    }

    app.streambundle = new StreamBundle(app.selfId)
    // With management off an external handler owns notifications, and
    // legacy zone deltas would compete with it on the same paths.
    if (isManagingNotifications(app.config.settings)) {
      new Zones(app.streambundle, (delta: Delta) =>
        process.nextTick(() =>
          app.handleMessage('self.notificationhandler', delta)
        )
      )
    }
    app.signalk.on('delta', app.streambundle.pushDelta.bind(app.streambundle))
    app.signalk.on(
      'unfilteredDelta',
      app.streambundle.pushUnfilteredDelta.bind(app.streambundle)
    )
    app.subscriptionmanager = new SubscriptionManager(app)
    app.deltaCache = new DeltaCache(app, app.streambundle)
    try {
      restoreDeltaCache(app)
    } catch (err) {
      console.error(
        `Unable to restore cached values: ${(err as Error).message}`
      )
    }
    // Re-build the engine now that the delta cache is constructed
    // and has loaded its on-disk snapshot. The first call above ran
    // before app.deltaCache existed (so seenPublishersByPath was
    // undefined); rebuilding here lets the engine pick up the seed
    // and flip routesPath on for already-contended paths at boot.
    app.activateSourcePriorities()

    const serverStartId = randomUUID()
    app.getHello = () => ({
      name: app.config.name,
      version: app.config.version,
      self: `vessels.${app.selfId}`,
      roles: ['master', 'main'],
      timestamp: new Date(),
      serverStartId
    })

    app.isNmea2000OutAvailable = false
    app.on('nmea2000OutAvailable', () => {
      app.isNmea2000OutAvailable = true
    })

    installProcessErrorHandlers(app)
    app.stopAndExit = installShutdownHandlers(this)
  }

  start() {
    const self = this
    const app = this.app

    app.wrappedEmitter = wrapEmitter(app)
    app.emit = app.wrappedEmitter.emit
    app.on = app.wrappedEmitter.addListener as any
    app.addListener = app.wrappedEmitter.addListener as any

    this.app.intervals = []

    this.app.intervals.push(
      setInterval(
        app.signalk.pruneContexts.bind(
          app.signalk,
          (app.config.settings.pruneContextsMinutes || 60) * 60
        ),
        60 * 1000
      )
    )
    this.app.intervals.push(
      setInterval(
        app.deltaCache.pruneContexts.bind(
          app.deltaCache,
          (app.config.settings.pruneContextsMinutes || 60) * 60
        ),
        60 * 1000
      )
    )
    // Instantiate the enforcer here so deltaCache hooks can fire onIncoming
    // immediately. The timer is started only after server.listen succeeds —
    // a startup failure between this point and `app.started = true` would
    // otherwise leave an orphan interval ticking against a half-built app.
    if (app.config.settings.enforceDataTimeouts === true) {
      app.stalenessEnforcer = new StalenessEnforcer(app)
    } else {
      // Clear any instance from a previous start: reload() stops it but
      // keeps the reference, and start() would otherwise revive it even
      // though enforcement is now disabled.
      app.stalenessEnforcer = undefined
    }
    app.intervals.push(
      setInterval(
        () => self.providerStatusEmitter.callNow(),
        PROVIDER_STATUS_REFRESH_INTERVAL_MS
      )
    )

    function serverUpgradeIsAvailable(err: any, newVersion?: string) {
      if (err) {
        console.error(err)
        return
      }
      const msg = `A new version (${newVersion}) of the server is available`
      console.log(msg)
      app.handleMessage(app.config.name as Path, {
        updates: [
          {
            values: [
              {
                path: 'notifications.server.newVersion' as Path,
                value: {
                  state: 'normal',
                  method: [],
                  message: msg
                }
              }
            ]
          }
        ]
      })
    }
    if (!process.env.SIGNALK_DISABLE_SERVER_UPDATES) {
      checkForNewServerVersion(app.config.version, serverUpgradeIsAvailable)
      app.intervals.push(
        setInterval(
          () =>
            checkForNewServerVersion(
              app.config.version,
              serverUpgradeIsAvailable
            ),
          60 * 1000 * 60 * 24
        )
      )
    }

    this.app.providers = []

    app.lastServerEvents = {}
    app.on('serverevent', (event: any) => {
      if (event.type) {
        app.lastServerEvents[event.type] = event
      }
    })

    app.intervals.push(startDeltaStatistics(app))

    return new Promise(async (resolve, reject) => {
      createServer(app, async (err, server) => {
        if (err) {
          reject(err)
          return
        }
        app.server = server
        this.connections = new ConnectionTracker(server)
        app.interfaces = {}
        app.clients = 0

        debug('ID type: ' + app.selfType)
        debug('ID: ' + app.selfId)

        sendBaseDeltas(app as unknown as ConfigApp)

        app.apis = await startApis(app)
        await startInterfaces(app)
        startMdns(app)
        app.pipedProviders = pipedProviders(app as any)
        app.providers = app.pipedProviders.start()

        const primaryPort = getPrimaryPort(app)
        debug(`primary port:${primaryPort}`)
        server.listen(primaryPort, () => {
          console.log(
            typeof primaryPort === 'number'
              ? `signalk-server running at 0.0.0.0:${primaryPort}\n`
              : `signalk-server running on systemd socket fd ${primaryPort.fd}\n`
          )
          app.started = true
          app.stalenessEnforcer?.start()
          resolve(self)
        })
        const secondaryPort = getSecondaryPort(app)
        debug(`secondary port:${primaryPort}`)
        if (app.config.settings.ssl && secondaryPort) {
          if (app.config.settings.httpAlongsideSsl) {
            const plainServer = startPlainHttp(secondaryPort, server, () => {
              delete app.secondaryServer
              delete app.plainHttpServer
              delete this.secondaryConnections
            })
            app.secondaryServer = plainServer
            app.plainHttpServer = plainServer
            this.secondaryConnections = new ConnectionTracker(plainServer)
          } else {
            startRedirectToSsl(
              secondaryPort,
              getExternalPort(app),
              (anErr: any, aServer: any, connections: ConnectionTracker) => {
                if (!anErr) {
                  app.secondaryServer = aServer
                  this.secondaryConnections = connections
                }
              }
            )
          }
        }
      })
    })
  }

  reload(mixed: any) {
    let settings

    if (typeof mixed === 'string') {
      try {
        settings = require(path.join(process.cwd(), mixed))
      } catch (_e) {
        debug(`Settings file '${settings}' does not exist`)
      }
    }

    if (mixed !== null && typeof mixed === 'object') {
      settings = mixed
    }

    if (settings) {
      this.app.config.settings = settings
    }

    // stop() resolves only once the plugins have stopped and the HTTP server
    // has closed; a start() before that would lose its port and its timers to
    // the stop still running.
    //
    // A reload keeps the cache in memory, and a file saved for it would be
    // restored stale on a later start that follows a power cut.
    this.stop(undefined, { saveCachedValues: false })
      .catch((e) => console.error(e))
      .then(() => this.start())
      .catch((e) => console.error(e))

    return this
  }

  async stop(cb?: () => void, { saveCachedValues = true }: StopOptions = {}) {
    this.providerStatusEmitter.cancel()
    const { connections, secondaryConnections } = this
    if (!this.app.started || !connections) {
      return this
    }

    try {
      if (saveCachedValues) {
        await saveDeltaCacheWithin(
          this.app,
          SAVE_CACHED_VALUES_TIMEOUT_MS
        ).catch((err: Error) => {
          console.error(`Unable to save cached values: ${err.message}`)
        })
      } else {
        await removeSavedDeltaCache(this.app.config.configPath).catch(
          (err: Error) => {
            console.error(`Unable to remove saved values: ${err.message}`)
          }
        )
      }

      // The plugins interface resolves once every plugin's stop() has, and a
      // shutdown exits as soon as this method resolves: without the wait, a
      // plugin's asynchronous cleanup is cut off by process.exit.
      await Promise.all(
        _.map(this.app.interfaces, (intf: any, name: string) =>
          intf !== null &&
          typeof intf === 'object' &&
          typeof intf.stop === 'function'
            ? stopInterface(name, intf)
            : undefined
        )
      )

      this.app.intervals.forEach((interval) => {
        clearInterval(interval)
      })

      this.app.stalenessEnforcer?.stop()
      await (this.app as { courseApi?: CourseApi }).courseApi?.stop()

      // Cancel a pending history-provider grace timer; reload() creates
      // a fresh registry, so a timer left running here would emit a
      // stale HISTORYPROVIDERS event into the replay cache.
      ;(
        this.app as {
          historyApiHttpRegistry?: HistoryApiHttpRegistry
        }
      ).historyApiHttpRegistry?.stop()

      if (this.pendingSourceRefMigrations) {
        for (const handle of this.pendingSourceRefMigrations) {
          clearTimeout(handle)
        }
        this.pendingSourceRefMigrations.clear()
      }

      this.app.providers.forEach((providerHolder) => {
        providerHolder.pipeElements[0].end()
      })

      debug('Closing server...')

      const that = this
      return new Promise((resolve, reject) => {
        connections.close(CONNECTION_CLOSE_GRACE_MS, () => {
          debug('Server closed')
          if (secondaryConnections) {
            try {
              secondaryConnections.close(CONNECTION_CLOSE_GRACE_MS, () => {
                debug('Secondary server closed')
                delete that.app.secondaryServer
                delete that.app.plainHttpServer
                delete that.secondaryConnections
                that.app.started = false
                cb && cb()
                resolve(that)
              })
            } catch (err) {
              reject(err)
            }
          } else {
            that.app.started = false
            cb && cb()
            resolve(that)
          }
        })
      })
    } catch (err) {
      throw err
    }
  }
}

module.exports = Server

function identifyPluginFromStack(
  stack: string,
  plugins: Array<{ id: string; packageName: string }>
): string | undefined {
  for (const plugin of plugins) {
    if (stack.includes(plugin.packageName)) {
      return plugin.id
    }
  }
  return undefined
}

// Below a container runtime's default stop grace period, so the process can
// exit on its own before the runtime escalates to SIGKILL.
const SHUTDOWN_TIMEOUT_MS = 8000
// Time a shutdown keeps after the interfaces to clear timers, end providers
// and close the HTTP server before SHUTDOWN_TIMEOUT_MS forces the exit.
const TEARDOWN_RESERVE_MS = 2000
// Time a shutdown gives saving the cached values before the interfaces stop.
const SAVE_CACHED_VALUES_TIMEOUT_MS = 1000
const INTERFACE_STOP_TIMEOUT_MS =
  SHUTDOWN_TIMEOUT_MS - TEARDOWN_RESERVE_MS - SAVE_CACHED_VALUES_TIMEOUT_MS
// How long closing a server waits for its open connections to end before
// destroying them. The ws interface ends its clients 500 ms after it stops,
// so a client that answers still gets a clean close; closing the server and
// then the redirect server stays within TEARDOWN_RESERVE_MS.
const CONNECTION_CLOSE_GRACE_MS = 900

// Settles when the interface has stopped, has failed to, or has not within
// INTERFACE_STOP_TIMEOUT_MS, so that one interface can neither end the wait
// for the others nor keep Server.stop() from finishing.
function stopInterface(
  name: string,
  intf: { stop: () => unknown }
): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.error(
        `Interface ${name} did not stop within ${INTERFACE_STOP_TIMEOUT_MS}ms`
      )
      resolve()
    }, INTERFACE_STOP_TIMEOUT_MS)
  })
  const stopped = Promise.resolve()
    .then(() => intf.stop())
    .then(
      () => undefined,
      (err: unknown) => {
        console.error(`Error stopping interface ${name}:`, err)
      }
    )
  return Promise.race([stopped, timedOut]).finally(() => clearTimeout(timer))
}

let currentShutdownHandlers:
  { sigterm: () => void; sigint: () => void } | undefined

// In a container the server runs as PID 1, and the kernel does not apply
// default signal dispositions to PID 1 — a signal with no handler installed
// is discarded. Without these handlers SIGTERM does nothing, so every `docker
// stop` / `systemctl stop` waits out its grace period and ends in SIGKILL,
// which reports exit 137 and reads as a crash rather than the clean stop it
// was. Handling the signal also lets interfaces and providers close first.
function installShutdownHandlers(server: {
  stop: (cb?: () => void, options?: StopOptions) => Promise<unknown>
}) {
  // Process-wide listeners, so the most recently constructed Server owns
  // them: tests build several instances in one process, and a stopped
  // instance's stop() resolves immediately, which would exit the process
  // while the active one is still shutting down.
  if (currentShutdownHandlers) {
    process.off('SIGTERM', currentShutdownHandlers.sigterm)
    process.off('SIGINT', currentShutdownHandlers.sigint)
  }

  let shuttingDown = false

  const stopAndExit = (reason: string, options?: StopOptions) => {
    shuttingDown = true
    console.log(`${reason}, shutting down`)

    // Bounded: a provider or interface whose stop() never settles must not
    // turn a graceful shutdown into an indefinite one. The deadline sits
    // below a container runtime's default stop grace period (10s for Docker
    // and podman) so the process exits on its own terms rather than being
    // SIGKILLed at the same moment, which would report 137 regardless.
    // unref() so the timer does not itself keep the process alive.
    const forceExit = setTimeout(() => {
      console.error(
        `Shutdown did not complete within ${SHUTDOWN_TIMEOUT_MS}ms, exiting`
      )
      process.exit(1)
    }, SHUTDOWN_TIMEOUT_MS)
    forceExit.unref()

    server
      .stop(undefined, options)
      .then(() => {
        clearTimeout(forceExit)
        process.exit(0)
      })
      .catch((err) => {
        console.error('Error during shutdown:', err)
        clearTimeout(forceExit)
        process.exit(1)
      })
  }

  const shutdown = (signal: NodeJS.Signals) => {
    // A repeated signal means the caller is no longer waiting for an orderly
    // shutdown, so stop waiting for one.
    if (shuttingDown) {
      process.exit(128 + (signal === 'SIGINT' ? 2 : 15))
    }
    stopAndExit(`${signal} received`)
  }

  const sigterm = () => shutdown('SIGTERM')
  const sigint = () => shutdown('SIGINT')
  const handlers = { sigterm, sigint }
  currentShutdownHandlers = handlers
  process.on('SIGTERM', sigterm)
  process.on('SIGINT', sigint)

  // A restart from the admin UI relies on the process supervisor to bring
  // the server back, and must stop it the same way a signal does so plugins
  // and providers get to close. Like the signal handlers, it belongs to the
  // most recently constructed Server only.
  return (options?: StopOptions) => {
    if (currentShutdownHandlers === handlers && !shuttingDown) {
      stopAndExit('Restart requested', options)
    }
  }
}

function installProcessErrorHandlers(app: any) {
  process.on('uncaughtException', (err: Error) => {
    console.error('Uncaught exception:', err)
    if (app.plugins) {
      const pluginId = identifyPluginFromStack(err.stack ?? '', app.plugins)
      if (pluginId) {
        app.setPluginError(pluginId, `Uncaught error: ${err.message}`)
      }
    }
  })

  process.on('unhandledRejection', (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason))
    console.error('Unhandled rejection:', err)
    if (app.plugins) {
      const pluginId = identifyPluginFromStack(err.stack ?? '', app.plugins)
      if (pluginId) {
        app.setPluginError(pluginId, `Unhandled rejection: ${err.message}`)
      }
    }
  })
}

function createServer(app: any, cb: (err: any, server?: any) => void) {
  if (app.config.settings.ssl) {
    getCertificateOptions(app, (err: any, options: any) => {
      if (err) {
        cb(err)
      } else {
        debug('Starting server to serve both http and https')
        cb(null, https.createServer(options, app))
      }
    })
    return
  }
  let server
  try {
    debug('Starting server to serve only http')
    server = http.createServer(app)
  } catch (e) {
    cb(e)
    return
  }
  cb(null, server)
}

function startRedirectToSsl(
  port: number | { fd: number },
  redirectPort: number,
  cb: (e: unknown, server: any, connections: ConnectionTracker) => void
) {
  const redirectApp = express()
  redirectApp.use((req: Request, res: Response) => {
    const host = hostWithoutPort(req.headers.host ?? '')
    res.redirect(`https://${host}:${redirectPort}${req.path}`)
  })
  const server = http.createServer(redirectApp)
  const connections = new ConnectionTracker(server)
  server.listen(port, () => {
    console.log(
      typeof port === 'number'
        ? `Redirect server running on port ${port}`
        : `Redirect server running on systemd socket fd ${port.fd}`
    )
    cb(null, server, connections)
  })
}

// Hands every plain HTTP request and upgrade to the HTTPS server's own
// listeners, so routes, WebSockets and anything a plugin attaches to
// app.server behave the same on both ports.
function startPlainHttp(
  port: number,
  tlsServer: https.Server,
  onBindError: () => void
) {
  const server = http.createServer((req, res) =>
    tlsServer.emit('request', req, res)
  )
  server.on('upgrade', (req, socket, head) =>
    tlsServer.emit('upgrade', req, socket, head)
  )
  server.on('error', (err) => {
    console.error(`Plain HTTP server on port ${port.toString()}: ${err}`)
    if (!server.listening) {
      onBindError()
    }
  })
  server.listen(port, () => {
    console.log(`Plain HTTP server running on port ${port.toString()}`)
  })
  return server
}

function startMdns(app: ServerApp & WithConfig) {
  if (_.isUndefined(app.config.settings.mdns) || app.config.settings.mdns) {
    debug(`Starting interface 'mDNS'`)
    try {
      app.interfaces.mdns = require('./mdns')(app)
    } catch (ex) {
      console.error('Could not start mDNS:' + ex)
    }
  } else {
    debug(`Interface 'mDNS' was disabled in configuration`)
  }
}

async function startInterfaces(
  app: ServerApp & WithConfig & WithWrappedEmitter
) {
  debug.enabled &&
    debug('Interfaces config:' + JSON.stringify(app.config.settings.interfaces))
  const argv = (app as unknown as ConfigApp).argv
  const noPlugins = argv?.plugins === false
  const noWebapps = argv?.webapps === false
  type StartupCollections = {
    plugins: unknown[]
    pluginsMap: Record<string, unknown>
    getPluginsList: (enabled?: boolean) => Promise<unknown[]>
    webapps: unknown[]
    addons: unknown[]
    embeddablewebapps: unknown[]
    pluginconfigurators: unknown[]
  }
  const startupApp = app as unknown as StartupCollections
  if (noPlugins) {
    console.log('Plugins disabled by --no-plugins; skipping plugin loading')
    startupApp.plugins = []
    startupApp.pluginsMap = {}
    startupApp.getPluginsList = async () => []
  }
  if (noWebapps) {
    console.log('Webapps disabled by --no-webapps; skipping webapp loading')
    startupApp.webapps = []
    startupApp.addons = []
    startupApp.embeddablewebapps = []
    startupApp.pluginconfigurators = []
  }
  const skippedInterfaces = new Set<string>()
  if (noPlugins) {
    skippedInterfaces.add('plugins').add('wasm')
  }
  if (noWebapps) {
    skippedInterfaces.add('webapps').add('mfd_webapp')
  }
  const availableInterfaces = require('./interfaces')
  return await Promise.all(
    Object.keys(availableInterfaces).map(async (name) => {
      if (skippedInterfaces.has(name)) {
        debug.enabled &&
          debug(
            `Not loading interface '${name}' (disabled by command line flag)`
          )
        return
      }
      const theInterface = availableInterfaces[name]
      if (
        _.isUndefined(app.config.settings.interfaces) ||
        _.isUndefined((app.config.settings.interfaces || {})[name]) ||
        (app.config.settings.interfaces || {})[name]
      ) {
        debug(`Loading interface '${name}'`)
        const boundEventMethods = app.wrappedEmitter.bindMethodsById(
          `interface:${name}` as EventsActorId
        )

        const appCopy = {
          ...app,
          ...boundEventMethods
        }
        const handler = {
          set(obj: any, prop: any, value: any) {
            ;(app as any)[prop] = value
            return true
          },
          get(target: any, prop: string | symbol, _receiver: any) {
            return (app as any)[prop]
          }
        }
        const _interface = (appCopy.interfaces[name] = theInterface(
          new Proxy(appCopy, handler)
        ))
        if (_interface && _.isFunction(_interface.start)) {
          if (
            _.isUndefined(_interface.forceInactive) ||
            !_interface.forceInactive
          ) {
            debug(`Starting interface '${name}'`)
            _interface.data = await _interface.start()
          } else {
            debug(`Not starting interface '${name}' by forceInactive`)
          }
        }
      } else {
        debug(`Not loading interface '${name}' because of configuration`)
      }
    })
  )
}

function isValidUpdate(update: unknown): update is Partial<Update> {
  if (update === null || typeof update !== 'object') {
    return false
  }
  const values = (update as { values?: unknown }).values
  if ('values' in update && !Array.isArray(values)) {
    return false
  }
  if (
    Array.isArray(values) &&
    values.some(
      (v: unknown) =>
        v === null ||
        v === undefined ||
        typeof (v as { path?: unknown }).path !== 'string'
    )
  ) {
    return false
  }
  return true
}

// Sources and paths become object keys throughout the server, so one that
// names a prototype member must not get past the boundary.
function hasPrototypeKey(update: Partial<Update>): boolean {
  if (hasUnsafeSourceKey(update)) {
    return true
  }
  const { values, meta } = update as {
    values?: Array<{ path: string }>
    meta?: unknown
  }
  if (values) {
    for (const v of values) {
      if (hasForbiddenPathSegment(v.path)) {
        return true
      }
    }
  }
  if (Array.isArray(meta)) {
    for (const m of meta) {
      if (typeof m?.path === 'string' && hasForbiddenPathSegment(m.path)) {
        return true
      }
    }
  }
  return false
}
