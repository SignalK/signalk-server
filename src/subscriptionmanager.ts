/* eslint-disable @typescript-eslint/no-explicit-any */
/*
 * Copyright 2016 Teppo Kurki <teppo.kurki@iki.fi>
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

import {
  Context,
  SubscriptionManager as ISubscriptionManager,
  Unsubscribes,
  NormalizedDelta,
  Path,
  WithContext,
  SubscribeMessage,
  SubscriptionOptions,
  UnsubscribeMessage,
  SubscribeCallback,
  RelativePositionOrigin,
  Delta,
  SourceRef,
  Update,
  PathValue,
  Value
} from '@signalk/server-api'
import * as Bacon from 'baconjs'
import { isPointWithinRadius } from 'geolib'
import _, { forOwn, get, isString } from 'lodash'
import { createDebug } from './debug'
import DeltaCache, { CachedContexts } from './deltacache'
import { ToPreferredDelta } from './deltaPriority'
import { StreamBundle, toDelta } from './streambundle'
import { ContextMatcher } from './types'
import { wildcardMatcher } from './wildcard'
import {
  isUnsubscribeAll,
  isUnsubscribeById,
  UnknownSubscriptionIdError
} from './unsubscribe-message'
const debug = createDebug('signalk-server:subscriptionmanager')

// Node runs a timer with a longer delay after 1 ms
const MAX_TIMER_DELAY_MS = 2147483647
// limitRate waits 2 * minPeriod at most
const MAX_MIN_PERIOD_MS = Math.floor(MAX_TIMER_DELAY_MS / 2)

interface BusesMap {
  [path: Path]: Bacon.Bus<NormalizedDelta>
}

/**
 * Rate limits the values of `stream`, one path's bus, per context. A value goes out at once
 * when `minPeriod` ms have passed since the last one sent; of those that come
 * earlier the latest of each source is held. The held values go out, in the
 * order they came in, with the next value that comes after `minPeriod`, or
 * `2 * minPeriod` ms after the last one sent if none does. A source that keeps
 * sending thus gets its values through without delay, and the subscriber ends
 * up with the current value whichever source it is from.
 * Meta deltas pass unlimited: each may carry other fields than the last.
 */
function limitRate(
  stream: Bacon.EventStream<NormalizedDelta>,
  minPeriod: number
): Bacon.EventStream<NormalizedDelta> {
  return Bacon.fromBinder<NormalizedDelta>((sink) => {
    // Bacon's scheduler, like Bacon's own time-based operators, so tests can
    // drive the clock
    const scheduler = Bacon.getScheduler()
    const windows = new Map<
      Context,
      {
        sentAt: number
        timer: number
        held: Map<SourceRef, NormalizedDelta>
      }
    >()

    const openWindow = (context: Context) =>
      windows.set(context, {
        sentAt: scheduler.now(),
        timer: scheduler.setTimeout(() => endWindow(context), 2 * minPeriod),
        held: new Map()
      })

    // false once the subscriber wants no more
    const sendAll = (held: Map<SourceRef, NormalizedDelta>) => {
      for (const normalizedDelta of held.values()) {
        if (sink(normalizedDelta) === Bacon.noMore) return false
      }
      return true
    }

    const endWindow = (context: Context) => {
      const held = windows.get(context)?.held
      if (!held || held.size === 0) {
        windows.delete(context)
        return
      }
      openWindow(context)
      sendAll(held)
    }

    const unsubscribe = stream.onValue((normalizedDelta) => {
      const { context, $source, isMeta } = normalizedDelta
      if (isMeta) {
        sink(normalizedDelta)
        return
      }
      const current = windows.get(context)
      if (current && scheduler.now() - current.sentAt < minPeriod) {
        // A key set again keeps its place in a Map, so it is removed first.
        current.held.delete($source)
        current.held.set($source, normalizedDelta)
        return
      }
      openWindow(context)
      if (current) {
        scheduler.clearTimeout(current.timer)
        current.held.delete($source)
        if (!sendAll(current.held)) return
      }
      sink(normalizedDelta)
    })
    return () => {
      unsubscribe()
      windows.forEach(({ timer }) => scheduler.clearTimeout(timer))
      windows.clear()
    }
  })
}

// Run a delta through a per-subscription priority engine and return
// the filtered delta, or null if every update was emptied. The
// engine mutates update.values in place (a clone is made first so
// other subscribers/bridges sharing the source delta keep their copy
// intact), then anything with no surviving values is dropped.
function runPerSubEngine(
  engine: ToPreferredDelta,
  delta: Delta,
  now: Date,
  selfContext: string
): Delta | null {
  const cloned: Delta = {
    context: delta.context,
    updates: delta.updates.map((u: any) => {
      if ('values' in u && Array.isArray(u.values)) {
        return { ...u, values: u.values.slice() }
      }
      return { ...u }
    })
  }
  const result = engine(cloned, now, selfContext)
  if (!result || !result.updates) return null
  const surviving = result.updates.filter((u: any) => {
    if ('values' in u) {
      return Array.isArray(u.values) && u.values.length > 0
    }
    // meta-updates and other shapes pass through unchanged
    return true
  })
  if (surviving.length === 0) return null
  return { ...result, updates: surviving }
}

// The subscriptions named by a subscriptionId, per Unsubscribes array. A
// WebSocket or TCP connection keeps one array, which makes the ids unique
// per connection.
const namedSubscriptions = new WeakMap<Unsubscribes, Map<string, () => void>>()

const noop = () => {}

class SubscriptionManager implements ISubscriptionManager {
  streambundle: StreamBundle
  selfContext: string
  app: any
  constructor(app: any) {
    this.streambundle = app.streambundle
    this.selfContext = app.selfContext
    this.app = app
  }

  subscribe(
    command: SubscribeMessage,
    unsubscribes: Unsubscribes,
    errorCallback: (err: unknown) => void,
    callback: SubscribeCallback,
    user?: string,
    sourcePolicy?: 'preferred' | 'all',
    excludeSources?: SourceRef[],
    trusted = false
  ): () => void {
    const id = command.subscriptionId
    const named = namedSubscriptions.get(unsubscribes) ?? new Map()
    if (id !== undefined) {
      if (typeof id !== 'string' || id.length === 0) {
        errorCallback('subscriptionId must be a non-empty string')
        return noop
      }
      if (named.has(id)) {
        errorCallback(`subscriptionId '${id}' is already in use`)
        return noop
      }
    }

    let ended = false
    const own: Unsubscribes = []
    // A callback can release the subscription during the cache replay that
    // attach() runs, before attach() has registered every listener; one
    // registered after that would be out of reach of every unsubscribe.
    own.push = (...handles) => {
      if (ended) {
        handles.forEach((handle) => handle())
        return own.length
      }
      return Array.prototype.push.apply(own, handles)
    }
    const end = () => {
      ended = true
      own.forEach((unsubscribe) => unsubscribe())
      own.length = 0
      // A second release after the id was taken again must leave the new
      // owner's entry alone.
      if (id !== undefined && named.get(id) === release) {
        named.delete(id)
      }
    }
    // Callers run the whole array with forEach, so end() must not remove
    // itself from it; only a single unsubscribe does.
    const release = () => {
      end()
      const index = unsubscribes.indexOf(end)
      if (index >= 0) {
        unsubscribes.splice(index, 1)
      }
    }
    unsubscribes.push(end)
    if (id !== undefined) {
      named.set(id, release)
      namedSubscriptions.set(unsubscribes, named)
    }

    try {
      this.attach(
        command,
        own,
        errorCallback,
        (delta) => (ended ? undefined : callback(delta)),
        user,
        sourcePolicy,
        excludeSources,
        trusted
      )
    } catch (err) {
      release()
      throw err
    }
    return release
  }

  private attach(
    command: SubscribeMessage,
    unsubscribes: Unsubscribes,
    errorCallback: (err: unknown) => void,
    callback: SubscribeCallback,
    user: string | undefined,
    sourcePolicy: 'preferred' | 'all' | undefined,
    excludeSources: SourceRef[] | undefined,
    trusted: boolean
  ) {
    // The callback is plugin/client code that runs synchronously inside
    // Bacon dispatches: live bus fan-out, cache bootstrap replay and the
    // keys announcements new-path attachment rides on. An exception
    // escaping into a dispatch aborts delivery to every subscriber
    // registered after this one, and baconjs' Bus drains its re-entrant
    // push queue in a finally block, so a throw there leaves the bus
    // permanently stuck swallowing all further pushes — one broken
    // callback silences other subscriptions' path announcements for good.
    // Contain it here; the return value must pass through for Bacon.noMore.
    const guardedCallback: SubscribeCallback = (delta: Delta) => {
      try {
        return callback(delta)
      } catch (err) {
        try {
          errorCallback(err)
        } catch (errorCallbackError) {
          console.error(err)
          console.error(errorCallbackError)
        }
      }
    }
    const contextFilter = contextMatcher(
      this.selfContext,
      this.app,
      command,
      errorCallback
    )
    // Exclude semantics only make sense under the priority cascade.
    // Under sourcePolicy='all' the caller has opted into raw fan-out
    // and partial filtering would be surprising — log and ignore.
    // Sanitize at the boundary: a WebSocket message or plugin command
    // can carry empty strings or non-string entries, and an array
    // length > 0 of garbage shouldn't flip the subscription into
    // per-engine mode.
    const sanitizedExcludes = Array.isArray(excludeSources)
      ? excludeSources.filter(
          (ref): ref is SourceRef => typeof ref === 'string' && ref.length > 0
        )
      : []
    const effectiveExcludes =
      sourcePolicy === 'all' || sanitizedExcludes.length === 0
        ? undefined
        : sanitizedExcludes
    if (sourcePolicy === 'all' && sanitizedExcludes.length > 0) {
      debug(
        "ignoring excludeSources under sourcePolicy:'all' — excludes only apply to 'preferred'"
      )
    }
    // When the caller asks for exclude semantics, route through a
    // per-subscription priority engine fed from the unfiltered bus
    // (every source). Without excludes, keep the existing fast paths:
    // 'preferred' reads from the pre-filtered global bus, 'all' from
    // the unfiltered bus, neither needs a per-subscription engine.
    const perSubEngine: ToPreferredDelta | null =
      effectiveExcludes && this.app.buildSubscriptionEngine
        ? this.app.buildSubscriptionEngine(effectiveExcludes)
        : null
    const useUnfiltered = sourcePolicy === 'all' || perSubEngine !== null
    const buses = useUnfiltered
      ? this.streambundle.unfilteredBuses
      : this.streambundle.buses
    if (Array.isArray(command.subscribe)) {
      handleSubscribeRows(
        this.app,
        command.subscribe,
        unsubscribes,
        buses,
        contextFilter,
        guardedCallback,
        errorCallback,
        user,
        sourcePolicy,
        perSubEngine,
        this.selfContext,
        true,
        trusted
      )
      // listen to new keys and then use the same logic to check if we
      // want to subscribe, passing in a map with just that single bus.
      // No cache bootstrap here: a keys announcement is triggered by the
      // delta that is mid-dispatch, already ingested into the delta cache
      // (index.ts ingests before it emits), and its live push follows the
      // attach within the same dispatch — a cache replay would deliver
      // that first delta twice.
      unsubscribes.push(
        this.streambundle.keys.onValue((path) => {
          const newBuses: BusesMap = {}
          newBuses[path] = useUnfiltered
            ? this.streambundle.getUnfilteredBus(path)
            : this.streambundle.getBus(path)
          handleSubscribeRows(
            this.app,
            command.subscribe,
            unsubscribes,
            newBuses,
            contextFilter,
            guardedCallback,
            errorCallback,
            user,
            sourcePolicy,
            perSubEngine,
            this.selfContext,
            false
          )
        })
      )
    }

    // Handle announceNewPaths: announce all paths matching context (once each)
    // This allows clients with granular subscriptions to discover available paths
    // without subscribing to everything continuously
    if (command.announceNewPaths) {
      const announcedPaths = new Set<string>()

      // 1. Announce ALL existing paths matching context (send cached deltas once)
      // With a per-subscription engine in play, fetch every cached
      // source (sourcePolicy='all') and re-run the engine so the
      // bootstrap snapshot honours the exclude mask the same way live
      // deltas do. Without this, the announce-path replay would leak
      // the excluded source on its very first emission.
      const existingDeltas = this.app.deltaCache.getCachedDeltas(
        contextFilter,
        user,
        undefined,
        perSubEngine ? 'all' : sourcePolicy,
        trusted
      )
      if (existingDeltas) {
        const now = new Date()
        existingDeltas.forEach((delta: any) => {
          const filtered = perSubEngine
            ? runPerSubEngine(perSubEngine, delta, now, this.selfContext)
            : delta
          if (!filtered) return
          // Track which paths we've announced
          filtered.updates?.forEach((update: any) => {
            update.values?.forEach((vp: any) => {
              if (vp.path) {
                announcedPaths.add(vp.path)
              }
            })
          })
          guardedCallback(filtered)
        })
      }

      // 2. Listen for NEW paths appearing later and announce once
      unsubscribes.push(
        this.streambundle.keys.onValue((path: string) => {
          if (announcedPaths.has(path)) {
            return // Already announced this path
          }
          announcedPaths.add(path)

          // Subscribe to the bus to get the first value for this new path
          // We can't rely on deltaCache here because it might not have
          // received the value yet (race condition with keys.onValue)
          const bus = useUnfiltered
            ? this.streambundle.getUnfilteredBus(path as Path)
            : this.streambundle.getBus(path as Path)
          const unsubscribeBus = bus
            .filter(contextFilter)
            .take(1) // Only take the first value
            .map(toDelta)
            .onValue((delta: any) => {
              if (perSubEngine) {
                const filtered = runPerSubEngine(
                  perSubEngine,
                  delta,
                  new Date(),
                  this.selfContext
                )
                if (filtered) guardedCallback(filtered)
              } else {
                guardedCallback(delta)
              }
            })

          // Add to unsubscribes so it gets cleaned up
          unsubscribes.push(unsubscribeBus)
        })
      )
    }
  }

  unsubscribe(msg: UnsubscribeMessage, unsubscribes: Unsubscribes) {
    if (isUnsubscribeAll(msg)) {
      debug('Unsubscribe all')
      unsubscribes.forEach((unsubscribe) => unsubscribe())
      // clear unsubscribes
      unsubscribes.length = 0
    } else if (isUnsubscribeById(msg)) {
      const named = namedSubscriptions.get(unsubscribes)
      const unknown: string[] = []
      for (const id of msg.unsubscribe) {
        const release = named?.get(id)
        if (release) {
          release()
        } else {
          unknown.push(id)
        }
      }
      if (unknown.length > 0) {
        throw new UnknownSubscriptionIdError(unknown)
      }
    } else {
      throw new Error(
        `Only '{"context":"*","unsubscribe":[{"path":"*"}]}' or an unsubscribe listing subscriptionIds ('{"unsubscribe":["<id>"]}') is supported, received ${JSON.stringify(
          msg
        )}`
      )
    }
  }
}

function handleSubscribeRows(
  app: any,
  rows: SubscriptionOptions[],
  unsubscribes: Unsubscribes,
  buses: BusesMap,
  filter: ContextMatcher,
  callback: SubscribeCallback,
  errorCallback: any,
  user?: string,
  sourcePolicy?: 'preferred' | 'all',
  perSubEngine?: ToPreferredDelta | null,
  selfContext?: string,
  bootstrapFromCache?: boolean,
  trusted?: boolean
) {
  rows.reduce((acc, subscribeRow) => {
    if (subscribeRow.path !== undefined) {
      handleSubscribeRow(
        app,
        subscribeRow,
        unsubscribes,
        buses,
        filter,
        callback,
        errorCallback,
        user,
        sourcePolicy,
        perSubEngine,
        selfContext,
        bootstrapFromCache,
        trusted
      )
    }
    return acc
  }, unsubscribes)
}

interface App {
  deltaCache: DeltaCache
}

function handleSubscribeRow(
  app: App,
  subscribeRow: SubscriptionOptions,
  unsubscribes: Unsubscribes,
  buses: BusesMap,
  filter: ContextMatcher,
  callback: SubscribeCallback,
  errorCallback: any,
  user?: string,
  sourcePolicy?: 'preferred' | 'all',
  perSubEngine?: ToPreferredDelta | null,
  selfContext?: string,
  bootstrapFromCache?: boolean,
  trusted?: boolean
) {
  const matcher = wildcardMatcher(subscribeRow.path ?? '*')
  // The set of cached contexts matching filter is invariant across this
  // row's synchronous bus sweep — enumerate it once, lazily, instead of
  // re-scanning the whole cache and re-running the filter per context
  // for every matching path, which made a wildcard row's subscribe
  // O(paths × contexts) (#2874). Lazy: rows that never bootstrap from
  // the cache don't pay for the scan.
  let matchingContexts: CachedContexts | null = null
  const getMatchingContexts = () => {
    if (matchingContexts === null) {
      matchingContexts = app.deltaCache.getMatchingContexts(filter)
    }
    return matchingContexts
  }
  // iterate over all the buses, checking if we want to subscribe to its values
  forOwn(buses, (bus, key) => {
    // Root deltas (path '') carry vessel identity fields (name, mmsi,
    // communication.callsignVhf, ...) as one object value, mirroring their
    // attribute form in the full model. A row asking for such a leaf path
    // can never match the '' bus directly, so flatten root values into
    // per-leaf deltas for it. Rows whose pattern matches '' itself ('' and
    // wildcards) keep receiving the original root delta, so nothing is
    // delivered twice.
    const flattenRootValues = key === '' && !matcher(key)
    if (matcher(key) || flattenRootValues) {
      debug.enabled && debug('Subscribing to key ' + key)
      // Build Bacon stages only for rows that need them. A plain row (no
      // rate limiting, no root flattening, no per-subscription engine) is
      // delivered by a single inline sink further down instead, which
      // retains about a quarter of what filter().map().onValue() does.
      let filteredBus: Bacon.EventStream<NormalizedDelta> | null = null
      if (flattenRootValues) {
        filteredBus = bus
          .filter(filter)
          .flatMap(
            (normalizedDelta: NormalizedDelta) =>
              Bacon.fromArray(
                flattenRootDelta(normalizedDelta, matcher)
              ) as Bacon.EventStream<NormalizedDelta>
          )
      }
      if (perSubEngine) {
        // The engine judges source fallback by when a value arrives, so it
        // runs before minPeriod or period can hold the value back.
        const engine = perSubEngine
        filteredBus = (filteredBus ?? bus.filter(filter)).filter(
          (normalizedDelta: NormalizedDelta) =>
            runPerSubEngine(
              engine,
              toDelta(normalizedDelta),
              new Date(),
              selfContext ?? ''
            ) !== null
        )
      }
      if (subscribeRow.minPeriod) {
        if (subscribeRow.policy && subscribeRow.policy !== 'instant') {
          errorCallback(
            `minPeriod assumes policy 'instant', ignoring policy ${subscribeRow.policy}`
          )
        }
        let minPeriodValue = Number(subscribeRow.minPeriod)
        debug('minPeriod:' + subscribeRow.minPeriod)
        if (minPeriodValue > MAX_MIN_PERIOD_MS) {
          errorCallback(
            `minPeriod ${subscribeRow.minPeriod} is too long, using ${MAX_MIN_PERIOD_MS}`
          )
          minPeriodValue = MAX_MIN_PERIOD_MS
        }
        if (isNaN(minPeriodValue)) {
          errorCallback(
            `invalid minPeriod value '${subscribeRow.minPeriod}', ignoring`
          )
        } else if (key !== '') {
          // Timing policies are not applied on the '' bus (flattened rows
          // included): the stream carries values for multiple paths, so a
          // shared limit would hold back values of one path because another
          // path delivered first. Root identity data also arrives on AIS
          // static-report cadence, far slower than any practical period.
          debug('limiting rate')
          filteredBus = limitRate(
            filteredBus ?? bus.filter(filter),
            minPeriodValue
          )
        }
      } else if (
        subscribeRow.period ||
        (subscribeRow.policy && subscribeRow.policy === 'fixed')
      ) {
        if (subscribeRow.policy && subscribeRow.policy !== 'fixed') {
          errorCallback(
            `period assumes policy 'fixed', ignoring policy ${subscribeRow.policy}`
          )
        } else if (key !== '') {
          // we can not apply period for empty path subscriptions
          let interval = Number(subscribeRow.period) || 1000
          if (interval > MAX_TIMER_DELAY_MS) {
            errorCallback(
              `period ${subscribeRow.period} is too long, using ${MAX_TIMER_DELAY_MS}`
            )
            interval = MAX_TIMER_DELAY_MS
          }
          filteredBus = (filteredBus ?? bus.filter(filter))
            .bufferWithTime(interval)
            .flatMapLatest((bufferedValues: any) => {
              const uniqueValues = _(bufferedValues)
                .reverse()
                .uniqBy(
                  (value) =>
                    value.context + ':' + value.$source + ':' + value.path
                )
                // in the order they came in, so a source that took over
                // within the period is sent last
                .reverse()
                .value()
              return Bacon.fromArray(uniqueValues)
            })
        }
      }
      if (subscribeRow.format && subscribeRow.format !== 'delta') {
        errorCallback('Only delta format supported, using it')
      }
      if (
        subscribeRow.policy &&
        !['instant', 'fixed'].some((s) => s === subscribeRow.policy)
      ) {
        errorCallback(
          `Only 'instant' and 'fixed' policies supported, ignoring policy ${subscribeRow.policy}`
        )
      }
      if (filteredBus) {
        unsubscribes.push(filteredBus.map(toDelta).onValue(callback))
      } else {
        // Plain row: no stages needed. Returning the callback's result keeps
        // Bacon.noMore working the same as through a filter/map chain.
        unsubscribes.push(
          bus.onValue((normalizedDelta: NormalizedDelta) => {
            if (filter(normalizedDelta)) {
              return callback(toDelta(normalizedDelta))
            }
          })
        )
      }

      // Bootstrap snapshot at subscribe time only: fetch every source's
      // last cached value (sourcePolicy='all') when a per-subscription
      // engine owns this subscription, then replay through the engine so
      // the snapshot honours the exclude mask. Without the override the
      // snapshot would carry the global preferred winner — which may BE
      // the excluded source — and the subscriber would see it once on
      // startup.
      if (bootstrapFromCache) {
        const cached = app.deltaCache.getCachedDeltasForContexts(
          getMatchingContexts(),
          user,
          key,
          perSubEngine ? 'all' : sourcePolicy,
          trusted
        )
        const latest =
          flattenRootValues && cached
            ? flattenCachedRootDeltas(cached, matcher)
            : cached
        if (latest) {
          if (perSubEngine) {
            const now = new Date()
            for (const delta of latest) {
              const filtered = runPerSubEngine(
                perSubEngine,
                delta,
                now,
                selfContext ?? ''
              )
              if (filtered) callback(filtered)
            }
          } else {
            latest.forEach(callback)
          }
        }
      }
    }
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collectLeaves(
  obj: Record<string, unknown>,
  prefix: string,
  accept: (path: string) => boolean,
  leaves: PathValue[]
) {
  for (const key of Object.keys(obj)) {
    const path = prefix === '' ? key : `${prefix}.${key}`
    const value = obj[key]
    if (isPlainObject(value)) {
      collectLeaves(value, path, accept, leaves)
    } else if (accept(path)) {
      leaves.push({ path: path as Path, value: value as Value })
    }
  }
}

function flattenRootDelta(
  normalizedDelta: NormalizedDelta,
  accept: (path: string) => boolean
): NormalizedDelta[] {
  if (normalizedDelta.isMeta || !isPlainObject(normalizedDelta.value)) {
    return []
  }
  const leaves: PathValue[] = []
  collectLeaves(normalizedDelta.value, '', accept, leaves)
  return leaves.map((leaf) => ({
    context: normalizedDelta.context,
    source: normalizedDelta.source,
    $source: normalizedDelta.$source,
    timestamp: normalizedDelta.timestamp,
    path: leaf.path,
    value: leaf.value,
    state: normalizedDelta.state,
    isMeta: false
  }))
}

function flattenCachedRootDeltas(
  deltas: Delta[],
  accept: (path: string) => boolean
): Delta[] {
  return deltas.reduce<Delta[]>((acc, delta) => {
    const updates = delta.updates.reduce<Update[]>((updatesAcc, update) => {
      if ('values' in update) {
        const values: PathValue[] = []
        for (const pathValue of update.values) {
          if (pathValue.path === '' && isPlainObject(pathValue.value)) {
            collectLeaves(pathValue.value, '', accept, values)
          }
        }
        if (values.length > 0) {
          updatesAcc.push({ ...update, values })
        }
      }
      return updatesAcc
    }, [])
    if (updates.length > 0) {
      acc.push({ context: delta.context, updates })
    }
    return acc
  }, [])
}

function contextMatcher(
  selfContext: string,
  app: any,
  subscribeCommand: SubscribeMessage,
  errorCallback: any
): ContextMatcher {
  debug.enabled && debug('subscribeCommand:' + JSON.stringify(subscribeCommand))
  if (subscribeCommand.context) {
    if (isString(subscribeCommand.context)) {
      const context = subscribeCommand.context
      if (
        !context.includes('*') &&
        context !== 'self' &&
        context !== 'vessels.self'
      ) {
        return Object.assign(
          (delta: WithContext) => delta.context === context,
          { literalContext: context }
        )
      }
      const matches = wildcardMatcher(subscribeCommand.context)
      return (normalizedDeltaData: WithContext) =>
        matches(normalizedDeltaData.context) ||
        ((subscribeCommand.context === 'vessels.self' ||
          subscribeCommand.context === 'self') &&
          normalizedDeltaData.context === selfContext)
    } else if ('radius' in subscribeCommand.context) {
      if (
        !Number.isFinite(get(subscribeCommand.context, 'radius')) ||
        !Number.isFinite(get(subscribeCommand.context, 'position.latitude')) ||
        !Number.isFinite(get(subscribeCommand.context, 'position.longitude'))
      ) {
        errorCallback(
          'Please specify a radius and position for relativePosition'
        )
        return () => false
      }
      return (normalizedDeltaData: WithContext) =>
        checkPosition(
          app,
          subscribeCommand.context as RelativePositionOrigin,
          normalizedDeltaData
        )
    }
  }
  return () => true
}

function checkPosition(
  app: any,
  origin: RelativePositionOrigin,
  normalizedDelta: WithContext
): boolean {
  const vessel = get(app.signalk.root, normalizedDelta.context)
  const position = get(vessel, 'navigation.position')

  return (
    position &&
    position.value &&
    Number.isFinite(position.value.latitude) &&
    Number.isFinite(position.value.longitude) &&
    isPointWithinRadius(position.value, origin.position, origin.radius)
  )
}

export = SubscriptionManager
