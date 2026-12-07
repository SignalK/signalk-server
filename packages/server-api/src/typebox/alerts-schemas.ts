/**
 * TypeBox Schema Definitions for the Signal K Alerts API
 *
 * These are the only definition of the alert shapes: the plugin and provider
 * types are derived from them, the server validates every ingress surface
 * against them, and the OpenAPI document renders them.
 */

import { Type, type Static } from '@sinclair/typebox'
import { IsoTimeSchema } from './shared-schemas'

/** Longest alert message, in characters. */
export const MAX_ALERT_MESSAGE_LENGTH = 1000

/** Longest alert group, in characters. */
export const MAX_ALERT_GROUP_LENGTH = 100

/** Most data paths one alert may refer to. */
export const MAX_ALERT_REFERENCES = 50

/** Longest alert path, in characters. */
export const MAX_ALERT_PATH_LENGTH = 255

/**
 * Longest alert context, in characters. A vessel context such as
 * `vessels.urn:mrn:signalk:uuid:<uuid>` is well under it.
 */
export const MAX_ALERT_CONTEXT_LENGTH = 255

/**
 * Largest `data` an alert may carry, in bytes of its JSON serialization.
 *
 * JSON Schema cannot express a serialized size, so the server checks this
 * after the schema check.
 */
export const MAX_ALERT_DATA_BYTES = 4096

/**
 * Grammar of an alert path: dot-separated segments of letters, digits,
 * underscores and hyphens. The server additionally refuses segments that
 * would reach an object prototype (`__proto__`, `constructor`, `prototype`).
 */
export const AlertPathPattern = '^[A-Za-z0-9_-]+(\\.[A-Za-z0-9_-]+)*$'

export const AlertPrioritySchema = Type.Union(
  [
    Type.Literal('emergency'),
    Type.Literal('alarm'),
    Type.Literal('warning'),
    Type.Literal('caution')
  ],
  {
    $id: 'AlertPriority',
    description:
      'Urgency of the condition, from an emergency down to a caution.'
  }
)

export const AlertStateSchema = Type.Union(
  [
    Type.Literal('normal'),
    Type.Literal('unacknowledged'),
    Type.Literal('acknowledged'),
    Type.Literal('rtn-unacknowledged')
  ],
  {
    $id: 'AlertState',
    description:
      'Lifecycle state. `rtn-unacknowledged` is a condition that ended ' +
      'before anyone acknowledged it.'
  }
)

export const AlertClearReasonSchema = Type.Union(
  [
    Type.Literal('condition'),
    Type.Literal('acknowledged'),
    Type.Literal('displaced')
  ],
  {
    $id: 'AlertClearReason',
    description:
      'Why a resolved alert left the active set, on its terminal value ' +
      'only: its condition ended, an operator acknowledged it after the ' +
      'condition ended, or a more urgent alert displaced it from a full ' +
      'active set. A displaced alert may still have its condition present.'
  }
)

export const HistoryEventTypeSchema = Type.Union(
  [
    Type.Literal('raise'),
    Type.Literal('acknowledge'),
    Type.Literal('silence'),
    Type.Literal('unsilence'),
    Type.Literal('clear'),
    Type.Literal('escalate'),
    Type.Literal('gap')
  ],
  {
    $id: 'HistoryEventType',
    description:
      'What happened to an alert. A `gap` records in `details.lost` how ' +
      'many entries were lost while the store could not be written, ' +
      'against the alert and time of the earliest of them.'
  }
)

export const AlertPathSchema = Type.String({
  description:
    'The condition this alert names, and its identity. One active alert ' +
    'per path and context.',
  maxLength: MAX_ALERT_PATH_LENGTH,
  pattern: AlertPathPattern,
  examples: ['propulsion.port.oilPressureLow']
})

export const AlertContextSchema = Type.String({
  description:
    'A Signal K context, such as a vessel: a type and an identity, ' +
    'separated by a dot.',
  maxLength: MAX_ALERT_CONTEXT_LENGTH,
  // The data model stores only contexts with an identity segment, and some
  // node:sqlite releases cut a stored string at its first NUL.
  pattern: '^[^.\\u0000]+\\.[^\\u0000]+$',
  examples: ['vessels.urn:mrn:imo:mmsi:230099999']
})

const AlertMessageSchema = Type.String({
  minLength: 1,
  maxLength: MAX_ALERT_MESSAGE_LENGTH
})

const AlertGroupSchema = Type.String({
  maxLength: MAX_ALERT_GROUP_LENGTH,
  description:
    'Free-text grouping for display, such as `engine`; not the IEC alert ' +
    'category.'
})

const AlertReferencesSchema = Type.Array(AlertPathSchema, {
  maxItems: MAX_ALERT_REFERENCES,
  description:
    'Data paths the condition concerns. Informational, never identity.'
})

const AlertDataSchema = Type.Record(Type.String(), Type.Unknown(), {
  description: `Additional detail; at most ${String(MAX_ALERT_DATA_BYTES)} bytes as JSON.`
})

const AlertOccurrenceSchema = Type.Integer({
  minimum: 1,
  description:
    'Which occurrence of the condition on this path the alert reports, ' +
    'counting from 1. A new occurrence replacing the alert increments it.'
})

export const AlertSchema = Type.Object(
  {
    id: Type.String(),
    path: AlertPathSchema,
    references: Type.Optional(AlertReferencesSchema),
    $source: Type.String(),
    source: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    priority: AlertPrioritySchema,
    state: AlertStateSchema,
    occurrence: AlertOccurrenceSchema,
    condition: Type.Boolean({
      description: 'Whether the underlying condition is still present.'
    }),
    latching: Type.Boolean({
      description:
        'A latched alert is held until acknowledged, even once the ' +
        'condition ends.'
    }),
    silenced: Type.Boolean(),
    silencedUntil: Type.Optional(IsoTimeSchema),
    message: AlertMessageSchema,
    group: Type.Optional(AlertGroupSchema),
    data: Type.Optional(AlertDataSchema),
    raisedAt: IsoTimeSchema,
    stateChangedAt: IsoTimeSchema,
    acknowledgedAt: Type.Optional(IsoTimeSchema),
    acknowledgedBy: Type.Optional(Type.String()),
    clearedAt: Type.Optional(IsoTimeSchema),
    clearReason: Type.Optional(AlertClearReasonSchema),
    sourceOnline: Type.Boolean(),
    lastSourceUpdate: IsoTimeSchema,
    stale: Type.Boolean({
      description:
        'The source stopped reporting. A stale alert stays visible and ' +
        'actionable.'
    }),
    context: Type.Optional(AlertContextSchema)
  },
  { $id: 'Alert', description: 'An alert and its lifecycle state.' }
)

export const RaiseAlertRequestSchema = Type.Object(
  {
    path: AlertPathSchema,
    priority: AlertPrioritySchema,
    message: AlertMessageSchema,
    references: Type.Optional(AlertReferencesSchema),
    context: Type.Optional(AlertContextSchema),
    group: Type.Optional(AlertGroupSchema),
    latching: Type.Optional(Type.Boolean()),
    data: Type.Optional(AlertDataSchema)
  },
  { $id: 'RaiseAlertRequest', description: 'What it takes to raise an alert.' }
)

export const AcknowledgeAlertRequestSchema = Type.Object(
  {
    occurrence: Type.Optional(
      Type.Integer({
        minimum: 1,
        description:
          'The occurrence the operator saw. When given and the alert has ' +
          'moved on to a newer occurrence, the acknowledgment is refused ' +
          'instead of acknowledging something the operator has not seen.'
      })
    )
  },
  { $id: 'AcknowledgeAlertRequest' }
)

export const SilenceAlertRequestSchema = Type.Object(
  {
    duration: Type.Optional(
      Type.Number({
        exclusiveMinimum: 0,
        description:
          'Seconds to silence for; the configured maximum when omitted or ' +
          'longer than it.'
      })
    )
  },
  { $id: 'SilenceAlertRequest' }
)

export const EscalateAlertRequestSchema = Type.Object(
  { priority: AlertPrioritySchema },
  { $id: 'EscalateAlertRequest' }
)

export const AlertConditionRequestSchema = Type.Object(
  {
    active: Type.Boolean({
      description: 'Whether the condition is present; false clears it.'
    })
  },
  { $id: 'AlertConditionRequest' }
)

const oneOrMany = <T extends Parameters<typeof Type.Array>[0]>(schema: T) =>
  Type.Union([schema, Type.Array(schema)])

export const AlertFilterSchema = Type.Object(
  {
    state: Type.Optional(oneOrMany(AlertStateSchema)),
    priority: Type.Optional(oneOrMany(AlertPrioritySchema)),
    group: Type.Optional(Type.String()),
    stale: Type.Optional(Type.Boolean())
  },
  { $id: 'AlertFilter', description: 'Which active alerts to list.' }
)

export const AlertHistoryQuerySchema = Type.Object(
  {
    from: Type.Optional(
      Type.String({
        description: 'Earliest entry to return; any ISO 8601 instant.'
      })
    ),
    to: Type.Optional(
      Type.String({
        description: 'Latest entry to return; any ISO 8601 instant.'
      })
    ),
    alertId: Type.Optional(Type.String()),
    path: Type.Optional(AlertPathSchema),
    context: Type.Optional(AlertContextSchema),
    eventType: Type.Optional(oneOrMany(HistoryEventTypeSchema)),
    limit: Type.Optional(
      Type.Integer({
        minimum: 0,
        description:
          "Most entries to return, capped by the provider's own page size."
      })
    ),
    before: Type.Optional(
      Type.String({
        description:
          'Only entries older than this cursor, the `next` of the previous ' +
          'page.'
      })
    )
  },
  { $id: 'AlertHistoryQuery', description: 'A query against the audit trail.' }
)

export const TransitionResultSchema = Type.Object(
  {
    alert: Type.Union([AlertSchema, Type.Null()], {
      description: 'The alert after the transition, or null once it resolved.'
    }),
    cleared: Type.Boolean({
      description: 'Whether the alert left the active set.'
    }),
    previousState: AlertStateSchema
  },
  {
    $id: 'TransitionResult',
    description: 'The outcome of a transition.',
    required: ['alert', 'cleared', 'previousState']
  }
)

export const HistoryEntrySchema = Type.Object(
  {
    id: Type.String(),
    alertId: Type.String(),
    path: AlertPathSchema,
    context: Type.Optional(AlertContextSchema),
    priority: AlertPrioritySchema,
    message: AlertMessageSchema,
    $source: Type.String(),
    eventType: HistoryEventTypeSchema,
    timestamp: IsoTimeSchema,
    userId: Type.Optional(Type.String()),
    previousState: Type.Optional(AlertStateSchema),
    newState: Type.Optional(AlertStateSchema),
    previousPriority: Type.Optional(AlertPrioritySchema),
    newPriority: Type.Optional(AlertPrioritySchema),
    details: Type.Optional(Type.Record(Type.String(), Type.Unknown()))
  },
  { $id: 'HistoryEntry', description: 'One entry in the audit trail.' }
)

export const HistoryQueryResultSchema = Type.Object(
  {
    entries: Type.Array(HistoryEntrySchema),
    next: Type.Optional(
      Type.String({
        description:
          'Pass as `before` to read the next, older page. Absent on the last page.'
      })
    )
  },
  { $id: 'HistoryQueryResult' }
)

export const AlertsProviderStatusSchema = Type.Object(
  {
    degraded: Type.Boolean({
      description:
        'True when a write failed. Alerts are still raised and announced, ' +
        'but state may not survive a restart.'
    })
  },
  { $id: 'AlertsProviderStatus' }
)

export const AlertsStatusSchema = Type.Object(
  {
    provider: Type.Union([Type.String(), Type.Null()], {
      description:
        'Id of the plugin providing alerts, or null when none is registered.'
    }),
    store: Type.Optional(AlertsProviderStatusSchema),
    droppedWhileUnavailable: Type.Integer({
      minimum: 0,
      description:
        'Alert values dropped because no provider was registered and no more paths could be held for the next one.'
    })
  },
  { $id: 'AlertsStatus' }
)

export type Alert = Static<typeof AlertSchema>
export type AlertPriority = Static<typeof AlertPrioritySchema>
export type AlertState = Static<typeof AlertStateSchema>
export type AlertClearReason = Static<typeof AlertClearReasonSchema>
export type RaiseAlertRequest = Static<typeof RaiseAlertRequestSchema>
export type AcknowledgeAlertRequest = Static<
  typeof AcknowledgeAlertRequestSchema
>
export type SilenceAlertRequest = Static<typeof SilenceAlertRequestSchema>
export type EscalateAlertRequest = Static<typeof EscalateAlertRequestSchema>
export type AlertConditionRequest = Static<typeof AlertConditionRequestSchema>
export type AlertFilter = Static<typeof AlertFilterSchema>
export type AlertHistoryQuery = Static<typeof AlertHistoryQuerySchema>
export type TransitionResult = Static<typeof TransitionResultSchema>
export type HistoryEntry = Static<typeof HistoryEntrySchema>
export type HistoryEventType = Static<typeof HistoryEventTypeSchema>
export type HistoryQueryResult = Static<typeof HistoryQueryResultSchema>
export type AlertsProviderStatus = Static<typeof AlertsProviderStatusSchema>
export type AlertsStatus = Static<typeof AlertsStatusSchema>

export const AlertsProviderEventDataSchema = Type.Object(
  {
    provider: Type.Union([Type.String(), Type.Null()], {
      description: 'The plugin now providing alerts, or null once none does.'
    })
  },
  { $id: 'AlertsProviderEventData' }
)

/**
 * Data of the `ALERTSPROVIDER` server event. Each event is a full snapshot,
 * because the server replays only the last event of each type to a newly
 * connected client.
 *
 * @category Alerts API
 */
export type AlertsProviderEventData = Static<
  typeof AlertsProviderEventDataSchema
>

/** Every priority, from the most urgent down. */
export const ALERT_PRIORITIES: readonly AlertPriority[] = Object.freeze(
  AlertPrioritySchema.anyOf.map((member) => member.const)
)

/** Every lifecycle state. */
export const ALERT_STATES: readonly AlertState[] = Object.freeze(
  AlertStateSchema.anyOf.map((member) => member.const)
)

/** Every kind of audit-trail entry. */
export const HISTORY_EVENT_TYPES: readonly HistoryEventType[] = Object.freeze(
  HistoryEventTypeSchema.anyOf.map((member) => member.const)
)
