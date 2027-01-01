import { mkdir, rm } from 'fs/promises'
import { readFileSync, unlinkSync } from 'fs'
import { uptime } from 'os'
import { join } from 'path'
import { performance } from 'perf_hooks'
import { Delta, FullSignalK } from '@signalk/server-api'
import { atomicWriteOwnerOnlyFile } from './atomicWrite'
import { createDebug } from './debug'
import type DeltaCache from './deltacache'
import { SERVERSTATEDIRNAME } from './serverstate/store'
import { ContextMatcher } from './types'

const debug = createDebug('signalk-server:deltacache-persistence')

const FILE_NAME = 'deltacache.json'
const DEFAULT_PRUNE_CONTEXTS_MINUTES = 60
const DEFAULT_RESTORE_MAX_AGE_MINUTES = 60
const MS_PER_SECOND = 1000
const MS_PER_MINUTE = 60 * MS_PER_SECOND
// Linux gives every boot a random id; elsewhere it is missing and every
// start is treated as a reboot.
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id'
const CLOCK_CHECK_INTERVAL_MS = MS_PER_MINUTE
// Smaller differences between the wall clock and the monotonic clock are
// drift and slewing, not the clock being set.
const CLOCK_STEP_THRESHOLD_MS = MS_PER_MINUTE
// Base data is reloaded from baseDeltas.json on every start; saving it here
// could bring back a field the user has since cleared.
const BASE_DATA_SOURCE = 'defaults'
// An alarm is an event rather than a measurement, and a restored one would
// lack the state the notification manager keeps for clearing it.
const NOTIFICATIONS_PATH_PREFIX = 'notifications.'
// Other contexts, such as aids to navigation or aircraft, are not covered
// by the other vessels setting.
const VESSELS_CONTEXT_PREFIX = 'vessels.'

export interface DeltaCachePersistenceApp {
  config: {
    configPath: string
    settings: {
      restoreOwnData?: boolean
      restoreOtherVessels?: boolean
      restoreMaxAgeMinutes?: number
      pruneContextsMinutes?: number
    }
  }
  selfContext: string
  deltaCache: DeltaCache
  signalk: Pick<FullSignalK, 'restoreDelta' | 'lastModifieds'>
}

/**
 * Wall-clock time can't be trusted at boot: a computer without a
 * real-time clock starts from the last time it saved, so even months off
 * look like moments. Uptime and the boot id are not affected by the clock.
 */
interface SavedDeltaCache {
  savedAt: number
  bootId?: string
  uptimeSeconds: number
  deltas: Delta[]
  // v2 values, which live in the cache but not in the FullSignalK tree
  cacheOnlyDeltas?: Delta[]
}

/**
 * When a restore happened, to work out the real downtime and the real age
 * of the restored contexts once the clock is set.
 */
export interface RestoreClock {
  savedAt: number
  restoredAt: number
  restoredAtMonotonic: number
  appliedStepMs: number
  contexts: Map<string, RestoredContext>
}

interface RestoredContext {
  // The latest saved timestamp of the context's values
  latestMs: number
  // What the context was given as its last-modified time, until live data
  // or pruning changes it
  lastModified: number
}

export interface StopOptions {
  saveCachedValues?: boolean
}

export function deltaCacheFilePath(configPath: string): string {
  return join(configPath, SERVERSTATEDIRNAME, FILE_NAME)
}

function readBootId(): string | undefined {
  try {
    return readFileSync(BOOT_ID_PATH, 'utf-8').trim() || undefined
  } catch {
    return undefined
  }
}

/** The maximum age in use: an invalid setting falls back to the default. */
export function effectiveRestoreMaxAgeMinutes(
  minutes: number | undefined
): number {
  return typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0
    ? minutes
    : DEFAULT_RESTORE_MAX_AGE_MINUTES
}

function restoreMaxAgeMs(minutes: number | undefined): number {
  return effectiveRestoreMaxAgeMinutes(minutes) * MS_PER_MINUTE
}

function isKeptContext(
  context: string,
  selfContext: string,
  restoreOtherVessels: boolean | undefined
): boolean {
  return (
    context === selfContext ||
    (restoreOtherVessels === true && context.startsWith(VESSELS_CONTEXT_PREFIX))
  )
}

function isRestorable(
  delta: Delta
): delta is Delta & { context: NonNullable<Delta['context']> } {
  return (
    typeof delta?.context === 'string' &&
    Array.isArray(delta.updates) &&
    delta.updates.every(
      (update) =>
        typeof update === 'object' &&
        update !== null &&
        'values' in update &&
        Array.isArray(update.values) &&
        update.values.every((pv) => typeof pv?.path === 'string')
    )
  )
}

function isSavedDeltaCache(data: unknown): data is SavedDeltaCache {
  const saved = data as SavedDeltaCache
  return (
    typeof saved?.savedAt === 'number' &&
    typeof saved.uptimeSeconds === 'number' &&
    Array.isArray(saved.deltas) &&
    (saved.cacheOnlyDeltas === undefined ||
      Array.isArray(saved.cacheOnlyDeltas))
  )
}

function isWorthSaving(delta: Delta): boolean {
  const update = delta.updates[0]
  if (!update || update.$source === BASE_DATA_SOURCE) {
    return false
  }
  // A null value is a source withdrawing it; saving one would bring the
  // path back after a restart.
  return !(
    'values' in update &&
    update.values.some(
      (pv) => pv.value === null || pv.path.startsWith(NOTIFICATIONS_PATH_PREFIX)
    )
  )
}

/**
 * Save the cached values on a clean stop so that the next start can
 * restore them. Nothing is written once the signal is aborted.
 */
export async function saveDeltaCache(
  app: DeltaCachePersistenceApp,
  signal?: AbortSignal
): Promise<void> {
  const { restoreOwnData, restoreOtherVessels } = app.config.settings
  if (!restoreOwnData) {
    return
  }
  const matcher: ContextMatcher = ({ context }) =>
    isKeptContext(context, app.selfContext, restoreOtherVessels)
  const deltas: Delta[] = []
  const cacheOnlyDeltas: Delta[] = []
  for (const delta of app.deltaCache.getCachedDeltas(
    matcher,
    undefined,
    undefined,
    'preferred',
    true,
    true
  )) {
    if (isWorthSaving(delta)) {
      ;(app.deltaCache.isInFullTree(delta) ? deltas : cacheOnlyDeltas).push(
        delta
      )
    }
  }
  const filePath = deltaCacheFilePath(app.config.configPath)
  await mkdir(join(app.config.configPath, SERVERSTATEDIRNAME), {
    recursive: true
  })
  signal?.throwIfAborted()
  const saved: SavedDeltaCache = {
    savedAt: Date.now(),
    bootId: readBootId(),
    uptimeSeconds: uptime(),
    deltas,
    cacheOnlyDeltas
  }
  // Positions of the own vessel and of others are not for other local
  // users to read.
  await atomicWriteOwnerOnlyFile(filePath, JSON.stringify(saved))
  debug(
    'Saved %d cached values to %s',
    deltas.length + cacheOnlyDeltas.length,
    filePath
  )
}

/**
 * Save as saveDeltaCache does, but give up after timeoutMs, so that a
 * stalled disk cannot use up the time a shutdown has.
 */
export function saveDeltaCacheWithin(
  app: DeltaCachePersistenceApp,
  timeoutMs: number
): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs)
  const timedOut = new Promise<never>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true
    })
  })
  return Promise.race([saveDeltaCache(app, signal), timedOut])
}

/**
 * Remove a file saved earlier, so that a stop that keeps no data is not
 * followed by a start that restores it.
 */
export function removeSavedDeltaCache(configPath: string): Promise<void> {
  return rm(deltaCacheFilePath(configPath), { force: true })
}

/**
 * Restore values saved by the previous clean stop, unless the server was
 * off for longer than the maximum age. The file is removed as soon as it
 * is read: after a power cut no new file is written, and a file left
 * behind would bring back the values of an older run.
 *
 * Within the same boot the downtime is exact, from uptime. After a reboot
 * it comes from the wall clock, and is checked again when the clock is
 * set later, by NTP or a GNSS time source.
 */
export function restoreDeltaCache(app: DeltaCachePersistenceApp): void {
  const filePath = deltaCacheFilePath(app.config.configPath)
  let data: string
  try {
    data = readFileSync(filePath, 'utf-8')
    unlinkSync(filePath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`Unable to read ${filePath}: ${(err as Error).message}`)
    }
    return
  }

  const {
    restoreOwnData,
    restoreOtherVessels,
    restoreMaxAgeMinutes,
    pruneContextsMinutes
  } = app.config.settings
  if (!restoreOwnData) {
    return
  }

  let saved: unknown
  try {
    saved = JSON.parse(data)
  } catch (err) {
    console.error(`Unable to parse ${filePath}: ${(err as Error).message}`)
    return
  }
  if (!isSavedDeltaCache(saved)) {
    return
  }

  const now = Date.now()
  const maxAgeMs = restoreMaxAgeMs(restoreMaxAgeMinutes)
  const bootId = readBootId()
  const sameBoot = bootId !== undefined && bootId === saved.bootId
  const downtimeMs = sameBoot
    ? (uptime() - saved.uptimeSeconds) * MS_PER_SECOND
    : now - saved.savedAt
  if (downtimeMs > maxAgeMs) {
    debug(
      'Not restoring values saved %d minutes ago',
      downtimeMs / MS_PER_MINUTE
    )
    return
  }

  const oldestOtherVesselMs =
    now -
    (pruneContextsMinutes || DEFAULT_PRUNE_CONTEXTS_MINUTES) * MS_PER_MINUTE
  const contexts = new Map<string, RestoredContext>()
  const restore = (delta: Delta, intoFullTree: boolean) => {
    if (
      !isRestorable(delta) ||
      !isKeptContext(delta.context, app.selfContext, restoreOtherVessels)
    ) {
      return
    }
    const isSelf = delta.context === app.selfContext
    const timestampMs = Date.parse(delta.updates?.[0]?.timestamp ?? '')
    if (!Number.isFinite(timestampMs)) {
      return
    }
    if (!isSelf && timestampMs < oldestOtherVesselMs) {
      return
    }
    // The own vessel counts as modified at the restore.
    const latestMs = isSelf ? Number.POSITIVE_INFINITY : timestampMs
    const lastModified = restoredLastModified(latestMs, now)
    if (!app.deltaCache.restoreDelta(delta, lastModified)) {
      return
    }
    if (intoFullTree) {
      app.signalk.restoreDelta(delta, lastModified)
    }
    const known = contexts.get(delta.context)
    contexts.set(delta.context, {
      latestMs: Math.max(known?.latestMs ?? latestMs, latestMs),
      lastModified: Math.max(known?.lastModified ?? lastModified, lastModified)
    })
  }
  for (const delta of saved.deltas) {
    restore(delta, true)
  }
  for (const delta of saved.cacheOnlyDeltas ?? []) {
    restore(delta, false)
  }
  debug('Restored values of %d contexts', contexts.size)

  if (sameBoot || contexts.size === 0) {
    app.deltaCache.forgetRestoredValues()
    return
  }
  const clock: RestoreClock = {
    savedAt: saved.savedAt,
    restoredAt: now,
    restoredAtMonotonic: performance.now(),
    appliedStepMs: 0,
    contexts
  }
  const timer = setInterval(() => {
    if (checkRestoreClock(app, clock)) {
      clearInterval(timer)
    }
  }, CLOCK_CHECK_INTERVAL_MS)
  timer.unref()
}

/**
 * Follow the wall clock after a restore that came after a reboot. Each
 * time the clock is set, by NTP or a GNSS time source, possibly more than
 * once, the restored contexts are aged by the real time, and if the server
 * was off for longer than the maximum age after all, the restored values
 * that live data has not replaced are dropped. Returns whether there is
 * nothing left to follow.
 */
export function checkRestoreClock(
  app: DeltaCachePersistenceApp,
  clock: RestoreClock,
  wallNow = Date.now(),
  monotonicNow = performance.now()
): boolean {
  const sinceRestoreMs = monotonicNow - clock.restoredAtMonotonic
  const clockStepMs = wallNow - clock.restoredAt - sinceRestoreMs
  const newStepMs = clockStepMs - clock.appliedStepMs
  if (Math.abs(newStepMs) >= CLOCK_STEP_THRESHOLD_MS) {
    clock.appliedStepMs = clockStepMs
    updateRestoredLastModifieds(app, clock, clock.restoredAt + clockStepMs)
    const maxAgeMs = restoreMaxAgeMs(app.config.settings.restoreMaxAgeMinutes)
    const downtimeMs = wallNow - sinceRestoreMs - clock.savedAt
    if (downtimeMs > maxAgeMs) {
      debug('Clock was set, dropping values restored after a long downtime')
      app.deltaCache.dropRestoredValues()
      return true
    }
  }
  return (
    app.deltaCache.countRestoredValues() === 0 &&
    countRestoredContexts(app, clock) === 0
  )
}

/**
 * Other vessels age out by their last real update, so a restored AIS
 * target is pruned as if the server had never stopped. A timestamp after
 * the restore is capped so that it cannot keep a target forever.
 */
function restoredLastModified(latestMs: number, restoredAtMs: number): number {
  return Math.min(latestMs, restoredAtMs)
}

function updateRestoredLastModifieds(
  app: DeltaCachePersistenceApp,
  clock: RestoreClock,
  restoredAtMs: number
): void {
  for (const [context, restored] of clock.contexts) {
    const lastModified = restoredLastModified(restored.latestMs, restoredAtMs)
    if (app.deltaCache.lastModifieds[context] === restored.lastModified) {
      app.deltaCache.lastModifieds[context] = lastModified
    }
    if (app.signalk.lastModifieds[context] === restored.lastModified) {
      app.signalk.lastModifieds[context] = lastModified
    }
    restored.lastModified = lastModified
  }
}

function countRestoredContexts(
  app: DeltaCachePersistenceApp,
  clock: RestoreClock
): number {
  for (const [context, restored] of clock.contexts) {
    if (
      app.deltaCache.lastModifieds[context] !== restored.lastModified &&
      app.signalk.lastModifieds[context] !== restored.lastModified
    ) {
      clock.contexts.delete(context)
    }
  }
  return clock.contexts.size
}
