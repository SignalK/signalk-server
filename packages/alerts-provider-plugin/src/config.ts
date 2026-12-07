/**
 * The plugin's configuration: its schema, which the server's plugin
 * configuration screen renders, and the defaults an unconfigured install
 * runs with.
 */

import { Type, type Static } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'

/**
 * The numbers are the alerts proposal's: escalate an unacknowledged warning
 * after five minutes, silence for two minutes, thirty seconds for an
 * emergency.
 */
const DEFAULT_ESCALATION_TIMEOUT_SECONDS = 300
const DEFAULT_MAX_SILENCE_SECONDS = 120
const DEFAULT_EMERGENCY_MAX_SILENCE_SECONDS = 30

/** Unbounded is the wrong default on a device whose root filesystem is an SD card. */
const DEFAULT_RETENTION_DAYS = 90

/**
 * High enough that no plausible vessel reaches it, low enough that a device
 * raising a fresh alert per delta cannot exhaust memory.
 */
const DEFAULT_MAX_ACTIVE_ALERTS = 1000

/**
 * How long a source may go without repeating an active alert before the alert
 * is marked stale. A stale alert stays visible and actionable: silence is not
 * evidence that the condition resolved.
 */
const DEFAULT_SOURCE_TIMEOUT_SECONDS = 60

/**
 * The longest whole number of seconds a timer can wait: setTimeout fires
 * after 1 ms when given more than 2^31 - 1 ms.
 */
const MAX_TIMER_SECONDS = Math.floor((2 ** 31 - 1) / 1000)

export const AlertsProviderConfigSchema = Type.Object({
  escalation: Type.Object(
    {
      enabled: Type.Boolean({
        title: 'Escalate unacknowledged warnings to alarms',
        default: true
      }),
      timeoutSeconds: Type.Number({
        title: 'Seconds before a warning escalates',
        minimum: 0,
        maximum: MAX_TIMER_SECONDS,
        default: DEFAULT_ESCALATION_TIMEOUT_SECONDS
      })
    },
    { title: 'Escalation', default: {} }
  ),
  silencing: Type.Object(
    {
      defaultMaxSilenceSeconds: Type.Number({
        title: 'Longest silence, in seconds',
        exclusiveMinimum: 0,
        maximum: MAX_TIMER_SECONDS,
        default: DEFAULT_MAX_SILENCE_SECONDS
      }),
      emergencyMaxSilenceSeconds: Type.Number({
        title: 'Longest silence of an emergency, in seconds',
        exclusiveMinimum: 0,
        maximum: MAX_TIMER_SECONDS,
        default: DEFAULT_EMERGENCY_MAX_SILENCE_SECONDS
      })
    },
    { title: 'Silencing', default: {} }
  ),
  retentionDays: Type.Integer({
    title: 'Days to keep the alert history',
    minimum: 1,
    default: DEFAULT_RETENTION_DAYS
  }),
  maxActiveAlerts: Type.Integer({
    title: 'Most alerts active at once',
    minimum: 1,
    default: DEFAULT_MAX_ACTIVE_ALERTS
  }),
  sourceTimeoutSeconds: Type.Number({
    title: 'Seconds without a repeat before an alert is stale',
    exclusiveMinimum: 0,
    maximum: MAX_TIMER_SECONDS,
    default: DEFAULT_SOURCE_TIMEOUT_SECONDS
  })
})

export type AlertManagerConfig = Static<typeof AlertsProviderConfigSchema>

/**
 * Fill in the defaults and check the result against the schema.
 *
 * The configuration screen validates what it saves, but a hand-edited file or
 * an install that never saved anything reaches the plugin as is.
 *
 * @throws {Error} naming the first setting that does not fit the schema
 */
export function parseConfig(options: unknown): AlertManagerConfig {
  const config = Value.Default(
    AlertsProviderConfigSchema,
    Value.Clone(options ?? {})
  )
  if (Value.Check(AlertsProviderConfigSchema, config)) {
    return config
  }
  const first = Value.Errors(AlertsProviderConfigSchema, config).First()
  throw new Error(
    `Invalid configuration at ${first?.path || '/'}: ${first?.message ?? 'does not match the schema'}`
  )
}
