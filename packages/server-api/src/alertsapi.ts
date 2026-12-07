import type {
  AcknowledgeAlertRequest,
  Alert,
  AlertFilter,
  AlertHistoryQuery,
  AlertPriority,
  HistoryQueryResult,
  RaiseAlertRequest,
  TransitionResult
} from './typebox/alerts-schemas'
import type { Context, Path } from '.'

export type {
  Alert,
  AlertClearReason,
  AlertFilter,
  AlertHistoryQuery,
  AlertPriority,
  AlertState,
  AlertsProviderEventData,
  HistoryEventType as AlertHistoryEventType,
  RaiseAlertRequest,
  TransitionResult,
  HistoryEntry as AlertHistoryEntry
} from './typebox/alerts-schemas'
export {
  ALERT_PRIORITIES,
  ALERT_STATES,
  HISTORY_EVENT_TYPES as ALERT_HISTORY_EVENT_TYPES
} from './typebox/alerts-schemas'

/**
 * One page of the audit trail, newest first.
 *
 * @category Alerts API
 */
export type AlertHistoryPage = HistoryQueryResult

/**
 * Options for acknowledging an alert.
 *
 * @category Alerts API
 */
export type AcknowledgeAlertOptions = AcknowledgeAlertRequest

/**
 * Plugin interface to the alerts subsystem.
 *
 * The server owns alert lifecycle: a plugin describes a condition and the
 * server decides what state the alert is in. Raising an alert on a path that
 * already has one updates that alert rather than creating a second.
 *
 * The lifecycle runs in an alerts provider plugin. While none is registered,
 * every method throws or rejects with {@link AlertsProviderUnavailableError},
 * so "no provider" is never mistaken for "no alerts".
 *
 * Plugins start in no fixed order. A plugin that reads alerts at startup and
 * gets {@link AlertsProviderUnavailableError} waits for the provider by
 * listening for the `ALERTSPROVIDER` server event, whose data is an
 * {@link AlertsProviderEventData}. The app object a plugin receives has
 * `on` at runtime, but `ServerAPI` does not declare it, so both the app and
 * the event's data need the casts shown here:
 *
 * ```typescript
 * import type { EventEmitter } from 'events'
 * import type { AlertsProviderEventData } from '@signalk/server-api'
 *
 * const events = app as unknown as Pick<EventEmitter, 'on'>
 * events.on('serverevent', (event: { type: string; data: unknown }) => {
 *   if (event.type !== 'ALERTSPROVIDER') return
 *   const { provider } = event.data as AlertsProviderEventData
 *   if (provider !== null) {
 *     showAlerts(app.alerts.list())
 *   }
 * })
 * ```
 *
 * The server sends the same event to WebSocket clients that connect with
 * `serverevents=all`, starting with the current state.
 *
 * @category Alerts API
 */
export interface AlertsApi {
  /**
   * Raise an alert, or update the alert already on that path.
   *
   * Repeat the raise while the condition is active, well within the
   * provider's configured source timeout, and stop once `clearCondition`
   * reports that it ended. The repeat is the plugin's heartbeat: a raise at
   * the alert's priority or below keeps the alert live without re-alerting,
   * even when its message changes, and an alert not repeated within the
   * source timeout is marked stale. Raise the priority to make an
   * active alert demand attention again. A `latching` raise reports a
   * momentary event instead: send it once per occurrence, and never repeat or
   * clear it.
   *
   * Plugins start in no fixed order, so a raise from a plugin's own `start()`
   * can reject with {@link AlertsProviderUnavailableError} before the
   * provider has registered. Raise again later; the regular repeat does this
   * for a condition that persists.
   *
   * @example
   * ```typescript
   * await app.alerts.raise({
   *   path: 'propulsion.port.oilPressureLow',
   *   priority: 'alarm',
   *   message: 'Oil pressure low'
   * })
   * ```
   */
  raise(request: RaiseAlertRequest): Promise<Alert>

  /**
   * Acknowledge an alert.
   *
   * The audit trail records the plugin as the actor; a plugin cannot
   * acknowledge on behalf of a name it chooses. Pass the `occurrence` the
   * acknowledgment refers to so that a newer occurrence on the same path is
   * not acknowledged unseen.
   */
  acknowledge(
    alertId: string,
    options?: AcknowledgeAlertOptions
  ): Promise<TransitionResult>

  /**
   * Silence an alert for `durationSeconds`, or for the configured maximum.
   * The maximum is shorter for an emergency.
   */
  silence(alertId: string, durationSeconds?: number): Promise<Alert>

  /**
   * Silence every alert waiting for acknowledgment that is not already
   * silenced, each for its maximum duration.
   */
  silenceAll(): Promise<void>

  /** Raise an alert to a higher priority. */
  escalate(alertId: string, priority: AlertPriority): Promise<Alert>

  /**
   * Report that the condition ended. Whether the alert resolves or waits for
   * acknowledgment depends on its priority and whether it latches.
   */
  clearCondition(alertId: string): Promise<TransitionResult>

  /**
   * The active alerts, optionally filtered, in the order an operator reads
   * them: emergencies first, then unacknowledged, most urgent and most
   * recent first.
   *
   * @throws {AlertsProviderUnavailableError} while no provider is
   * registered.
   */
  list(filter?: AlertFilter): Alert[]

  /**
   * One active alert, or null.
   *
   * @throws {AlertsProviderUnavailableError} while no provider is
   * registered.
   */
  get(alertId: string): Alert | null

  /**
   * The active alert on a path, or null.
   *
   * @throws {AlertsProviderUnavailableError} while no provider is
   * registered.
   */
  getByPath(path: Path, context?: Context): Alert | null

  /**
   * The audit trail, newest first. Rejects with
   * {@link AlertsProviderUnavailableError} while no provider is registered.
   */
  history(query?: AlertHistoryQuery): Promise<AlertHistoryPage>
}

/** @category Alerts API */
export interface WithAlertsApi {
  alerts: AlertsApi
}
