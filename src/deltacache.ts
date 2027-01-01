/* eslint-disable @typescript-eslint/no-explicit-any */
/*
 * Copyright 2017 Scott Bender <scott@scottbender.net>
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

import { createDebug } from './debug'
const debug = createDebug('signalk-server:deltacache')
import { FullSignalK, getSourceId } from '@signalk/server-api'
import _, { isUndefined } from 'lodash'
import { readFileSync } from 'fs'
import { join } from 'path'
import { atomicWriteFile } from './atomicWrite'
import { toDelta, StreamBundle } from './streambundle'
import { ContextMatcher, SignalKServer } from './types'
import {
  Context,
  Delta,
  FORBIDDEN_PATH_KEYS,
  NormalizedDelta,
  Path,
  SourceRef
} from '@signalk/server-api'
import { isFanOutPriorities, sourceRefIdentity } from './deltaPriority'

const SOURCES_CACHE_FILE = 'sources-cache.json'

// Maximum time since a source's last accepted delta before it is considered
// offline for POSITION_SOURCES purposes. Picked to be longer than typical
// NMEA position update rates (1–10 Hz on N2K, 1 Hz on NMEA0183) but short
// enough that a disconnected GNSS receiver flips to "offline" in the admin
// UI within a minute, so users notice missing antennas before they navigate
// by them.
const POSITION_SOURCE_TTL_MS = 60 * 1000
// How often to re-evaluate POSITION_SOURCES so silent publishers fall off
// even when no new delta arrives to trigger an emit.
const POSITION_SOURCE_SWEEP_MS = 15 * 1000

interface StringKeyed {
  [key: string]: any
}

// Opaque handle for consumers: context branches of the cache as returned
// by getMatchingContexts and consumed by getCachedDeltasForContexts.
export type CachedContexts = StringKeyed[]

/**
 * Build a `<label>.<src>` → `<label>.<canName>` map from the Signal K
 * sources summary tree.
 *
 * Providers with `useCanName: true` emit deltas tagged with the canName
 * form once the device's PGN 60928 has been observed. Frames that
 * arrived before that point — common with UDP gateways that miss the
 * early ISO Address Claim — leak out tagged by numeric src and create
 * stale leaves that survive in the cache. Returning a translation map
 * here lets callers collapse those duplicates back onto the canonical
 * canName form.
 *
 * Providers with `useCanName` off never populate `n2k.canName`; the
 * map stays empty and callers see refs unchanged.
 */
export function buildSrcToCanonicalMap(sources: unknown): Map<string, string> {
  const out = new Map<string, string>()
  if (!sources || typeof sources !== 'object') return out
  try {
    for (const [label, conn] of Object.entries(sources)) {
      if (!conn || typeof conn !== 'object') continue
      for (const [src, dev] of Object.entries(
        conn as Record<string, unknown>
      )) {
        if (src === 'type' || src === 'label') continue
        if (!dev || typeof dev !== 'object') continue
        const canName = (dev as any)?.n2k?.canName
        if (typeof canName === 'string' && canName.length > 0) {
          out.set(`${label}.${src}`, `${label}.${canName}`)
        }
      }
    }
  } catch {
    // best-effort — never block multi-source detection on a malformed
    // sources tree
  }
  return out
}

/**
 * Collect the IDs of providers in `settings.pipedProviders` that are
 * currently enabled. Skips entries with `enabled: false` (matching the
 * convention in `pipedproviders.ts`: undefined is treated as enabled).
 *
 * Returns an empty Set when the settings tree is missing or empty —
 * callers must skip the prune in that case so a fresh install (or a
 * settings file we can't read) doesn't wipe out the entire cache.
 */
export function collectProviderIds(pipedProviders: unknown): Set<string> {
  const out = new Set<string>()
  if (!Array.isArray(pipedProviders)) return out
  for (const p of pipedProviders) {
    if (p && typeof p === 'object') {
      const enabled = (p as { enabled?: unknown }).enabled
      if (enabled === false) continue
      const id = (p as { id?: unknown }).id
      if (typeof id === 'string' && id.length > 0) {
        out.add(id)
      }
    }
  }
  return out
}

/**
 * Remove cache entries whose `<providerId>.<rest>` key prefix is not in
 * `knownProviderIds`. Mutates the input object and returns the number
 * of entries removed.
 *
 * If `knownProviderIds` is empty, leaves the cache untouched so a
 * misread settings file can't drop the user's whole history.
 */
export function pruneSourcesByProvider(
  cached: Record<string, unknown>,
  knownProviderIds: Set<string>
): number {
  if (knownProviderIds.size === 0) return 0
  let dropped = 0
  for (const key of Object.keys(cached)) {
    const dotIdx = key.indexOf('.')
    const providerId = dotIdx > 0 ? key.slice(0, dotIdx) : key
    if (!knownProviderIds.has(providerId)) {
      delete cached[key]
      dropped++
    }
  }
  return dropped
}

export default class DeltaCache {
  cache: StringKeyed = {}
  lastModifieds: StringKeyed = {}
  private restoredValues: NormalizedDelta[] = []
  // Restored values that no live delta has replaced yet. Only live values
  // are saved for the next start, so a value whose source has gone quiet
  // is kept over one restart, not forever.
  private restoredMessages = new WeakSet<NormalizedDelta>()
  app: SignalKServer
  private streambundle: StreamBundle
  defaults: any
  sourceDeltas: StringKeyed = {}
  cachedContextPaths: {
    [context: string]: {
      [path: string]: string[]
    }
  } = Object.create(null)
  private sourcesCachePath: string | null = null
  private saveTimer: ReturnType<typeof setTimeout> | null = null
  private preferredSources: Map<string, SourceRef> = new Map()
  private multiSourceTimer: ReturnType<typeof setTimeout> | null = null
  private lastEmittedMultiSourceCount = 0
  private livePreferredEmitTimer: ReturnType<typeof setTimeout> | null = null
  private livePreferredDirtyPaths: Set<string> = new Set()
  private lastEmittedPositionSources: string[] = []

  // Cached `<label>.<src> → <label>.<canName>` translation, refreshed
  // whenever `app.signalk.sources` is replaced or sourceRefChanged
  // fires. Without this, livePreferredSources reports raw refs that
  // don't match the canName-form ranking saved in priorities.json,
  // and the admin UI's wins/Preferred badge disagrees with the engine.
  private canonicalMap: Map<string, string> | null = null
  private canonicalSnapshot: unknown = null

  private subscribedPaths = new Set<string>()

  // Predicate the engine fills in via setRoutesPathPredicate. When set,
  // onValue uses it to decide whether updating preferredSources for an
  // incoming (path, sourceRef) means anything to the admin UI — for
  // pass-through paths (no override, source not in any active group)
  // we deliberately skip the write so the Data Browser's "Priority
  // filtered" view doesn't suppress every other source on a path that
  // the engine isn't actually filtering.
  private routesPath: ((path: string, sourceRef: string) => boolean) | null =
    null

  constructor(app: SignalKServer, streambundle: StreamBundle) {
    this.app = app
    this.streambundle = streambundle
    streambundle.keys.onValue((key) => {
      if (this.subscribedPaths.has(key)) return
      this.subscribedPaths.add(key)
      streambundle.getBus(key).onValue(this.onValue.bind(this))
    })

    // Refresh the canonical translation when a new device is observed
    // or a numeric-keyed source is replaced by a canName-keyed one.
    ;(app as any).on?.('sourceRefChanged', () => {
      this.canonicalSnapshot = null
    })

    this.loadSourcesCache()

    // String.split() is heavy enough and called frequently enough
    // to warrant caching the result. Has a noticeable effect
    // on throughput of a server going full blast with the n2k
    // sample data and the memory hit is negligible. The cache
    // must be pruned, or AIS vessel data will stick forever.
    // No fancy pruning, just clear & let it recreate.
    setInterval(
      () => {
        this.cachedContextPaths = Object.create(null)
      },
      5 * 60 * 1000
    )

    // Re-evaluate POSITION_SOURCES on a timer so silent publishers age
    // out even when no new delta arrives to trigger an emit. The change
    // detection in emitPositionSources keeps the event off the bus when
    // the resulting set hasn't shifted.
    setInterval(() => this.emitPositionSources(), POSITION_SOURCE_SWEEP_MS)
  }

  getContextAndPathParts(msg: NormalizedDelta): string[] {
    let result
    if (
      !FORBIDDEN_PATH_KEYS.has(msg.context) &&
      this.cachedContextPaths[msg.context] &&
      (result = this.cachedContextPaths[msg.context][msg.path])
    ) {
      return result
    }

    let contextAndPathParts = msg.context.split('.')
    if (msg.path.length !== 0) {
      contextAndPathParts = contextAndPathParts.concat(msg.path.split('.'))
    }
    // A prototype key anywhere in context or path is never cached;
    // getLeafObject rejects the parts too.
    if (contextAndPathParts.some((p) => FORBIDDEN_PATH_KEYS.has(p))) {
      return contextAndPathParts
    }
    if (!this.cachedContextPaths[msg.context]) {
      this.cachedContextPaths[msg.context] = Object.create(null)
    }
    this.cachedContextPaths[msg.context][msg.path] = contextAndPathParts
    return contextAndPathParts
  }

  canonicaliseSourceRef(sourceRef: string): string {
    const sources = (this.app.signalk as any)?.sources
    if (sources !== this.canonicalSnapshot || this.canonicalMap === null) {
      this.canonicalSnapshot = sources
      this.canonicalMap = buildSrcToCanonicalMap(sources)
    }
    return this.canonicalMap.get(sourceRef) ?? sourceRef
  }

  onValue(msg: NormalizedDelta) {
    // debug(`onValue ${JSON.stringify(msg)}`)

    if (msg.isMeta) {
      // ignore meta data since it's getting managed by FullSignalK
      return
    }

    const sourceRef = ensureHasDollarSource(msg)
    if (FORBIDDEN_PATH_KEYS.has(sourceRef)) {
      return
    }
    const leaf = getLeafObject(
      this.cache,
      this.getContextAndPathParts(msg),
      true
    )
    // getLeafObject returns null when the context/path contains a
    // prototype key; drop the delta rather than pollute Object.prototype.
    if (!leaf) {
      return
    }

    if (msg.path.length !== 0) {
      const isNewSource = !leaf[sourceRef]
      leaf[sourceRef] = msg
      const prefKey = msg.context + '\0' + msg.path
      // The priority engine matches by canonical (canName) form. Store
      // the same canonical ref in preferredSources so the livePreferred
      // stream and the wins/Preferred badge in the admin UI compare
      // like-for-like with the saved priorities.json. Falls through to
      // the raw ref when no canName is known (cold boot, non-N2K).
      const canonicalRef = this.canonicaliseSourceRef(sourceRef) as SourceRef
      // Skip the preferred-source bookkeeping when the engine isn't
      // routing this path — e.g. no override, source not in any active
      // group, or an override gone dormant because its parent group
      // was deactivated. Otherwise onValue would record a "winner"
      // for a pass-through path and the admin UI's Priority-filtered
      // view would suppress the other sources on that path.
      if (this.routesPath && !this.routesPath(msg.path, sourceRef)) {
        const prevSource = this.preferredSources.get(prefKey)
        if (prevSource !== undefined) {
          this.preferredSources.delete(prefKey)
          this.livePreferredDirtyPaths.add(prefKey)
          this.scheduleLivePreferredEmit()
        }
      } else {
        const prevSource = this.preferredSources.get(prefKey)
        this.preferredSources.set(prefKey, canonicalRef)
        // Only mark the path dirty for the LIVEPREFERRED stream when
        // the winning source actually changed — otherwise every
        // accepted delta would queue a redundant emit.
        if (prevSource !== canonicalRef) {
          this.livePreferredDirtyPaths.add(prefKey)
          this.scheduleLivePreferredEmit()
        }
      }
      if (isNewSource && msg.path === 'navigation.position') {
        this.scheduleMultiSourceEmit()
      }
    } else if (msg.value) {
      _.keys(msg.value).forEach((key) => {
        if (FORBIDDEN_PATH_KEYS.has(key)) {
          return
        }
        if (!Object.hasOwn(leaf, key) || !leaf[key]) {
          leaf[key] = {}
        }
        leaf[key][sourceRef] = msg
      })
    }
    this.lastModifieds[msg.context] = Date.now()
  }

  private scheduleMultiSourceEmit() {
    if (this.multiSourceTimer) return
    this.multiSourceTimer = setTimeout(() => {
      this.multiSourceTimer = null
      this.emitMultiSourcePaths()
    }, 2000)
  }

  private scheduleLivePreferredEmit() {
    if (this.livePreferredEmitTimer) return
    // 1s debounce: priority transitions are user-visible but not
    // latency-critical; coalescing many flips into one event keeps the
    // admin-ui WS quiet during noisy startup or heavy reconnect.
    this.livePreferredEmitTimer = setTimeout(() => {
      this.livePreferredEmitTimer = null
      const dirty = this.livePreferredDirtyPaths
      this.livePreferredDirtyPaths = new Set()
      // Empty string is a tombstone: a path whose preferred entry was
      // dropped server-side (priority engine rebuilt with that path
      // pass-through, source removed, etc). Without an explicit
      // signal the client's mergeLivePreferredSources would keep the
      // stale winner forever and the Data Browser's Priority-filtered
      // view would suppress every other source on that path.
      const data: Record<string, string> = {}
      for (const key of dirty) {
        const sourceRef = this.preferredSources.get(key)
        data[key] = sourceRef ?? ''
      }
      if (Object.keys(data).length === 0) return
      ;(this.app as any).emit('serverevent', {
        type: 'LIVEPREFERREDSOURCES',
        data
      })
    }, 1000)
  }

  /**
   * Snapshot of the current "winning" source per path, keyed as
   * `${context}\0${path}`. Updated by onValue on every accepted delta;
   * reflects what the priority engine is actually routing right now.
   */
  getLivePreferredSources(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [key, ref] of this.preferredSources) out[key] = ref
    return out
  }

  private emitMultiSourcePaths() {
    const paths = this.getMultiSourcePaths()
    const count = Object.keys(paths).length
    const countChanged = count !== this.lastEmittedMultiSourceCount
    this.lastEmittedMultiSourceCount = count
    ;(this.app as any).emit('serverevent', {
      type: 'MULTISOURCEPATHS',
      data: paths
    })
    ;(this.app as any).emit('serverevent', {
      type: 'RECONCILEDGROUPS',
      data: this.getReconciledGroups()
    })
    if (countChanged) {
      this.scheduleMultiSourceEmit()
    }
    this.emitPositionSources()
  }

  /**
   * `getSourcesForPath('navigation.position')` filtered by per-source
   * freshness so disconnected publishers fall off after the TTL. Shared
   * between the live event emitter and the REST GET handler so a cold
   * page-load sees the same set the websocket would deliver moments later.
   */
  getActivePositionSources(): string[] {
    const sources = this.getSourcesForPath('navigation.position')
    const sourceMeta = (this.app.signalk as any)?.sourceMeta as
      Record<string, { lastSeen?: number }> | undefined
    if (!sourceMeta) return sources.slice().sort()
    const cutoff = Date.now() - POSITION_SOURCE_TTL_MS
    // sourceMeta is stamped under the raw update.$source while `sources`
    // holds canonical (canName-form) refs, so a device whose frames are
    // tagged with the numeric-src alias would look stale under its
    // canonical key. Fold every alias's freshness onto its canonical ref.
    const lastSeenByCanonical = new Map<string, number>()
    for (const [ref, meta] of Object.entries(sourceMeta)) {
      const t = meta?.lastSeen
      if (typeof t !== 'number') continue
      const canonical = this.canonicaliseSourceRef(ref)
      const prev = lastSeenByCanonical.get(canonical)
      if (prev === undefined || t > prev) {
        lastSeenByCanonical.set(canonical, t)
      }
    }
    return sources
      .filter((ref) => {
        const t = lastSeenByCanonical.get(ref)
        return t !== undefined && t >= cutoff
      })
      .sort()
  }

  private emitPositionSources() {
    const sorted = this.getActivePositionSources()
    const changed =
      sorted.length !== this.lastEmittedPositionSources.length ||
      sorted.some((s, i) => s !== this.lastEmittedPositionSources[i])
    if (changed) {
      this.lastEmittedPositionSources = sorted
      // Emit the sorted list so successive events have stable ordering;
      // otherwise clients diffing payloads see spurious changes whenever
      // the cache iteration order happens to swap two refs.
      ;(this.app as any).emit('serverevent', {
        type: 'POSITION_SOURCES',
        data: sorted
      })
    }
  }

  /**
   * Remove all cached deltas for a given sourceRef and re-emit
   * MULTISOURCEPATHS so the UI reflects the change. For every path whose
   * preferred source pointed at the removed ref, pick a deterministic
   * replacement from the remaining leaf entries so filterDeltasToPreferred
   * doesn't fall back to whatever Object.keys iterates first.
   */
  /**
   * Inject the engine's "is this (path, sourceRef) routed?" predicate
   * so onValue can avoid recording a preferred winner for paths the
   * engine isn't filtering. Called from activateSourcePriorities each
   * time the engine is rebuilt; pass null to drop the gate.
   */
  setRoutesPathPredicate(
    fn: ((path: string, sourceRef: string) => boolean) | null
  ): void {
    this.routesPath = fn
    // A previously-routed path may have just become pass-through. Drop
    // every entry the new predicate no longer routes so the bootstrap
    // snapshot and the LIVEPREFERRED stream stay in sync with what
    // the engine will actually enforce going forward.
    if (!fn) return
    let preferredChanged = false
    for (const [key, ref] of this.preferredSources) {
      const nullIdx = key.indexOf('\0')
      const path = nullIdx === -1 ? '' : key.slice(nullIdx + 1)
      if (fn(path, ref)) continue
      this.preferredSources.delete(key)
      this.livePreferredDirtyPaths.add(key)
      preferredChanged = true
    }
    if (preferredChanged) {
      this.scheduleLivePreferredEmit()
    }
  }

  removeSource(sourceRef: SourceRef) {
    const removeFromNode = (node: any): void => {
      for (const key of Object.keys(node)) {
        if (key === 'meta') continue
        const child = node[key]
        if (!child || typeof child !== 'object') continue
        if (child.path !== undefined && child.value !== undefined) {
          if (key === sourceRef) delete node[key]
        } else {
          removeFromNode(child)
        }
      }
    }
    removeFromNode(this.cache)
    // The FullSignalK tree (app.signalk.root) is a parallel
    // representation written to by addDelta. The Data Browser, REST
    // /signalk/v1/api, and the WS subscription replay all read from
    // it. Without pruning here, evicted sources keep showing fresh
    // timestamps in the UI even though deltacache is empty —
    // because cached values keep being served from this tree.
    pruneSourceFromFullSignalK((this.app.signalk as any)?.root, sourceRef)
    // Tell WS clients (notably the admin-ui Data Browser) to drop
    // every leaf they have for this source. Without this signal the
    // client's signalkData mirror keeps showing stale values until
    // the next reconnect, because the Signal K WS protocol only
    // streams new values and has no native delete primitive.
    ;(this.app as any).emit('serverevent', {
      type: 'SOURCEEVICTED',
      data: { sourceRef }
    })
    // preferredSources stores canonical (canName) refs since onValue
    // canonicalised on write, so compare in the same form whether the
    // caller passed a raw or canonical ref.
    const canonicalTarget = this.canonicaliseSourceRef(sourceRef) as SourceRef
    let preferredChanged = false
    for (const [key, ref] of this.preferredSources) {
      if (ref !== canonicalTarget) continue
      const nullIdx = key.indexOf('\0')
      const context = nullIdx === -1 ? key : key.slice(0, nullIdx)
      const path = nullIdx === -1 ? '' : key.slice(nullIdx + 1)
      const replacement = this.pickReplacementSource(context, path)
      if (replacement) {
        this.preferredSources.set(
          key,
          this.canonicaliseSourceRef(replacement) as SourceRef
        )
      } else {
        this.preferredSources.delete(key)
      }
      // Without queuing the dirty key, the admin UI keeps showing the
      // removed source as the winner until an unrelated delta happens
      // to refresh that path.
      this.livePreferredDirtyPaths.add(key)
      preferredChanged = true
    }
    if (preferredChanged) {
      this.scheduleLivePreferredEmit()
    }
    this.emitMultiSourcePaths()
  }

  private pickReplacementSource(
    context: string,
    path: string
  ): SourceRef | undefined {
    const parts = context.split('.')
    if (path.length !== 0) parts.push(...path.split('.'))
    let node: any = this.cache
    for (const p of parts) {
      if (!node || typeof node !== 'object') return undefined
      node = node[p]
    }
    if (!node || typeof node !== 'object') return undefined
    for (const ref of Object.keys(node)) {
      if (ref === 'meta') continue
      const leaf = node[ref]
      if (leaf && typeof leaf === 'object' && leaf.value !== undefined) {
        return ref as SourceRef
      }
    }
    return undefined
  }

  /**
   * Remove a source delta entry by key, purge all cached data for the
   * corresponding sourceRefs (numeric address and CAN Name forms), and
   * persist the updated sources cache to disk.
   */
  removeSourceDelta(key: string) {
    const delta = this.sourceDeltas[key] as any
    const refsToRemove: string[] = [key]
    const dotIdx = key.indexOf('.')
    const conn = dotIdx !== -1 ? key.slice(0, dotIdx) : ''
    const addr = dotIdx !== -1 ? key.slice(dotIdx + 1) : ''
    if (delta?.updates?.[0]?.source) {
      const src = delta.updates[0].source
      if (src.canName) refsToRemove.push(`${conn}.${src.canName}`)
      if (src.src !== undefined) refsToRemove.push(`${conn}.${src.src}`)
    }
    delete this.sourceDeltas[key]
    for (const ref of new Set(refsToRemove)) {
      this.removeSource(ref as SourceRef)
    }

    // Also remove from the FullSignalK sources tree so the REST API
    // (which may serve app.signalk.retrieve() directly) reflects the change
    const sources = this.app.signalk.retrieve().sources
    if (sources && conn && sources[conn]) {
      delete sources[conn][addr]
      const remaining = Object.keys(sources[conn]).filter(
        (k) => k !== 'type' && k !== 'label'
      )
      if (remaining.length === 0) {
        delete sources[conn]
      }
    }

    this.scheduleSaveSourcesCache()
  }

  ingestDelta(delta: any) {
    if (!delta.updates) return
    // Stamp source freshness here, before the priority engine has a
    // chance to drop non-winner deltas. fullsignalk.addUpdate also
    // stamps sourceMeta, but only for the surviving (preferred)
    // delta — so any source the engine filters out would otherwise
    // age out and badge Offline despite the cache holding fresh data
    // for it (admin Priority Groups view, see SOURCESTATUS).
    const sourceMeta = (this.app.signalk as any)?.sourceMeta as
      Record<string, { lastSeen: number }> | undefined
    const now = Date.now()
    for (const update of delta.updates) {
      if (!('values' in update) || !update.values) continue
      const sourceRef: SourceRef = update.$source
      if (FORBIDDEN_PATH_KEYS.has(sourceRef)) continue
      if (sourceMeta && typeof sourceRef === 'string' && sourceRef.length > 0) {
        let meta = Object.hasOwn(sourceMeta, sourceRef)
          ? sourceMeta[sourceRef]
          : undefined
        if (!meta) {
          meta = sourceMeta[sourceRef] = { lastSeen: 0 }
        }
        meta.lastSeen = now
      }
      for (const pathValue of update.values) {
        if (pathValue.path.length === 0) continue
        const msg = {
          context: delta.context,
          source: update.source,
          $source: sourceRef,
          timestamp: update.timestamp,
          path: pathValue.path,
          value: pathValue.value,
          state: pathValue.state,
          isMeta: false
        } as NormalizedDelta
        const leaf = getLeafObject(
          this.cache,
          this.getContextAndPathParts(msg),
          true
        )
        // Skip deltas whose context/path contains a prototype key rather
        // than letting the walk mutate Object.prototype.
        if (!leaf) {
          continue
        }
        const isNewSource = !leaf[sourceRef]
        leaf[sourceRef] = msg
        // Every source's fresh value re-arms its timeout here, before the
        // priority engine drops the non-winners: onValue sees only the
        // winners, so a filtered-out source that recovers would otherwise
        // never time out again. The enforcer's own synthetic timeout loops
        // back through here too; letting it into onIncoming would record
        // the timeout duration as an inter-arrival sample (skewing 'auto'
        // derivation upward) and clear its own recovery marker.
        if (!pathValue.state?.timedOut) {
          this.app.stalenessEnforcer?.onIncoming(
            delta.context,
            pathValue.path,
            sourceRef
          )
        }
        // Populate preferredSources so getCachedDeltas('preferred')
        // works correctly after restart/replay. Store the canonical
        // (canName) form to match onValue's writes; otherwise winners
        // would drift to numeric addresses across replays and stop
        // matching saved group membership.
        const prefKey = delta.context + '\0' + pathValue.path
        if (!this.preferredSources.has(prefKey)) {
          this.preferredSources.set(
            prefKey,
            this.canonicaliseSourceRef(sourceRef) as SourceRef
          )
        }

        if (isNewSource) {
          if (pathValue.path === 'navigation.position') {
            this.scheduleMultiSourceEmit()
          } else {
            // Count sources without allocating a new array on every delta:
            // break out as soon as we have the two we need to decide the
            // path is multi-source.
            let sourceCount = 0
            for (const k of Object.keys(leaf)) {
              const v = leaf[k]
              if (
                v &&
                typeof v === 'object' &&
                v.path !== undefined &&
                v.value !== undefined
              ) {
                sourceCount++
                if (sourceCount >= 2) {
                  this.scheduleMultiSourceEmit()
                  break
                }
              }
            }
          }
        }
      }
    }
    if (delta.context) {
      this.lastModifieds[delta.context] = Date.now()
    }
  }

  /**
   * Put values saved by an earlier run back into the cache without
   * passing them through the delta chain, so plugins, the priority engine
   * and source freshness do not treat them as live data. A value that
   * arrived live before the restore is kept. Returns whether any value
   * was usable.
   */
  restoreDelta(delta: Delta, lastModified: number): boolean {
    if (typeof delta?.context !== 'string' || !Array.isArray(delta.updates)) {
      return false
    }
    let restored = false
    for (const update of delta.updates) {
      if (!('values' in update) || !Array.isArray(update.values)) continue
      for (const pathValue of update.values) {
        if (typeof pathValue?.path !== 'string') continue
        const usable = this.restoreValue({
          context: delta.context,
          source: update.source,
          $source: update.$source,
          timestamp: update.timestamp,
          path: pathValue.path,
          value: pathValue.value,
          state: pathValue.state,
          isMeta: false
        } as NormalizedDelta)
        restored ||= usable
      }
    }
    if (restored) {
      this.lastModifieds[delta.context] = Math.max(
        this.lastModifieds[delta.context] ?? 0,
        lastModified
      )
    }
    return restored
  }

  private restoreValue(msg: NormalizedDelta): boolean {
    if (typeof msg.$source !== 'string' || msg.value === undefined) {
      return false
    }
    const leaf = getLeafObject(
      this.cache,
      this.getContextAndPathParts(msg),
      true
    )
    if (!leaf) {
      return false
    }
    if (msg.path.length !== 0) {
      if (leaf[msg.$source] === undefined) {
        leaf[msg.$source] = msg
        this.restoredValues.push(msg)
        this.restoredMessages.add(msg)
        // Subscriptions replay cached values only for paths the stream
        // bundle knows, and a restored path has had no live delta yet.
        this.streambundle.getBus(msg.path as Path)
      }
      return true
    }
    if (typeof msg.value !== 'object' || msg.value === null) {
      return false
    }
    let restored = false
    for (const key of Object.keys(msg.value)) {
      if (FORBIDDEN_PATH_KEYS.has(key)) continue
      leaf[key] ??= {}
      leaf[key][msg.$source] ??= msg
      restored = true
    }
    if (restored) {
      this.restoredMessages.add(msg)
    }
    return restored
  }

  /**
   * Remove the restored values that live data has not replaced yet, from
   * both the cache and the FullSignalK tree. Each store is checked on its
   * own, as a live value can replace a restored one in one store only,
   * for example under another alias of the same source.
   */
  dropRestoredValues() {
    for (const msg of this.restoredValues) {
      const parts = this.getContextAndPathParts(msg)
      const leaf = this.restoredCacheLeaf(msg, parts)
      if (leaf) {
        delete leaf[msg.$source]
      }
      const treeLeaf = this.restoredFullTreeLeaf(msg, parts)
      if (treeLeaf) {
        pruneSourceFromLeaf(treeLeaf, fullTreeSourceId(msg))
      }
    }
    this.restoredValues = []
  }

  forgetRestoredValues() {
    this.restoredValues = []
  }

  /**
   * How many restored values the cache or the FullSignalK tree still
   * holds, not yet replaced by live data or pruned with their context.
   */
  countRestoredValues(): number {
    this.restoredValues = this.restoredValues.filter((msg) => {
      const parts = this.getContextAndPathParts(msg)
      return (
        this.restoredCacheLeaf(msg, parts) !== undefined ||
        this.restoredFullTreeLeaf(msg, parts) !== undefined
      )
    })
    return this.restoredValues.length
  }

  private restoredCacheLeaf(
    msg: NormalizedDelta,
    parts: string[]
  ): StringKeyed | undefined {
    const leaf = getLeafObject(this.cache, parts, false)
    return leaf?.[msg.$source] === msg ? leaf : undefined
  }

  private restoredFullTreeLeaf(
    msg: NormalizedDelta,
    parts: string[]
  ): StringKeyed | undefined {
    const treeLeaf = getLeafObject(this.fullTreeRoot(), parts, false)
    const treeSourceId = fullTreeSourceId(msg)
    const treeEntry = fullTreeEntry(treeLeaf, treeSourceId)
    if (treeEntry?.timestamp !== msg.timestamp) {
      return undefined
    }
    return this.isLiveTreeEntry(parts, treeSourceId, treeEntry)
      ? undefined
      : treeLeaf
  }

  // The tree keeps no record of which write it holds, but every live v1
  // value it holds is also in the cache. A tree entry that matches a live
  // cached value from the same tree source, timestamp and value alike, is
  // that live value, even when it reused the restored timestamp. A live
  // value that reached only the cache, as a v2 delta does, differs from
  // the tree entry and leaves it treated as restored.
  private isLiveTreeEntry(
    parts: string[],
    treeSourceId: string,
    treeEntry: StringKeyed
  ): boolean {
    const leaf = getLeafObject(this.cache, parts, false)
    for (const cached of Object.values<NormalizedDelta>(leaf ?? {})) {
      if (
        cached?.timestamp === treeEntry.timestamp &&
        !this.restoredMessages.has(cached) &&
        fullTreeSourceId(cached) === treeSourceId &&
        _.isEqual(cached.value, treeEntry.value)
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Whether the FullSignalK tree holds this cached value. v2 deltas are
   * cached but kept out of the tree, so a restore must not put them there.
   */
  isInFullTree(delta: Delta): boolean {
    const update = delta.updates?.[0]
    if (!update || !('values' in update)) {
      return false
    }
    const path = update.values?.[0]?.path
    if (typeof path !== 'string' || typeof delta.context !== 'string') {
      return false
    }
    if (path.length === 0) {
      return true
    }
    const treeLeaf = getLeafObject(
      this.fullTreeRoot(),
      delta.context.split('.').concat(path.split('.')),
      false
    )
    return (
      fullTreeEntry(treeLeaf, fullTreeSourceId(update))?.timestamp ===
      update.timestamp
    )
  }

  private fullTreeRoot(): StringKeyed {
    return (this.app.signalk as { root?: StringKeyed } | undefined)?.root ?? {}
  }

  setSourceDelta(key: string, delta: any) {
    // Deduplicate by canName: if a different key already exists for the
    // same canName (e.g. a device moved from address 254 to its final
    // address), remove the old entry to prevent duplicates.
    const canName = delta?.updates?.[0]?.source?.canName
    if (canName) {
      const dotIdx = key.indexOf('.')
      const conn = dotIdx !== -1 ? key.slice(0, dotIdx) : ''
      // Collect first, mutate after — removeSourceDelta deletes from
      // this.sourceDeltas, which would invalidate the entries iterator.
      const keysToRemove: string[] = []
      for (const [existingKey, existingDelta] of Object.entries(
        this.sourceDeltas
      )) {
        if (existingKey === key) continue
        if (!existingKey.startsWith(conn + '.')) continue
        const existingCanName = (existingDelta as any)?.updates?.[0]?.source
          ?.canName
        if (existingCanName === canName) {
          keysToRemove.push(existingKey)
        }
      }
      for (const existingKey of keysToRemove) {
        this.removeSourceDelta(existingKey)
      }
    }
    this.sourceDeltas[key] = delta
    this.app.signalk.addDelta(delta)
    this.scheduleSaveSourcesCache()
  }

  private getSourcesCachePath(): string | null {
    if (this.sourcesCachePath === null) {
      const configPath = (this.app.config as any).configPath as
        string | undefined
      if (configPath) {
        this.sourcesCachePath = join(configPath, SOURCES_CACHE_FILE)
      }
    }
    return this.sourcesCachePath
  }

  private loadSourcesCache() {
    const cachePath = this.getSourcesCachePath()
    if (!cachePath) {
      return
    }
    try {
      const data = readFileSync(cachePath, 'utf-8')
      const cached = JSON.parse(data)
      if (cached && typeof cached === 'object') {
        // Prune cached entries whose provider has been removed from (or
        // disabled in) settings.pipedProviders. Without this, deleting,
        // renaming, or disabling a connection leaves its devices stuck
        // in the Data Browser and skServer/deviceIdentities forever —
        // they get hydrated from sources-cache.json on every restart,
        // never get a fresh `lastSeen` because the producer is gone,
        // and survive because Reset Stale only runs on user click.
        const knownProviderIds = collectProviderIds(
          (this.app as any)?.config?.settings?.pipedProviders
        )
        const droppedCount = pruneSourcesByProvider(cached, knownProviderIds)
        if (droppedCount > 0) {
          debug(
            'Pruned %d cache entries from removed or disabled providers',
            droppedCount
          )
        }

        // Deduplicate by canName: when the same device appears under
        // multiple addresses (e.g. from address 254 claim cycling),
        // keep only the entry with the lower non-254 address.
        const byCanName = new Map<string, string>()
        for (const [key, delta] of Object.entries(cached)) {
          const cn = (delta as any)?.updates?.[0]?.source?.canName
          if (!cn) continue
          const dotIdx = key.indexOf('.')
          const conn = dotIdx !== -1 ? key.slice(0, dotIdx) : ''
          const fullCn = conn + '.' + cn
          const existing = byCanName.get(fullCn)
          if (existing) {
            const existingAddr = Number(
              existing.slice(existing.indexOf('.') + 1)
            )
            const thisAddr = Number(key.slice(dotIdx + 1))
            // If addresses are not numeric (e.g. canName-based key), keep
            // the existing entry to avoid NaN-driven nondeterministic choice
            if (Number.isNaN(existingAddr) || Number.isNaN(thisAddr)) {
              delete cached[key]
              continue
            }
            // Prefer non-254; if both non-254, prefer lower address
            const keepExisting =
              thisAddr === 254 ||
              (existingAddr !== 254 && existingAddr < thisAddr)
            const toRemove = keepExisting ? key : existing
            delete cached[toRemove]
            if (!keepExisting) byCanName.set(fullCn, key)
          } else {
            byCanName.set(fullCn, key)
          }
        }
        this.sourceDeltas = cached
        const addDelta = this.app.signalk.addDelta.bind(this.app.signalk)
        _.values(this.sourceDeltas).forEach(addDelta)
        debug(
          'Loaded %d cached sources from %s',
          Object.keys(cached).length,
          cachePath
        )
      }
    } catch (e: any) {
      if (e.code !== 'ENOENT') {
        debug('Failed to load sources cache: %s', e.message)
      }
    }
  }

  private scheduleSaveSourcesCache() {
    if (this.saveTimer) {
      return
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null
      this.saveSourcesCache()
    }, 5000)
  }

  private saveSourcesCache() {
    const cachePath = this.getSourcesCachePath()
    if (!cachePath) {
      return
    }
    const data = JSON.stringify(this.sourceDeltas, null, 2)
    atomicWriteFile(cachePath, data).then(
      () =>
        debug(
          'Saved %d sources to %s',
          Object.keys(this.sourceDeltas).length,
          cachePath
        ),
      (err) => debug('Failed to save sources cache: %s', err.message)
    )
  }

  deleteContext(contextKey: string) {
    this.deleteContextEntries(contextKey)
    this.prunePreferredSources((context) => context === contextKey)
  }

  /**
   * Everything deleteContext drops except the preferredSources sweep,
   * which walks the whole map and so is batched by pruneContexts.
   */
  private deleteContextEntries(contextKey: string) {
    debug('Deleting context ' + contextKey)
    const contextParts = contextKey.split('.')
    if (contextParts.length === 2) {
      delete this.cache[contextParts[0]][contextParts[1]]
    }
    // Otherwise only cleared by the wholesale 5-minute reset, which
    // would let a dead context's split-path cache outlive it.
    delete this.cachedContextPaths[contextKey]
    this.app.stalenessEnforcer?.onContextRemoved(contextKey)
  }

  /**
   * Drop every preferredSources entry whose context the predicate
   * matches.
   *
   * preferredSources is keyed `${context}\0${path}` and otherwise never
   * shrinks: every (context, path) pair the priority engine routes —
   * e.g. every AIS target that has come into range — would live for the
   * process lifetime instead of aging out with its context.
   */
  private prunePreferredSources(matches: (context: string) => boolean) {
    let preferredChanged = false
    for (const key of this.preferredSources.keys()) {
      const nullIdx = key.indexOf('\0')
      if (!matches(nullIdx === -1 ? key : key.slice(0, nullIdx))) continue
      this.preferredSources.delete(key)
      // The client's mergeLivePreferredSources only forgets a key when
      // it receives the empty-string tombstone scheduleLivePreferredEmit
      // sends for a dirty path with no entry left. Without this a
      // long-lived admin UI session keeps accumulating winners for
      // contexts the server has already dropped.
      this.livePreferredDirtyPaths.add(key)
      preferredChanged = true
    }
    if (preferredChanged) {
      this.scheduleLivePreferredEmit()
    }
  }

  pruneContexts(seconds: number) {
    debug('pruning contexts...')
    const threshold = Date.now() - seconds * 1000
    const pruned = new Set<string>()
    for (const contextKey in this.lastModifieds) {
      if (this.lastModifieds[contextKey] < threshold) {
        this.deleteContextEntries(contextKey)
        delete this.lastModifieds[contextKey]
        pruned.add(contextKey)
      }
    }
    if (pruned.size === 0) return
    // One pass for the whole sweep. Calling deleteContext per context
    // would rescan all of preferredSources for each one, and a sweep
    // that evicts hundreds of stale AIS targets at once is exactly the
    // case this pruning exists for.
    this.prunePreferredSources((context) => pruned.has(context))
  }

  buildFull(user: string, path: string[]) {
    const leaf = getLeafObject(
      this.cache,
      pathToProcessForFull(path),
      false,
      true
    )

    let deltas
    if (leaf) {
      deltas = findDeltas(leaf).map(toDelta)
    }

    return this.buildFullFromDeltas(
      user,
      deltas,
      path.length === 0 || path[0] === 'sources'
    )
  }

  /**
   * Return paths on the self vessel that have more than one source.
   * Result: { path: sourceRef[] } for each multi-source path.
   *
   * Persisted source priorities are also unioned in. Without this, a path
   * whose user-ranked sources are temporarily silent (e.g. an MFD that has
   * been powered off) drops to one or zero live publishers and disappears
   * from the multi-source view — the admin-ui then shows the path's
   * persisted entries under "Ungrouped" and surprises the user. Keeping
   * the persisted view in lets the priorities page render the user's
   * intent stably across power cycles.
   */
  /**
   * Return every (path, publishers[]) pair the cache has seen for the
   * self vessel, regardless of publisher count. Used to seed the
   * priority engine's `seenPublishersByPath` so routesPath flips on
   * for already-contended paths immediately at boot, instead of
   * flickering "no priority configured" warnings until live deltas
   * land. Refs are returned in canonical (canName) form to match the
   * engine's identity rule.
   */
  getSelfPathPublishers(): Record<string, string[]> {
    const selfParts = this.app.selfContext.split('.')
    let selfBranch: any = this.cache
    for (const part of selfParts) {
      if (!selfBranch || !selfBranch[part]) return {}
      selfBranch = selfBranch[part]
    }
    const canonical = this.reconcileCanonical()
    const out: Record<string, string[]> = {}
    const walk = (node: any, pathParts: string[]) => {
      for (const key of Object.keys(node)) {
        if (key === 'meta') continue
        const child = node[key]
        if (!child || typeof child !== 'object') continue
        if (child.path !== undefined && child.value !== undefined) {
          if (pathParts[0] === 'notifications') return
          const sources = Object.keys(node).filter((k) => {
            const v = node[k]
            return (
              v &&
              typeof v === 'object' &&
              v.path !== undefined &&
              v.value !== undefined
            )
          })
          if (sources.length > 0) {
            out[pathParts.join('.')] = [...new Set(sources.map(canonical))]
          }
          return
        }
        walk(child, [...pathParts, key])
      }
    }
    walk(selfBranch, [])
    return out
  }

  getMultiSourcePaths(): Record<string, string[]> {
    const selfParts = this.app.selfContext.split('.')
    let selfBranch: any = this.cache
    for (const part of selfParts) {
      if (!selfBranch || !selfBranch[part]) {
        selfBranch = null
        break
      }
      selfBranch = selfBranch[part]
    }

    const canonical = this.reconcileCanonical()

    // Per-path canonical publishers observed in the cache, regardless
    // of publisher count. Multi-source paths drop in via the standard
    // ≥2-source filter below; fan-out paths reuse this map when only
    // one source is currently emitting so the path keeps its group
    // affiliation in the priorities view.
    // Null-prototype: keyed by delta paths, which may name an inherited member.
    const cachePublishers: Record<string, Set<string>> = Object.create(null)
    const result: Record<string, Set<string>> = Object.create(null)
    if (selfBranch) {
      const walk = (node: any, pathParts: string[]) => {
        for (const key of Object.keys(node)) {
          if (key === 'meta') continue
          const child = node[key]
          if (!child || typeof child !== 'object') continue
          if (child.path !== undefined && child.value !== undefined) {
            // Notifications are events, not measurements — the priority
            // engine never dedupes them (see deltaPriority.ts), so they
            // must not surface as multi-source paths in the priorities UI.
            if (pathParts[0] === 'notifications') return
            const sources = Object.keys(node).filter((k) => {
              const v = node[k]
              return (
                v &&
                typeof v === 'object' &&
                v.path !== undefined &&
                v.value !== undefined
              )
            })
            if (sources.length > 0) {
              const canonicalSet = new Set(sources.map(canonical))
              const path = pathParts.join('.')
              cachePublishers[path] = canonicalSet
              if (canonicalSet.size > 1) {
                const set = result[path] ?? (result[path] = new Set<string>())
                for (const s of canonicalSet) set.add(s)
              }
            }
            return
          }
          walk(child, [...pathParts, key])
        }
      }
      walk(selfBranch, [])
    }

    const persisted = (this.app.config as any).settings?.priorityOverrides as
      Record<string, Array<{ sourceRef?: string }>> | undefined
    if (persisted) {
      for (const [path, entries] of Object.entries(persisted)) {
        if (!Array.isArray(entries)) continue
        if (path === 'notifications' || path.startsWith('notifications.')) {
          continue
        }
        // Fan-out path (sentinel `*` entry): keep the path anchored to
        // its group in the admin UI. Without this, when only one
        // source is currently emitting, the path drops below the
        // multi-source threshold and the group reconciliation pulls
        // it out into "Ungrouped path overrides". Inject every source
        // from whichever priority group already contains the live
        // publisher(s) — that produces the connected-component edges
        // computeGroups needs to keep the path in the group.
        if (
          isFanOutPriorities(
            entries as unknown as Parameters<typeof isFanOutPriorities>[0]
          )
        ) {
          const cached = cachePublishers[path]
          if (!cached || cached.size === 0) continue
          const set = result[path] ?? (result[path] = new Set<string>())
          for (const s of cached) set.add(s)
          const savedGroups = (this.app.config as any).settings
            ?.priorityGroups as Array<{ sources?: string[] }> | undefined
          if (Array.isArray(savedGroups)) {
            for (const group of savedGroups) {
              if (!Array.isArray(group?.sources)) continue
              const groupSet = new Set(group.sources)
              const overlap = [...cached].some((s) => groupSet.has(s))
              if (overlap) {
                for (const s of group.sources) set.add(canonical(s))
              }
            }
          }
          continue
        }
        if (entries.length < 2) continue
        const set = result[path] ?? (result[path] = new Set<string>())
        for (const entry of entries) {
          if (entry && typeof entry.sourceRef === 'string') {
            set.add(canonical(entry.sourceRef))
          }
        }
      }
    }

    const out: Record<string, string[]> = {}
    for (const [path, set] of Object.entries(result)) {
      out[path] = [...set].sort()
    }
    return out
  }

  /**
   * Supplementary `<conn>.<src>` → `<conn>.<canName>` translation built
   * from the per-source delta store. `buildSrcToCanonicalMap` goes blind
   * when `app.signalk.sources` has no `n2k.canName` for a numeric src —
   * the cold-boot / UDP-gateway late-join window the comment at the top
   * of this file describes — but a metadata delta carrying the resolved
   * canName may already sit in `sourceDeltas` keyed by the same numeric
   * src. Recovering it here lets a device that left a stale numeric leaf
   * AND a canName leaf in the cache collapse onto one ref, so the two
   * forms of one physical device don't land in two reconciled groups and
   * trip the "a source may belong to at most one active group" save
   * validator.
   *
   * Each `sourceDeltas` entry carries exactly one canName, so the map is
   * single-valued per key and never merges two physically-different
   * devices. Keys are usually numeric-form (the `setSourceDelta` key,
   * n2k-signalk.ts) but `loadSourcesCache` can hydrate canName-form keys
   * from disk; those map onto themselves (a harmless identity), which
   * leaves the ref unchanged.
   */
  private buildSourceDeltaCanonicalMap(): Map<string, string> {
    const out = new Map<string, string>()
    for (const [key, delta] of Object.entries(this.sourceDeltas)) {
      const source = (delta as any)?.updates?.[0]?.source
      const canName = source?.canName
      if (typeof canName !== 'string' || canName.length === 0) continue
      const label = source?.label
      if (typeof label !== 'string' || label.length === 0) continue
      out.set(key, `${label}.${canName}`)
    }
    return out
  }

  /**
   * Source-ref canonicaliser shared by the three cache-walk callers
   * (getReconciledGroups, getSelfPathPublishers, getMultiSourcePaths).
   * Prefers the live sources tree, then falls back to the canName
   * recovered from the source-delta store for numeric refs the tree
   * hasn't resolved yet. Routing all three through one closure keeps the
   * reconciled groups, the engine's seenPublishersByPath seed and the
   * multi-source UI from disagreeing about a device's ref during the
   * late-join window.
   */
  private reconcileCanonical(): (ref: string) => string {
    const srcToCanonical = buildSrcToCanonicalMap(
      (this.app.signalk as any)?.sources
    )
    const srcDeltaCanonical = this.buildSourceDeltaCanonicalMap()
    return (ref: string): string =>
      srcToCanonical.get(ref) ?? srcDeltaCanonical.get(ref) ?? ref
  }

  /**
   * Compute reconciled priority groups for the admin UI: saved groups
   * are authoritative (composition is fixed by priorityGroups, not by
   * who is currently live), unsaved sources fall through to connected-
   * components discovery on multiSourcePaths.
   *
   * For each saved group:
   * - sources = saved order + newcomers (sources currently publishing a
   *   group path but not in the saved list)
   * - paths = paths historically published by ≥2 of the saved sources,
   *   excluding paths owned by another active group (the group with
   *   more current live publishers wins a shared path)
   *
   * For unsaved residue: standard connected-components grouping with
   * the ≥2-live-publisher edge rule.
   */
  getReconciledGroups(): Array<{
    id: string
    matchedSavedId: string | null
    inactive?: boolean
    sources: string[]
    paths: string[]
    newcomerSources: string[]
  }> {
    const selfParts = this.app.selfContext.split('.')
    let selfBranch: any = this.cache
    for (const part of selfParts) {
      if (!selfBranch || !selfBranch[part]) return []
      selfBranch = selfBranch[part]
    }

    const canonical = this.reconcileCanonical()

    // Walk once to populate two views: per-source path history, and
    // per-path live publisher set. The latter is the same set of edges
    // computeGroups would build from multiSourcePaths.
    // Null-prototype: keyed by delta paths, which may name an inherited member.
    const bySource: Record<string, Set<string>> = Object.create(null)
    const livePublishers: Record<string, Set<string>> = Object.create(null)
    const walk = (node: any, pathParts: string[]) => {
      for (const key of Object.keys(node)) {
        if (key === 'meta') continue
        const child = node[key]
        if (!child || typeof child !== 'object') continue
        if (child.path !== undefined && child.value !== undefined) {
          if (pathParts[0] === 'notifications') return
          const path = pathParts.join('.')
          const pathLive =
            livePublishers[path] ?? (livePublishers[path] = new Set<string>())
          for (const sourceKey of Object.keys(node)) {
            const v = node[sourceKey]
            if (
              !v ||
              typeof v !== 'object' ||
              v.path === undefined ||
              v.value === undefined
            ) {
              continue
            }
            const ref = canonical(sourceKey)
            const srcSet = bySource[ref] ?? (bySource[ref] = new Set<string>())
            srcSet.add(path)
            pathLive.add(ref)
          }
          return
        }
        walk(child, [...pathParts, key])
      }
    }
    walk(selfBranch, [])

    // pathsBySource history: every path each source has cached.
    // Inverted so per-path "all-time publishers" is O(1).
    const pathPublishersAllTime: Record<string, Set<string>> = Object.create(
      null
    )
    for (const [src, paths] of Object.entries(bySource)) {
      for (const p of paths) {
        const set =
          pathPublishersAllTime[p] ??
          (pathPublishersAllTime[p] = new Set<string>())
        set.add(src)
      }
    }

    const savedGroups = (this.app.config as any).settings?.priorityGroups as
      Array<{ id: string; sources: string[]; inactive?: boolean }> | undefined

    // Membership: which saved group claims each source? Inactive groups
    // still claim their sources for display purposes.
    const sourceToSavedGroup = new Map<
      string,
      { id: string; sources: string[]; inactive?: boolean }
    >()
    if (Array.isArray(savedGroups)) {
      for (const sg of savedGroups) {
        if (sg.inactive) continue
        for (const src of sg.sources) {
          if (!sourceToSavedGroup.has(src)) sourceToSavedGroup.set(src, sg)
        }
      }
      for (const sg of savedGroups) {
        if (!sg.inactive) continue
        for (const src of sg.sources) {
          if (!sourceToSavedGroup.has(src)) sourceToSavedGroup.set(src, sg)
        }
      }
    }

    // Each multi-publisher path belongs to whichever active saved group
    // has the most current live publishers — keeps cross-group fan-out
    // attached to the dominant group.
    const pathOwner = new Map<string, string>()
    for (const [path, refs] of Object.entries(livePublishers)) {
      if (refs.size === 0) continue
      const counts = new Map<string, number>()
      for (const ref of refs) {
        const sg = sourceToSavedGroup.get(ref)
        if (!sg || sg.inactive) continue
        counts.set(sg.id, (counts.get(sg.id) ?? 0) + 1)
      }
      let bestId: string | null = null
      let bestCount = 0
      for (const [gid, n] of counts) {
        if (n > bestCount) {
          bestCount = n
          bestId = gid
        }
      }
      if (bestId) pathOwner.set(path, bestId)
    }

    const out: Array<{
      id: string
      matchedSavedId: string | null
      inactive?: boolean
      sources: string[]
      paths: string[]
      newcomerSources: string[]
    }> = []

    // Sources that are attached to a saved group — either as an
    // original member (sg.sources) or as a newcomer added on this
    // pass below. Used by the residue branch to avoid emitting an
    // "Unranked Unsaved" card for a source that's already shown as
    // a newcomer of some saved group; otherwise the same source ends
    // up in two groups in the reconciled view, the validator on
    // PUT /skServer/priorities (a source may belong to ≤1 active
    // group) rejects the save, and the user sees "Saving priorities
    // settings failed!" on a perfectly-good config.
    const claimedByAnySavedGroup = new Set<string>(sourceToSavedGroup.keys())

    if (Array.isArray(savedGroups)) {
      for (const sg of savedGroups) {
        const savedSet = new Set(sg.sources)
        const groupPaths = new Set<string>()
        for (const src of sg.sources) {
          const paths = bySource[src]
          if (!paths) continue
          for (const p of paths) {
            const owner = pathOwner.get(p)
            // Path owned by another active group → skip.
            if (owner && owner !== sg.id && !sg.inactive) continue
            // The engine (resolvePrecedences in deltaPriority.ts) claims a
            // path for a group as soon as ONE of its sources publishes it,
            // and routes it once two publishers have been seen on the path
            // (routesPath). Mirror that rule here. Requiring two group
            // members used to hide paths the engine really does rank
            // through this group: a single group member publishing
            // alongside an outside source left the user with a Preferred
            // badge and no explanation on this page.
            //
            // The two-publisher gate is what keeps a plugin source from
            // dragging every path it alone emits onto the group card.
            //
            // Count device identities, not transport-qualified refs: the
            // same device reachable as can1.c078... and remote.c078... is
            // one publisher, and the engine's routesPath gate (identities
            // in pathSeenPublishers) keeps such a path unrouted unless an
            // override exists. Listing it here would show a card for a path
            // the engine does not rank through this group.
            const allTime = pathPublishersAllTime[p]
            if (!allTime) continue
            const identities = new Set<string>()
            for (const ref of allTime) {
              identities.add(sourceRefIdentity(ref))
              if (identities.size >= 2) break
            }
            if (identities.size < 2) continue
            groupPaths.add(p)
          }
        }

        const newcomers = new Set<string>()
        for (const path of groupPaths) {
          const live = livePublishers[path]
          if (!live) continue
          for (const ref of live) {
            if (savedSet.has(ref)) continue
            const claimedBy = sourceToSavedGroup.get(ref)
            if (claimedBy && claimedBy.id !== sg.id) continue
            newcomers.add(ref)
            claimedByAnySavedGroup.add(ref)
            // Claim the newcomer for this group so a later active group that
            // also has it as a live publisher skips it at the guard above;
            // otherwise the source lands in two active groups and the PUT
            // /skServer/priorities validator rejects the save. Only active
            // groups claim: the validator ignores inactive groups, so an
            // inactive claim gives no benefit and would wrongly suppress the
            // newcomer on a later active group's card.
            if (!sg.inactive) sourceToSavedGroup.set(ref, sg)
          }
        }
        const newcomerList = [...newcomers].sort()

        out.push({
          id: sg.id,
          matchedSavedId: sg.id,
          inactive: sg.inactive ?? false,
          sources: [...sg.sources, ...newcomerList],
          paths: [...groupPaths].sort(),
          newcomerSources: newcomerList
        })
      }
    }

    // Discovery for unsaved residue: connected-components on paths
    // whose live publishers are all unattached to a saved group
    // (neither original members nor newcomers added above).
    const residue: Record<string, string[]> = {}
    for (const [path, refs] of Object.entries(livePublishers)) {
      if (refs.size < 2) continue
      const arr = [...refs]
      if (arr.every((r) => !claimedByAnySavedGroup.has(r))) {
        residue[path] = arr
      }
    }
    if (Object.keys(residue).length > 0) {
      const parent = new Map<string, string>()
      const find = (x: string): string => {
        let root = x
        while (parent.get(root)! !== root) root = parent.get(root)!
        return root
      }
      const union = (a: string, b: string) => {
        const ra = find(a)
        const rb = find(b)
        if (ra !== rb) parent.set(ra, rb)
      }
      for (const refs of Object.values(residue)) {
        for (const ref of refs) {
          if (!parent.has(ref)) parent.set(ref, ref)
        }
        for (let i = 1; i < refs.length; i++) union(refs[0], refs[i])
      }
      const buckets = new Map<
        string,
        { sources: Set<string>; paths: Set<string> }
      >()
      for (const [path, refs] of Object.entries(residue)) {
        const root = find(refs[0])
        let bucket = buckets.get(root)
        if (!bucket) {
          bucket = { sources: new Set(), paths: new Set() }
          buckets.set(root, bucket)
        }
        for (const r of refs) bucket.sources.add(r)
        bucket.paths.add(path)
      }
      for (const { sources, paths } of buckets.values()) {
        const sortedSources = [...sources].sort()
        out.push({
          id: sortedSources.join(''),
          matchedSavedId: null,
          sources: sortedSources,
          paths: [...paths].sort(),
          newcomerSources: []
        })
      }
    }

    return out.sort((a, b) => a.id.localeCompare(b.id))
  }

  /**
   * Unlike getMultiSourcePaths, includes single-source paths too.
   */
  getSourcesForPath(path: string): string[] {
    const selfParts = this.app.selfContext.split('.')
    const pathParts = path.split('.')
    const parts = [...selfParts, ...pathParts]

    let node = this.cache
    for (const part of parts) {
      if (!node || !node[part]) return []
      node = node[part]
    }

    // Canonicalise to canName form and dedupe: the cache may carry both
    // `<label>.<src>` and `<label>.<canName>` entries for the same physical
    // device during address-claim transitions, which would otherwise show
    // up as two separate GNSS sources in the admin UI.
    const out = new Set<string>()
    for (const k of Object.keys(node)) {
      const v = node[k]
      if (
        v &&
        typeof v === 'object' &&
        v.path !== undefined &&
        v.value !== undefined
      ) {
        out.add(this.canonicaliseSourceRef(k))
      }
    }
    return [...out]
  }

  getSources() {
    const signalk = new FullSignalK(this.app.selfId, this.app.selfType)

    const addDelta = signalk.addDelta.bind(signalk)
    _.values(this.sourceDeltas).forEach(addDelta)

    return signalk.retrieve().sources
  }

  buildFullFromDeltas(
    user: string,
    deltas: any[] | undefined,
    includeSources: boolean
  ) {
    const signalk = new FullSignalK(this.app.selfId, this.app.selfType)

    const addDelta = signalk.addDelta.bind(signalk)

    if (includeSources) {
      _.values(this.sourceDeltas).forEach(addDelta)
    }

    if (deltas && deltas.length) {
      const secFilter = this.app.securityStrategy.shouldFilterDeltas()
        ? (delta: any) => this.app.securityStrategy.filterReadDelta(user, delta)
        : () => true
      deltas.filter(secFilter).forEach(addDelta)
    }

    return signalk.retrieve()
  }

  private filterDeltasToPreferred(
    deltas: NormalizedDelta[]
  ): NormalizedDelta[] {
    const byPath = new Map<string, NormalizedDelta>()
    const hasPreferred = new Set<string>()
    const result: NormalizedDelta[] = []
    for (const d of deltas) {
      // Defensive: getCachedDeltas(key=...) can surface non-leaf branch
      // objects when the subscription path is a parent of the actual
      // leaves. Skip anything that isn't a well-formed delta.
      if (!d || typeof d.path !== 'string') continue
      if (d.path.length === 0) {
        // Root multi-value deltas carry distinct data per source — keep all
        result.push(d)
        continue
      }
      const key = d.context + '\0' + d.path
      const preferred = this.preferredSources.get(key)
      // Without a preferred source the path has no priority enforcement
      // (group inactive, or never configured). Fan it out — let every
      // source through — so the bootstrap snapshot matches what the
      // live unfiltered stream produces.
      if (preferred === undefined) {
        result.push(d)
        continue
      }
      // preferredSources holds the canonical (canName) form, while a value
      // may be cached under its numeric alias. Among several aliases of
      // the winner the newest value is kept, whatever the cache order.
      if (this.canonicaliseSourceRef(d.$source) === preferred) {
        const kept = byPath.get(key)
        if (
          !hasPreferred.has(key) ||
          (kept && Date.parse(d.timestamp) > Date.parse(kept.timestamp))
        ) {
          byPath.set(key, d)
          hasPreferred.add(key)
        }
      } else if (!byPath.has(key)) {
        byPath.set(key, d)
      }
    }
    return result.concat(Array.from(byPath.values()))
  }

  // Enumerate the context branches matching contextFilter. Subscribe
  // handling evaluates the filter once per context via this method and
  // reuses the result across every subscribed path, instead of paying
  // O(paths × contexts) by re-scanning the whole cache per path. The
  // returned array holds live references into the cache — hand it to
  // getCachedDeltasForContexts within the same synchronous task, before
  // ingestion can add or expire contexts.
  getMatchingContexts(contextFilter: ContextMatcher): CachedContexts {
    if (contextFilter.literalContext !== undefined) {
      const context = contextFilter.literalContext
      const dot = context.indexOf('.')
      if (dot === -1) return []
      const type = context.slice(0, dot)
      const id = context.slice(dot + 1)
      if (
        !Object.hasOwn(this.cache, type) ||
        !Object.hasOwn(this.cache[type], id)
      )
        return []
      return [this.cache[type][id]]
    }
    const contextNodes: StringKeyed[] = []
    for (const type in this.cache) {
      const contextsOfType: StringKeyed = this.cache[type]
      for (const id in contextsOfType) {
        const context = `${type}.${id}` as Context
        if (contextFilter({ context })) {
          contextNodes.push(contextsOfType[id])
        }
      }
    }
    return contextNodes
  }

  getCachedDeltas(
    contextFilter: ContextMatcher,
    user?: string,
    key?: string,
    sourcePolicy?: 'preferred' | 'all',
    trusted = false,
    liveOnly = false
  ) {
    return this.getCachedDeltasForContexts(
      this.getMatchingContexts(contextFilter),
      user,
      key,
      sourcePolicy,
      trusted,
      liveOnly
    )
  }

  // trusted skips the per-user read filter, for server-side readers that
  // already see the whole model. liveOnly leaves out restored values that
  // no live delta has replaced.
  getCachedDeltasForContexts(
    contextNodes: CachedContexts,
    user?: string,
    key?: string,
    sourcePolicy?: 'preferred' | 'all',
    trusted = false,
    liveOnly = false
  ) {
    // Split the dotted path once per call — lodash _.get would re-parse
    // it per context, and its 500-entry stringToPath memoize cache is
    // cleared wholesale on overflow, so a server with more distinct
    // subscribed paths re-parses continuously.
    const keyParts: string[] = key ? key.split('.') : []

    const deltas: NormalizedDelta[] = []
    for (const contextNode of contextNodes) {
      if (key === undefined) {
        findDeltas(contextNode, deltas)
      } else if (key === '') {
        // An empty-path subscription targets values stored at the
        // context root (e.g. mmsi, name), which live intermixed with
        // nested path branches. Collect every cached delta and keep
        // only those whose own path is empty. Testing `if (key)` here
        // would treat '' as "no key" and leak every path into the
        // bootstrap snapshot.
        findDeltas(contextNode, deltas, hasEmptyPath)
      } else {
        let node: StringKeyed | undefined = contextNode
        for (let i = 0; i < keyParts.length; i++) {
          node = node?.[keyParts[i]]
        }
        if (node) {
          for (const akey in node) {
            if (akey !== 'meta') {
              deltas.push(node[akey])
            }
          }
        }
      }
    }

    const candidates = liveOnly
      ? deltas.filter((d) => !this.restoredMessages.has(d))
      : deltas
    const preferred =
      sourcePolicy === 'all'
        ? candidates
        : this.filterDeltasToPreferred(candidates)

    // ISO 8601 Zulu timestamps (as produced by new Date().toISOString() in
    // handleMessage) are lexicographically sortable, so we can avoid
    // allocating two Date objects per comparison.
    preferred.sort((left, right) =>
      left.timestamp < right.timestamp
        ? -1
        : left.timestamp > right.timestamp
          ? 1
          : 0
    )

    const cached = preferred.map(toDelta)
    return trusted
      ? cached
      : cached.filter((delta) => {
          return this.app.securityStrategy.filterReadDelta(user, delta)
        })
  }
}

function pathToProcessForFull(pathArray: any[]) {
  if (pathArray.length > 0 && pathArray[0] === 'sources') {
    return []
  }
  return pathArray
}

const hasEmptyPath = (delta: NormalizedDelta) => delta.path === ''

// A cache leaf carries the delta's own path and value; branch nodes
// only carry children keyed by path segment or source ref.
const isCachedDelta = (node: object): node is NormalizedDelta =>
  'path' in node &&
  node.path !== undefined &&
  'value' in node &&
  node.value !== undefined

function pickDeltasFromBranch(
  acc: NormalizedDelta[],
  node: unknown,
  predicate?: (delta: NormalizedDelta) => boolean
) {
  if (typeof node !== 'object' || node === null) {
    return acc
  }
  if (isCachedDelta(node)) {
    if (predicate === undefined || predicate(node)) {
      acc.push(node)
    }
  } else {
    // for...in over StringKeyed rather than Object.values(): this
    // recursion visits the whole cache on connect scans and must not
    // allocate per branch.
    const branch: StringKeyed = node
    for (const key in branch) {
      pickDeltasFromBranch(acc, branch[key], predicate)
    }
  }
  return acc
}

function findDeltas(
  branchOrLeaf: StringKeyed,
  acc: NormalizedDelta[] = [],
  predicate?: (delta: NormalizedDelta) => boolean
) {
  for (const key in branchOrLeaf) {
    pickDeltasFromBranch(acc, branchOrLeaf[key], predicate)
  }
  return acc
}

function ensureHasDollarSource(normalizedDelta: NormalizedDelta): SourceRef {
  let dollarSource = normalizedDelta.$source
  if (!dollarSource) {
    dollarSource = getSourceId(normalizedDelta.source)
    normalizedDelta.$source = dollarSource
  }
  return dollarSource
}

function getLeafObject(
  start: any,
  contextAndPathParts: string[],
  createIfMissing = false,
  returnLast = false
) {
  let current = start

  for (let i = 0; i < contextAndPathParts.length; i++) {
    const p = contextAndPathParts[i]
    // A __proto__ / constructor / prototype segment resolves to a live
    // prototype object that already exists, so the walk would step onto
    // Object.prototype and the next segment would be written there. Reject
    // rather than pollute the shared prototype. Any other inherited key
    // (toString, hasOwnProperty) is walked as an own key that is not there
    // yet, never into the builtin it would inherit.
    if (FORBIDDEN_PATH_KEYS.has(p)) {
      return null
    }
    if (!Object.hasOwn(current, p) || isUndefined(current[p])) {
      if (createIfMissing) {
        current[p] = {}
      } else {
        return returnLast ? current : null
      }
    }
    current = current[p]
  }
  return current
}

/**
 * Walk a FullSignalK root and drop every value-leaf entry the given
 * sourceRef contributed. The tree shape is one of:
 *
 *   leaf = { value, $source, timestamp, ... }                 (singleton)
 *   leaf = { value?, values: { <sourceRef>: { value, ... } } } (multi-source)
 *
 * For singletons whose `$source` matches, the whole leaf is cleared.
 * For multi-source leaves, just the matching `values[sourceRef]` entry
 * is removed; if it was the current top-level winner, fold a remaining
 * sibling up. Without this companion to deltaCache.removeSource, the
 * REST and WS-replay views keep serving stale values for the evicted
 * source even though the deltacache is empty.
 */
// FullSignalK keys a value by the id of its source object, which can
// differ from the $source the cache uses.
function fullTreeSourceId(update: {
  source?: unknown
  $source?: string
}): string {
  return getSourceId(update.source || update.$source)
}

function fullTreeEntry(
  treeLeaf: StringKeyed | null | undefined,
  treeSourceId: string
): StringKeyed | undefined {
  if (treeLeaf?.values) {
    return treeLeaf.values[treeSourceId]
  }
  return treeLeaf?.$source === treeSourceId ? treeLeaf : undefined
}

function pruneSourceFromLeaf(node: any, sourceRef: string): void {
  // Multi-source leaf: { values: { <sourceRef>: {...}, ... }, ... }
  if (node.values && typeof node.values === 'object') {
    if (node.values[sourceRef] !== undefined) {
      delete node.values[sourceRef]
      const remainingRefs = Object.keys(node.values)
      // If the singleton-form fields point at the source we just
      // removed, replace them with another remaining source so the
      // leaf stays consistent — otherwise downstream readers see a
      // stale $source that no longer exists in `values`.
      if (node['$source'] === sourceRef) {
        if (remainingRefs.length > 0) {
          const survivor = remainingRefs[0]!
          const survivorLeaf = node.values[survivor]
          if (survivorLeaf && typeof survivorLeaf === 'object') {
            if ('value' in survivorLeaf) node.value = survivorLeaf.value
            node['$source'] = survivor
            if (survivorLeaf.timestamp) {
              node.timestamp = survivorLeaf.timestamp
            }
          }
        } else {
          delete node.value
          delete node['$source']
          delete node.timestamp
          delete node.values
        }
      } else if (remainingRefs.length === 0) {
        delete node.values
      }
    }
  }
  // Singleton-form leaf with no `values` map: drop it outright if
  // the lone source is the one we're evicting.
  if (
    node['$source'] === sourceRef &&
    node.value !== undefined &&
    !node.values
  ) {
    delete node.value
    delete node['$source']
    delete node.timestamp
  }
}

function pruneSourceFromFullSignalK(root: any, sourceRef: string): void {
  if (!root || typeof root !== 'object') return
  const visit = (node: any): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) return
    pruneSourceFromLeaf(node, sourceRef)
    for (const key of Object.keys(node)) {
      // Skip leaf-internal fields and the source-meta tree (cleaned
      // separately by removeSourceDelta and the route handler).
      if (
        key === 'value' ||
        key === 'values' ||
        key === '$source' ||
        key === 'timestamp' ||
        key === 'meta' ||
        key === 'pgn' ||
        key === 'sentence'
      ) {
        continue
      }
      visit(node[key])
    }
  }
  // Skip the top-level "sources" subtree — that's handled by the
  // caller (n2k-discovery and the generic removeSource endpoint
  // already prune sources[connection][addr] explicitly). Walking it
  // here would also race the caller's prune logic.
  for (const key of Object.keys(root)) {
    if (key === 'sources') continue
    visit(root[key])
  }
}
