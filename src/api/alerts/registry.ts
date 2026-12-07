import {
  AlertsProviderAlreadyRegisteredError,
  AlertsProviderUnavailableError,
  InvalidAlertRequestError,
  isAlertsProvider,
  type AcknowledgeAlertOptions,
  type Alert,
  type AlertActor,
  type AlertFilter,
  type AlertHistoryPage,
  type AlertHistoryQuery,
  type AlertPriority,
  type AlertsApi,
  type AlertsProvider,
  type AlertsProviderEventData,
  type Context,
  type Path,
  type RaiseAlertRequest,
  type TransitionResult
} from '@signalk/server-api'
import {
  AcknowledgeAlertRequestSchema,
  AlertContextSchema,
  AlertFilterSchema,
  AlertHistoryQuerySchema,
  AlertPathSchema,
  AlertPrioritySchema,
  RaiseAlertRequestSchema,
  SilenceAlertRequestSchema,
  type AlertsStatus
} from '@signalk/server-api/typebox'
import { Type, type Static, type TSchema } from '@sinclair/typebox'
import type { SignalKMessageHub } from '../../app'
import { createDebug } from '../../debug'
import { check, parseInstant } from '../validate'
import { checkAlertPathSegments } from './alertPath'
import { checkAlertDataSize } from './description'
import { sortForDisplay } from './ordering'

const debug = createDebug('signalk-server:api:alerts')

/**
 * How long the server waits for an alerts provider before announcing that
 * none is registered. Plugins start in no fixed order, and a provider
 * restoring its active set can take a moment, so an immediate warning would
 * flash on every boot and plugin restart.
 */
export const ALERTS_PROVIDER_GRACE_MS = 10_000

export const ALERTS_PROVIDER_NOTIFICATION_PATH =
  'notifications.server.alerts.provider' as Path

/** Source label of what the alerts API itself publishes. */
export const ALERTS_API_SOURCE = 'alertsApi'

/** Server event announcing which plugin provides alerts. */
export const ALERTS_PROVIDER_EVENT = 'ALERTSPROVIDER'

const SELF_ALIAS = 'vessels.self'

const AlertIdSchema = Type.String({ minLength: 1 })

export interface AlertsApplication {
  selfContext: string
  handleMessage: SignalKMessageHub['handleMessage']
  emit(
    event: 'serverevent',
    payload: {
      type: typeof ALERTS_PROVIDER_EVENT
      data: AlertsProviderEventData
    }
  ): unknown
}

export type AlertUpdateListener = (alert: Alert) => void

/**
 * Called with the plugin now holding the slot, or null once it is empty. A
 * listener handing state over to the new provider returns a promise that
 * settles once it is done.
 */
export type ProviderChangeListener = (
  pluginId: string | null
) => Promise<void> | void

/**
 * The one context a vessel is known by to the provider. Self arrives as
 * nothing, as `vessels.self` or as its full context; a provider keying
 * alerts by context would otherwise hold the same alert three times.
 */
export function canonicalContext(
  context: string | undefined,
  selfContext: string
): Context {
  return (
    context === undefined || context === SELF_ALIAS ? selfContext : context
  ) as Context
}

function valid<S extends TSchema>(
  schema: S,
  value: unknown,
  name: string
): Static<S> {
  const result = check(schema, value, name)
  if (!result.ok) {
    throw new InvalidAlertRequestError(result.error)
  }
  return result.value
}

function validInstant(value: string, name: string): string {
  const result = parseInstant(value, name)
  if (!result.ok) {
    throw new InvalidAlertRequestError(result.error)
  }
  return result.value
}

/**
 * Holds the one alerts provider and fronts it: callers are validated and
 * their context normalized here, so the provider can trust its input.
 */
export class AlertsApiRegistry {
  private holder: { pluginId: string; provider: AlertsProvider } | null = null
  private droppedWhileUnavailable = 0
  private graceTimer: ReturnType<typeof setTimeout> | null = null
  private notifiedUnavailable = false
  private readonly updateListeners = new Set<AlertUpdateListener>()
  private readonly providerListeners = new Set<ProviderChangeListener>()

  constructor(
    private readonly app: AlertsApplication,
    private readonly graceMs: number = ALERTS_PROVIDER_GRACE_MS
  ) {
    this.armGrace()
    this.emitProviderState()
  }

  /**
   * @throws {AlertsProviderAlreadyRegisteredError} when another plugin holds
   * the slot.
   */
  register(pluginId: string, provider: AlertsProvider): void {
    if (!isAlertsProvider(provider)) {
      throw new Error('Invalid alerts provider')
    }
    if (this.holder && this.holder.pluginId !== pluginId) {
      throw new AlertsProviderAlreadyRegisteredError(this.holder.pluginId)
    }
    const holder = { pluginId, provider }
    this.holder = holder
    this.clearGrace()
    if (this.notifiedUnavailable) {
      this.notifiedUnavailable = false
      this.notify('normal', `Alerts are provided by plugin ${pluginId}`)
    }
    debug(`Registered alerts provider ${pluginId}`)
    const handovers: Promise<void>[] = []
    for (const listener of this.providerListeners) {
      const handover = listener(pluginId)
      if (handover) {
        handovers.push(handover)
      }
    }
    // Announced once the provider's active set is out, and never before the
    // plugin's registration call returns: a plugin raising as it hears the
    // news would otherwise reach a provider that cannot publish yet. Compared
    // by registration, not provider, since a plugin may register the same
    // provider again while this handover is still running.
    void Promise.all(handovers).finally(() => {
      if (this.holder === holder) {
        this.emitProviderState()
      }
    })
  }

  /** Empty the slot if `pluginId` holds it; otherwise do nothing. */
  unregister(pluginId: string): void {
    if (this.holder?.pluginId !== pluginId) {
      return
    }
    this.holder = null
    this.armGrace()
    debug(`Unregistered alerts provider ${pluginId}`)
    for (const listener of this.providerListeners) {
      listener(null)
    }
    this.emitProviderState()
  }

  /**
   * An alert's new value from the provider, for the listeners that publish
   * it.
   *
   * @throws {Error} when `pluginId` does not hold the slot, so only the
   * provider speaks for alert state.
   */
  providerUpdate(pluginId: string, alert: Alert): void {
    if (this.holder?.pluginId !== pluginId) {
      throw new Error(
        `Plugin ${pluginId} is not the registered alerts provider`
      )
    }
    for (const listener of this.updateListeners) {
      listener(alert)
    }
  }

  /** @returns a function that removes the listener. */
  onUpdate(listener: AlertUpdateListener): () => void {
    this.updateListeners.add(listener)
    return () => {
      this.updateListeners.delete(listener)
    }
  }

  /** @returns a function that removes the listener. */
  onProviderChange(listener: ProviderChangeListener): () => void {
    this.providerListeners.add(listener)
    return () => {
      this.providerListeners.delete(listener)
    }
  }

  hasProvider(): boolean {
    return this.holder !== null
  }

  /**
   * The registered provider, for server surfaces that validate and
   * normalize their input themselves.
   */
  currentProvider(): AlertsProvider | null {
    return this.holder?.provider ?? null
  }

  /** Record an alert delta dropped because no provider could take it. */
  countDroppedWhileUnavailable(): void {
    this.droppedWhileUnavailable++
  }

  status(): AlertsStatus {
    const store = this.holder?.provider.status?.()
    return store === undefined
      ? {
          provider: this.holder?.pluginId ?? null,
          droppedWhileUnavailable: this.droppedWhileUnavailable
        }
      : {
          provider: this.holder?.pluginId ?? null,
          store,
          droppedWhileUnavailable: this.droppedWhileUnavailable
        }
  }

  /**
   * The alerts API acting as `actor`. The actor is read on every mutation,
   * so a caller whose identity is settled later can still be handed the API
   * early.
   */
  api(actor: () => AlertActor): AlertsApi {
    const selfContext = () => this.app.selfContext
    const provider = () => this.requireProvider()

    return {
      raise: async (request: RaiseAlertRequest): Promise<Alert> => {
        const checked = valid(RaiseAlertRequestSchema, request, 'raise request')
        checkAlertPathSegments(checked.path)
        checkAlertDataSize(checked.data)
        return provider().raise(
          {
            ...checked,
            context: canonicalContext(checked.context, selfContext())
          },
          actor()
        )
      },

      acknowledge: async (
        alertId: string,
        options: AcknowledgeAlertOptions = {}
      ): Promise<TransitionResult> => {
        valid(AlertIdSchema, alertId, 'alert id')
        valid(AcknowledgeAlertRequestSchema, options, 'acknowledge options')
        return provider().acknowledge(alertId, options, actor())
      },

      silence: async (
        alertId: string,
        durationSeconds?: number
      ): Promise<Alert> => {
        valid(AlertIdSchema, alertId, 'alert id')
        if (durationSeconds !== undefined) {
          valid(
            SilenceAlertRequestSchema,
            { duration: durationSeconds },
            'silence request'
          )
        }
        return provider().silence(alertId, durationSeconds, actor())
      },

      silenceAll: async (): Promise<void> => provider().silenceAll(actor()),

      escalate: async (
        alertId: string,
        priority: AlertPriority
      ): Promise<Alert> => {
        valid(AlertIdSchema, alertId, 'alert id')
        valid(AlertPrioritySchema, priority, 'priority')
        return provider().escalate(alertId, priority, actor())
      },

      clearCondition: async (alertId: string): Promise<TransitionResult> => {
        valid(AlertIdSchema, alertId, 'alert id')
        return provider().clearCondition(alertId, actor())
      },

      list: (filter?: AlertFilter): Alert[] => {
        if (filter !== undefined) {
          valid(AlertFilterSchema, filter, 'alert filter')
        }
        return sortForDisplay(provider().list(filter))
      },

      get: (alertId: string): Alert | null => {
        valid(AlertIdSchema, alertId, 'alert id')
        return provider().get(alertId)
      },

      getByPath: (path: Path, context?: Context): Alert | null => {
        valid(AlertPathSchema, path, 'alert path')
        if (context !== undefined) {
          valid(AlertContextSchema, context, 'context')
        }
        return provider().getByPath(
          path,
          canonicalContext(context, selfContext())
        )
      },

      history: async (
        query: AlertHistoryQuery = {}
      ): Promise<AlertHistoryPage> => {
        const checked = valid(AlertHistoryQuerySchema, query, 'history query')
        const normalized: AlertHistoryQuery = { ...checked }
        if (checked.from !== undefined) {
          normalized.from = validInstant(checked.from, 'from')
        }
        if (checked.to !== undefined) {
          normalized.to = validInstant(checked.to, 'to')
        }
        if (checked.context !== undefined) {
          normalized.context = canonicalContext(checked.context, selfContext())
        }
        return provider().history(normalized)
      }
    }
  }

  /** Cancel the pending grace timer; for shutdown and tests. */
  stop(): void {
    this.clearGrace()
  }

  private requireProvider(): AlertsProvider {
    if (!this.holder) {
      throw new AlertsProviderUnavailableError()
    }
    return this.holder.provider
  }

  private emitProviderState(): void {
    this.app.emit('serverevent', {
      type: ALERTS_PROVIDER_EVENT,
      data: { provider: this.holder?.pluginId ?? null }
    })
  }

  private armGrace(): void {
    if (this.graceTimer) {
      return
    }
    this.graceTimer = setTimeout(() => {
      this.graceTimer = null
      if (this.holder || this.notifiedUnavailable) {
        return
      }
      this.notifiedUnavailable = true
      this.notify(
        'warn',
        new AlertsProviderUnavailableError().message +
          '. Alerts cannot be raised or acknowledged.'
      )
    }, this.graceMs)
    this.graceTimer.unref?.()
  }

  private clearGrace(): void {
    if (this.graceTimer) {
      clearTimeout(this.graceTimer)
      this.graceTimer = null
    }
  }

  private notify(state: 'normal' | 'warn', message: string): void {
    this.app.handleMessage(ALERTS_API_SOURCE, {
      updates: [
        {
          values: [
            {
              path: ALERTS_PROVIDER_NOTIFICATION_PATH,
              value: { state, method: [], message }
            }
          ]
        }
      ]
    })
  }
}
