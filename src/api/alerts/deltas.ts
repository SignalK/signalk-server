/**
 * The `alerts.*` delta surface.
 *
 * Egress mirrors every alert the provider reports into the Signal K model,
 * so a subscriber sees alerts without polling. Ingress takes every
 * `alerts.*` value out of the delta chain and hands it to the provider:
 * nothing reaches the model unmanaged, whatever it claims about itself,
 * because the provider is the only writer of alert state.
 */

import {
  hasMeta,
  hasValues,
  isAlertsError,
  SKVersion,
  type Alert,
  type AlertActor,
  type AlertsProvider,
  type Context,
  type Delta,
  type DeltaInputHandler,
  type FullSignalK,
  type Path,
  type PathValue,
  type RaiseAlertRequest,
  type SourceRef,
  type Timestamp,
  type Update,
  type Value
} from '@signalk/server-api'
import {
  AlertPathSchema,
  RaiseAlertRequestSchema
} from '@signalk/server-api/typebox'
import { TypeCompiler } from '@sinclair/typebox/compiler'
import type { SignalKMessageHub } from '../../app'
import type DeltaCache from '../../deltacache'
import { checkAlertPathSegments } from './alertPath'
import { checkAlertDataSize } from './description'
import {
  ALERTS_API_SOURCE,
  canonicalContext,
  type AlertsApiRegistry
} from './registry'

const ALERTS_PREFIX = 'alerts.'

const ALERTS_NAMESPACE = 'alerts'

/**
 * The most reports one source can have suppressed at once.
 *
 * A key names a source and a path, and a source is free to invent paths, so
 * the set has to forget something to stay bounded. The oldest key goes, which
 * costs one repeated warning for a source that has come back after a long
 * enough silence to be worth hearing from again.
 */
export const MAX_SUPPRESSED_REPORTS = 200

/**
 * The most paths whose last value is held while no provider is registered,
 * matching the provider's default cap on active alerts.
 */
export const MAX_HELD_VALUES = 1000

// Compiled once: ingress runs inside delta dispatch, where the interpreted
// checker would cost every alert value a schema walk.
const AlertPathCheck = TypeCompiler.Compile(AlertPathSchema)
const RaiseRequestCheck = TypeCompiler.Compile(RaiseAlertRequestSchema)

/**
 * Marks a delta this class published.
 *
 * A symbol cannot survive JSON, so no incoming delta can carry one and pass
 * itself off as our own output. Source labels are sender-controlled and would
 * not do.
 */
const OWN_EGRESS = Symbol('alerts.egress')

/** What the delta surface needs from the server. */
export interface AlertDeltasApplication {
  selfContext: string
  handleMessage: SignalKMessageHub['handleMessage']
  registerDeltaInputHandler(handler: DeltaInputHandler): () => void
  deltaCache: Pick<DeltaCache, 'removePath'>
  signalk: Pick<FullSignalK, 'deletePath'>
}

/**
 * Whether a delta value belongs to the alerts namespace.
 *
 * The bare `alerts` counts: it names no alert, so it is refused rather than
 * forwarded.
 */
function isAlertPath(path: string): boolean {
  return path === ALERTS_NAMESPACE || path.startsWith(ALERTS_PREFIX)
}

/** One `alerts.*` value taken out of the chain, with who sent it. */
interface IngressValue {
  alertPath: string
  value: unknown
  $source: SourceRef
  context: Context
}

export class AlertDeltas {
  private readonly unsubscribe: Array<() => void> = []
  private stopped = false
  /** Provider calls handed off and not yet settled, kept so a stop can wait for them. */
  private readonly pending = new Set<Promise<void>>()
  private readonly warned = new Set<string>()
  /**
   * The last value of each path that arrived while no provider was
   * registered, by context and path. A source sends its clear once, so a clear lost
   * while the provider restarts would leave its alert active for good.
   */
  private readonly held = new Map<string, IngressValue>()
  /** Settles once a handover has published the new provider's active set. */
  private handover: Promise<void> | null = null
  /** The paths of the active alerts published, by context. */
  private readonly mirrored = new Map<Context, Set<string>>()
  /**
   * Alerts the provider reported while one was being published. A plugin
   * that sees a clear go by can raise its path again on the spot, and that
   * raise must land after the clear's cleanup, not under it.
   */
  private readonly toPublish: Alert[] = []
  private publishing = false

  constructor(
    private readonly app: AlertDeltasApplication,
    private readonly registry: AlertsApiRegistry
  ) {}

  /** Mirror the provider's alerts and take over `alerts.*` ingress. */
  start(): void {
    this.unsubscribe.push(
      this.registry.onUpdate((alert) => this.publish(alert)),
      this.registry.onProviderChange((pluginId) =>
        pluginId !== null ? this.handOver() : undefined
      ),
      this.app.registerDeltaInputHandler((delta, next) => {
        this.onDelta(delta, next)
      })
    )
  }

  /** Stop mirroring and let the work already handed off finish. */
  async stop(): Promise<void> {
    this.stopped = true
    // A reload builds a new AlertDeltas on the same delta chains, so
    // leaving the input handler registered would stack a dead one for
    // every reload.
    for (const unsubscribe of this.unsubscribe.splice(0)) {
      unsubscribe()
    }
    await this.settled()
  }

  /**
   * Whether the model mirrors an active alert in the context, so pruning
   * the context would take the alert out of the model.
   */
  holdsActiveAlerts(context: string): boolean {
    return this.mirrored.has(context as Context)
  }

  /** Resolves once every value taken out of the chain has been applied. */
  async settled(): Promise<void> {
    while (this.pending.size > 0 || this.handover) {
      await this.drainPending()
      await this.handover
    }
  }

  private async drainPending(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all(Array.from(this.pending))
    }
  }

  /**
   * Give a new provider the values held while there was none, then publish
   * its active set. The held values go first so that the set the eviction
   * compares against already holds what they raise.
   */
  private handOver(): Promise<void> | undefined {
    if (this.held.size === 0) {
      this.publishActiveSet()
      return undefined
    }
    const applied: Array<Promise<void>> = []
    for (const value of this.held.values()) {
      applied.push(this.dispatch(value))
    }
    this.held.clear()
    // Only the held values: devices keep sending while the provider takes
    // over, and waiting for every pending call could wait indefinitely.
    // A later handover publishes its own provider's set once its own held
    // values apply; publishing it from here would come too early.
    const done = Promise.all(applied)
      .then(() => {
        if (
          !this.stopped &&
          this.handover === done &&
          this.registry.currentProvider()
        ) {
          this.publishActiveSet()
        }
      })
      .catch((error: unknown) => {
        console.error('Alerts provider handover failed:', error)
      })
      .finally(() => {
        if (this.handover === done) {
          this.handover = null
        }
      })
    this.handover = done
    return done
  }

  /**
   * A provider holds its active set across a registration, restored from
   * its store or carried over from an earlier registration, and has no
   * transition to announce it by.
   */
  private publishActiveSet(): void {
    const alerts = this.registry.currentProvider()?.list() ?? []
    this.evictUnheld(alerts)
    for (const alert of alerts) {
      this.publish(alert)
    }
  }

  /**
   * Take out of the model what an earlier provider mirrored and this one
   * does not hold. No value is published for it: `normal` would tell every
   * subscriber the condition is over, and nothing has said so.
   */
  private evictUnheld(held: Alert[]): void {
    const heldPaths = new Map<Context, Set<string>>()
    for (const alert of held) {
      const context = canonicalContext(alert.context, this.app.selfContext)
      const paths = heldPaths.get(context)
      if (paths) {
        paths.add(alert.path)
      } else {
        heldPaths.set(context, new Set([alert.path]))
      }
    }
    for (const [context, paths] of this.mirrored) {
      for (const path of paths) {
        if (heldPaths.get(context)?.has(path)) {
          continue
        }
        const leaf = `${ALERTS_PREFIX}${path}` as Path
        this.app.deltaCache.removePath(context, leaf)
        this.app.signalk.deletePath(context, leaf)
        this.forget(context, path)
      }
    }
  }

  private publish(alert: Alert): void {
    this.toPublish.push(alert)
    if (this.publishing) {
      return
    }
    this.publishing = true
    try {
      let next = this.toPublish.shift()
      while (next) {
        this.publishOne(next)
        next = this.toPublish.shift()
      }
    } finally {
      this.publishing = false
      this.toPublish.length = 0
    }
  }

  private publishOne(alert: Alert): void {
    const context = canonicalContext(alert.context, this.app.selfContext)
    const path = `${ALERTS_PREFIX}${alert.path}` as Path
    const delta: Delta = {
      context,
      updates: [
        {
          $source: ALERTS_API_SOURCE as SourceRef,
          timestamp: alert.stateChangedAt as Timestamp,
          values: [
            {
              path,
              // The model writes into the values it holds: the value at a
              // path's child `value` lands inside this one.
              value: structuredClone(alert) as unknown as Value
            }
          ]
        }
      ]
    }
    Object.defineProperty(delta, OWN_EGRESS, { value: true })
    this.app.handleMessage(ALERTS_API_SOURCE, delta, SKVersion.v1)

    // The terminal value reaches live subscribers above. Left in place it
    // would be replayed to every later subscriber and served as the alert's
    // state for as long as the context lives.
    if (alert.state === 'normal') {
      this.app.deltaCache.removePath(context, path)
      this.app.signalk.deletePath(context, path)
      this.forget(context, alert.path)
    } else {
      this.remember(context, alert.path)
    }
  }

  private remember(context: Context, path: string): void {
    const paths = this.mirrored.get(context)
    if (paths) {
      paths.add(path)
    } else {
      this.mirrored.set(context, new Set([path]))
    }
  }

  private forget(context: Context, path: string): void {
    const paths = this.mirrored.get(context)
    if (paths?.delete(path) && paths.size === 0) {
      this.mirrored.delete(context)
    }
  }

  /**
   * Recognize and extract, nothing more: the provider call is handed off,
   * because this runs inside delta dispatch and taxes every delta in the
   * system.
   */
  private onDelta(delta: Delta, next: (delta: Delta) => void): void {
    if (this.stopped || OWN_EGRESS in delta || !carriesAlerts(delta)) {
      next(delta)
      return
    }

    const context = canonicalContext(delta.context, this.app.selfContext)
    const taken: IngressValue[] = []
    const updates: Update[] = []
    for (const update of delta.updates ?? []) {
      if (!hasValues(update)) {
        updates.push(update)
        continue
      }
      const $source = (update.$source ?? 'unknown') as SourceRef
      const kept: PathValue[] = []
      for (const value of update.values) {
        if (isAlertPath(value.path)) {
          taken.push({
            alertPath: value.path.slice(ALERTS_PREFIX.length),
            value: value.value,
            $source,
            context
          })
        } else if (isRootWithAlerts(value)) {
          // A root-path value is merged key by key into its context, so an
          // `alerts` key would replace the branch the provider's state is
          // mirrored in.
          this.warnOnce(
            `root:${$source}`,
            `Ignoring the alerts key of a root-path delta from ${$source}.`
          )
          const { [ALERTS_NAMESPACE]: _alerts, ...rest } =
            value.value as Record<string, unknown>
          if (Object.keys(rest).length > 0) {
            kept.push({ ...value, value: rest as Value })
          }
        } else {
          kept.push(value)
        }
      }
      if (kept.length > 0) {
        updates.push({ ...update, values: kept })
      } else if (hasMeta(update)) {
        // An update may carry both values and meta. Taking every value must
        // not take the meta entries with it.
        const { values: _values, ...withoutValues } = update
        updates.push(withoutValues)
      }
    }

    if (updates.length > 0) {
      next({ ...delta, updates })
    }

    for (const value of taken) {
      void this.dispatch(value)
    }
  }

  /**
   * Hand a value to the provider now, in arrival order, and keep the call
   * awaitable so a stop does not abandon it half-applied. A provider applies
   * calls in the order it receives them, so a clear right behind a raise finds
   * the alert the raise created without waiting for its write.
   */
  private dispatch(value: IngressValue): Promise<void> {
    // Deferred, so the provider never runs inside delta dispatch; microtasks
    // run in the order they were queued, which keeps the arrival order.
    const applied: Promise<void> = Promise.resolve()
      .then(() => this.apply(value))
      .catch((error: unknown) => {
        if (isAlertsError(error)) {
          this.warnOnce(
            `${error.code}:${value.$source}:${value.alertPath}`,
            `Ignoring an alerts delta at ${value.alertPath} from ` +
              `${value.$source}: ${error.message}`
          )
          return
        }
        console.error('Alert delta ingress failed:', error)
      })
      .finally(() => {
        this.pending.delete(applied)
      })
    this.pending.add(applied)
    return applied
  }

  private hold(value: IngressValue): void {
    const key = `${value.context}:${value.alertPath}`
    if (!this.held.has(key) && this.held.size >= MAX_HELD_VALUES) {
      this.registry.countDroppedWhileUnavailable()
      return
    }
    // A momentary event has no condition for a clear to end, so the clear
    // after it changes nothing, while replacing the event would lose it.
    const previous = this.held.get(key)
    if (previous && isLatchingRaise(previous.value) && value.value === null) {
      return
    }
    // Deleted first so the map keeps the paths in the order their last
    // values arrived.
    this.held.delete(key)
    this.held.set(key, value)
  }

  /**
   * Report a rejected value once per source and reason.
   *
   * A device that emits an unusable alert value emits it as often as it emits
   * anything, and one warning per delta would bury every other log line.
   */
  private warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) {
      return
    }
    if (this.warned.size >= MAX_SUPPRESSED_REPORTS) {
      const oldest = this.warned.values().next().value
      if (oldest !== undefined) {
        this.warned.delete(oldest)
      }
    }
    this.warned.add(key)
    console.warn(`${message} Further reports from this source are suppressed.`)
  }

  private async apply(value: IngressValue): Promise<void> {
    if (isMirroredAlert(value.value)) {
      // A forwarded update keeps the other server's own $source, so the
      // report cannot name the connection.
      this.warnOnce(
        `mirror:${value.$source}`,
        `Ignoring an alert at ${value.alertPath} that another server ` +
          'published, forwarded by a Signal K connection: alerts are not ' +
          'shared between servers.'
      )
      return
    }

    // Checked before holding too: an unusable value held in place of a good
    // one would be all the next provider receives for the path.
    if (!AlertPathCheck.Check(value.alertPath)) {
      this.warnOnce(
        `path:${value.$source}`,
        `Ignoring an alerts delta from ${value.$source}: ` +
          `"${value.alertPath}" is not a usable alert path.`
      )
      return
    }
    const alertPath = value.alertPath as Path
    checkAlertPathSegments(alertPath)

    let request: RaiseAlertRequest | null = null
    if (value.value !== null) {
      const described = lenientRaiseRequest(
        alertPath,
        value.value,
        value.context
      )
      if (!RaiseRequestCheck.Check(described)) {
        const first = RaiseRequestCheck.Errors(described).First()
        this.warnOnce(
          `request:${value.$source}:${alertPath}`,
          `Ignoring an alerts delta at ${alertPath} from ${value.$source}: ` +
            (first
              ? `${first.path || '/'} ${first.message}.`
              : 'it does not describe an alert.')
        )
        return
      }
      checkAlertDataSize(described.data)
      request = described
    }

    const provider = this.registry.currentProvider()
    if (!provider) {
      this.hold(value)
      return
    }
    const actor: AlertActor = { $source: value.$source }

    if (request === null) {
      await clear(provider, alertPath, value.context, actor)
      return
    }

    // A source repeats its alert while the condition lasts. The provider
    // tells a repeat from news, so the repeat keeps the alert live without
    // undoing the operator's acknowledgment.
    await provider.raise(request, actor)
  }
}

async function clear(
  provider: AlertsProvider,
  path: Path,
  context: Context,
  actor: AlertActor
): Promise<void> {
  const existing = provider.getByPath(path, context)
  if (existing) {
    await provider.clearCondition(existing.id, actor)
  }
}

/**
 * Whether any value in the delta is an alert value or would overwrite the
 * alerts branch. Every delta pays this check, so it allocates nothing.
 */
function carriesAlerts(delta: Delta): boolean {
  for (const update of delta.updates ?? []) {
    if (!hasValues(update)) {
      continue
    }
    for (const value of update.values) {
      if (isAlertPath(value.path) || isRootWithAlerts(value)) {
        return true
      }
    }
  }
  return false
}

function isRootWithAlerts(value: PathValue): boolean {
  return (
    value.path.length === 0 &&
    isRecord(value.value) &&
    Object.hasOwn(value.value, ALERTS_NAMESPACE)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * An alert as another server publishes it, which a Signal K connection to
 * that server forwards. Only a provider assigns an id, a state and an
 * occurrence count; a device may label its alarm with an id and a state of
 * its own, and that is still a raise.
 */
function isMirroredAlert(value: unknown): boolean {
  return (
    isRecord(value) &&
    'id' in value &&
    'state' in value &&
    typeof value.occurrence === 'number'
  )
}

function isLatchingRaise(value: unknown): boolean {
  return isRecord(value) && value.latching === true
}

/**
 * The raise request an incoming value describes, before the schema check.
 *
 * This is the one leniency delta ingress allows over REST and plugin raises:
 * a `group`, `latching` or `data` of the wrong type, or `references` that
 * are not a list of alert paths, are dropped and the alert is raised without
 * them. Devices send what their firmware sends, and an alarm lost over a
 * malformed label is worse than one raised with less detail. Every other
 * field is checked as strictly as on the other surfaces.
 *
 * Only the descriptive fields are taken: lifecycle belongs to the provider,
 * so a device claiming a state or an id is describing nothing.
 */
function lenientRaiseRequest(
  path: Path,
  value: unknown,
  context: Context
): Record<string, unknown> {
  if (!isRecord(value)) {
    return { path, context }
  }
  const { priority, message, group, latching, references, data } = value
  return {
    path,
    priority,
    message,
    context,
    ...(typeof group === 'string' ? { group } : {}),
    ...(typeof latching === 'boolean' ? { latching } : {}),
    ...(Array.isArray(references) &&
    references.every((reference) => AlertPathCheck.Check(reference))
      ? { references }
      : {}),
    ...(isRecord(data) ? { data } : {})
  }
}
