import type {
  AcknowledgeAlertOptions,
  Alert,
  AlertFilter,
  AlertHistoryPage,
  AlertHistoryQuery,
  AlertPriority,
  RaiseAlertRequest,
  TransitionResult
} from './alertsapi'
import type { AlertsProviderStatus } from './typebox/alerts-schemas'
import type { Context, Path, SourceRef } from '.'

export type { AlertsProviderStatus } from './typebox/alerts-schemas'

/**
 * Who performs an alert operation, as the server resolved it.
 *
 * @category Alerts API
 */
export interface AlertActor {
  /**
   * Source label: the calling plugin's id, the REST API's own label, or the
   * `$source` of the delta that carried the alert.
   */
  $source: SourceRef
  /** Authenticated user or plugin id for the audit trail, when known. */
  userId?: string
}

/**
 * The implementation behind the alerts API: lifecycle, timers and
 * persistence.
 *
 * Each method is the {@link AlertsApi} method of the same name plus the
 * {@link AlertActor} the server resolved for the call, so a provider records
 * who acted without trusting the caller to say. The server validates every
 * request against the alert schemas and normalizes the vessel context before
 * calling, so the same vessel always arrives under the same context and the
 * provider can trust its input.
 *
 * Apply calls in the order they arrive: a call sees the effect of every call
 * made before it, even one whose promise has not settled. The server hands a
 * source's alert deltas over without waiting for earlier ones to persist, so
 * a clear can arrive while the raise before it is still being written.
 *
 * Throw the alerts errors from this module; the server maps them to
 * responses by their `code`.
 *
 * @category Alerts API
 */
export interface AlertsProvider {
  /** The new or updated alert. Its `$source` is `actor.$source`. */
  raise(request: RaiseAlertRequest, actor: AlertActor): Promise<Alert>

  /**
   * @throws {AlertOccurrenceMismatchError} when `options.occurrence` is given
   * and is not the alert's current occurrence.
   */
  acknowledge(
    alertId: string,
    options: AcknowledgeAlertOptions,
    actor: AlertActor
  ): Promise<TransitionResult>

  silence(
    alertId: string,
    durationSeconds: number | undefined,
    actor: AlertActor
  ): Promise<Alert>

  /**
   * Silence every alert waiting for acknowledgment that is not already
   * silenced, each for its maximum duration.
   */
  silenceAll(actor: AlertActor): Promise<void>

  escalate(
    alertId: string,
    priority: AlertPriority,
    actor: AlertActor
  ): Promise<Alert>

  clearCondition(alertId: string, actor: AlertActor): Promise<TransitionResult>

  /**
   * Synchronous because the server reads the active set on the delta path;
   * a provider keeps it in memory.
   */
  list(filter?: AlertFilter): Alert[]

  get(alertId: string): Alert | null

  getByPath(path: Path, context?: Context): Alert | null

  history(query: AlertHistoryQuery): Promise<AlertHistoryPage>

  /** Health of the provider's store, reported by `GET /alerts/status`. */
  status?(): AlertsProviderStatus
}

/**
 * @hidden visible through ServerAPI
 */
export interface AlertsProviderRegistry {
  /**
   * Register the alerts provider. The server holds at most one: register
   * only once the active set is restored, and enable only one provider
   * plugin.
   *
   * Registering again from the same plugin replaces its provider. The
   * provider is unregistered automatically when the plugin stops.
   *
   * @throws {AlertsProviderAlreadyRegisteredError} when another plugin's
   * provider holds the slot.
   *
   * @category Alerts API
   */
  registerAlertsProvider(provider: AlertsProvider): void

  /** @category Alerts API */
  unregisterAlertsProvider(): void

  /**
   * Publish an alert's new value to the data model and its subscribers.
   *
   * Call it after every change, including the terminal value of an alert
   * leaving the active set: state `normal` with its `clearReason`.
   *
   * @category Alerts API
   */
  alertsUpdate(alert: Alert): void
}

/**
 * Whether the value implements {@link AlertsProvider}.
 *
 * @category Alerts API
 */
export function isAlertsProvider(obj: unknown): obj is AlertsProvider {
  if (typeof obj !== 'object' || obj === null) {
    return false
  }
  const provider = obj as AlertsProvider
  return (
    typeof provider.raise === 'function' &&
    typeof provider.acknowledge === 'function' &&
    typeof provider.silence === 'function' &&
    typeof provider.silenceAll === 'function' &&
    typeof provider.escalate === 'function' &&
    typeof provider.clearCondition === 'function' &&
    typeof provider.list === 'function' &&
    typeof provider.get === 'function' &&
    typeof provider.getByPath === 'function' &&
    typeof provider.history === 'function' &&
    (provider.status === undefined || typeof provider.status === 'function')
  )
}

/**
 * The stable code of every alerts error.
 *
 * @category Alerts API
 */
export const ALERTS_ERROR_CODES = Object.freeze([
  'ALERT_NOT_FOUND',
  'INVALID_ESCALATION',
  'INVALID_SILENCE_DURATION',
  'ALERT_LIMIT_REACHED',
  'INVALID_HISTORY_CURSOR',
  'INVALID_ALERT_PATH',
  'INVALID_ALERT_PRIORITY',
  'INVALID_ALERT_DESCRIPTION',
  'ALERT_OCCURRENCE_MISMATCH',
  'ALERTS_PROVIDER_UNAVAILABLE',
  'ALERTS_PROVIDER_ALREADY_REGISTERED',
  'INVALID_ALERT_REQUEST'
] as const)

/** @category Alerts API */
export type AlertsErrorCode = (typeof ALERTS_ERROR_CODES)[number]

const KNOWN_CODES: ReadonlySet<string> = new Set(ALERTS_ERROR_CODES)

/**
 * An alerts error from any copy of `@signalk/server-api`.
 *
 * @category Alerts API
 */
export interface AlertsErrorLike<C extends AlertsErrorCode = AlertsErrorCode> {
  readonly code: C
  readonly message: string
}

/**
 * Whether the value is an alerts error, optionally one with the given code.
 *
 * A plugin resolving `@signalk/server-api` gets its own copy of the error
 * classes, so `instanceof` against the server's copy fails; the code survives
 * that.
 *
 * @category Alerts API
 */
export function isAlertsError<C extends AlertsErrorCode = AlertsErrorCode>(
  error: unknown,
  code?: C
): error is AlertsErrorLike<C> {
  if (typeof error !== 'object' || error === null) {
    return false
  }
  const candidate = error as { code?: unknown; message?: unknown }
  return (
    typeof candidate.message === 'string' &&
    typeof candidate.code === 'string' &&
    KNOWN_CODES.has(candidate.code) &&
    (code === undefined || candidate.code === code)
  )
}

/**
 * Base of the alerts errors. Recognise them with {@link isAlertsError}, not
 * `instanceof`.
 *
 * @category Alerts API
 */
export abstract class AlertsError extends Error {
  abstract readonly code: AlertsErrorCode
}

/**
 * No alert with the given id is in the active set.
 *
 * @category Alerts API
 */
export class AlertNotFoundError extends AlertsError {
  readonly code = 'ALERT_NOT_FOUND'
  constructor(alertId: string) {
    super(`Alert not found: ${alertId}`)
    this.name = 'AlertNotFoundError'
  }
}

/**
 * The requested priority is not above the alert's current one.
 *
 * @category Alerts API
 */
export class InvalidEscalationError extends AlertsError {
  readonly code = 'INVALID_ESCALATION'
  constructor(from: AlertPriority, to: AlertPriority) {
    super(`Cannot escalate from ${from} to ${to}: new priority must be higher`)
    this.name = 'InvalidEscalationError'
  }
}

/**
 * The requested silence duration is not a positive number of seconds.
 *
 * @category Alerts API
 */
export class InvalidSilenceDurationError extends AlertsError {
  readonly code = 'INVALID_SILENCE_DURATION'
  constructor() {
    super('Silence duration must be a positive number of seconds')
    this.name = 'InvalidSilenceDurationError'
  }
}

/**
 * The active set is full, so no further alert can be raised.
 *
 * @category Alerts API
 */
export class AlertLimitReachedError extends AlertsError {
  readonly code = 'ALERT_LIMIT_REACHED'
  constructor(limit: number) {
    super(
      `The active alert limit of ${String(limit)} is reached. ` +
        'Resolve alerts before raising new ones.'
    )
    this.name = 'AlertLimitReachedError'
  }
}

/**
 * A history cursor was not one the audit trail issued.
 *
 * @category Alerts API
 */
export class InvalidHistoryCursorError extends AlertsError {
  readonly code = 'INVALID_HISTORY_CURSOR'
  constructor() {
    super('The history cursor is not valid; take it from a previous page')
    this.name = 'InvalidHistoryCursorError'
  }
}

/**
 * The path that identifies an alert is not usable as one.
 *
 * @category Alerts API
 */
export class InvalidAlertPathError extends AlertsError {
  readonly code = 'INVALID_ALERT_PATH'
  constructor(reason: string) {
    super(`Invalid alert path: ${reason}.`)
    this.name = 'InvalidAlertPathError'
  }
}

/**
 * The requested priority is not one the API knows.
 *
 * @category Alerts API
 */
export class InvalidAlertPriorityError extends AlertsError {
  readonly code = 'INVALID_ALERT_PRIORITY'
  constructor(priority: string) {
    super(`Invalid alert priority: ${priority}.`)
    this.name = 'InvalidAlertPriorityError'
  }
}

/**
 * A descriptive field is malformed or larger than the API carries.
 *
 * @category Alerts API
 */
export class InvalidAlertDescriptionError extends AlertsError {
  readonly code = 'INVALID_ALERT_DESCRIPTION'
  constructor(reason: string) {
    super(`Invalid alert description: ${reason}.`)
    this.name = 'InvalidAlertDescriptionError'
  }
}

/**
 * An acknowledgment named an occurrence the alert has moved past.
 *
 * @category Alerts API
 */
export class AlertOccurrenceMismatchError extends AlertsError {
  readonly code = 'ALERT_OCCURRENCE_MISMATCH'
  constructor(alertId: string, expected: number, current: number) {
    super(
      `Alert ${alertId} is at occurrence ${String(current)}, ` +
        `not ${String(expected)}; review it before acknowledging`
    )
    this.name = 'AlertOccurrenceMismatchError'
  }
}

/**
 * No alerts provider is registered, so the operation cannot run.
 *
 * @category Alerts API
 */
export class AlertsProviderUnavailableError extends AlertsError {
  readonly code = 'ALERTS_PROVIDER_UNAVAILABLE'
  constructor() {
    super(
      'No alerts provider is registered; enable an alerts provider plugin ' +
        'such as @signalk/alerts-provider'
    )
    this.name = 'AlertsProviderUnavailableError'
  }
}

/**
 * Another plugin's provider holds the one alerts provider slot.
 *
 * @category Alerts API
 */
export class AlertsProviderAlreadyRegisteredError extends AlertsError {
  readonly code = 'ALERTS_PROVIDER_ALREADY_REGISTERED'
  constructor(holderPluginId: string) {
    super(
      `The alerts provider of plugin ${holderPluginId} is already ` +
        'registered; enable only one alerts provider plugin'
    )
    this.name = 'AlertsProviderAlreadyRegisteredError'
  }
}

/**
 * A request does not match the alerts API schema for it. The message names
 * the first field that does not.
 *
 * @category Alerts API
 */
export class InvalidAlertRequestError extends AlertsError {
  readonly code = 'INVALID_ALERT_REQUEST'
  constructor(reason: string) {
    super(reason)
    this.name = 'InvalidAlertRequestError'
  }
}
