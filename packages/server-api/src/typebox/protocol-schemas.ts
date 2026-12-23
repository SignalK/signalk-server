/**
 * TypeBox Schema Definitions for Signal K Protocol Types
 *
 * Core protocol schemas: Delta, Update, Source, Notification, Meta, Zone.
 *
 * Metadata sourced from:
 *   specification/schemas/definitions.json
 *   specification/schemas/groups/notifications.json
 */

import { Type, type Static } from '@sinclair/typebox'
import {
  PositionSchema,
  IsoTimePattern,
  SignalKUuidPattern
} from './shared-schemas'

// Keep as TypeScript enums alongside TypeBox enum schemas — enums are values
// used at runtime (switch statements, comparisons), not just types.

/**
 * Alarm state enum.
 * @see specification/schemas/definitions.json#/definitions/alarmState
 * @category Server API
 */
export enum ALARM_STATE {
  nominal = 'nominal',
  normal = 'normal',
  alert = 'alert',
  warn = 'warn',
  alarm = 'alarm',
  emergency = 'emergency'
}

/**
 * Alarm method enum.
 * @see specification/schemas/definitions.json#/definitions/alarmMethodEnum
 * @category Server API
 */
export enum ALARM_METHOD {
  visual = 'visual',
  sound = 'sound'
}

/**
 * TypeBox schema for alarm state values.
 * Mirrors the ALARM_STATE enum for runtime validation and documentation.
 */
export const AlarmStateSchema = Type.Union(
  [
    Type.Literal('nominal'),
    Type.Literal('normal'),
    Type.Literal('alert'),
    Type.Literal('warn'),
    Type.Literal('alarm'),
    Type.Literal('emergency')
  ],
  {
    $id: 'AlarmState',
    description: 'The alarm state when the value is in this zone.',
    default: 'normal'
  }
)

/**
 * TypeBox schema for alarm method values.
 * Mirrors the ALARM_METHOD enum for runtime validation and documentation.
 */
export const AlarmMethodSchema = Type.Union(
  [Type.Literal('visual'), Type.Literal('sound')],
  {
    $id: 'AlarmMethod',
    description: 'Method to use to raise notifications.'
  }
)

/**
 * A zone defining display and alarm state for a value range.
 * @see specification/schemas/definitions.json zones definition
 */
export const ZoneSchema = Type.Object(
  {
    lower: Type.Optional(
      Type.Number({
        description: 'The lowest number in this zone',
        examples: [3500]
      })
    ),
    upper: Type.Optional(
      Type.Number({
        description: 'The highest value in this zone',
        examples: [4000]
      })
    ),
    state: AlarmStateSchema,
    message: Type.String({
      description: 'The message to display for the alarm.',
      default: 'Warning'
    }),
    delay: Type.Optional(
      Type.Number({
        minimum: 0,
        description:
          "Seconds the value must be at this zone's state or a more severe one before a move up to this zone is notified; a value that drops back sooner raises nothing. A move down is notified at once. At most about 24 days.",
        examples: [60]
      })
    )
  },
  {
    $id: 'Zone',
    description:
      'A zone used to define the display and alarm state when the value is in between lower and upper.'
  }
)
export type Zone = Static<typeof ZoneSchema>

/**
 * Alarm status flags (silenced, acknowledged, etc.).
 */
export const AlarmStatusSchema = Type.Object(
  {
    silenced: Type.Boolean({
      description: 'Whether the alarm has been silenced'
    }),
    acknowledged: Type.Boolean({
      description: 'Whether the alarm has been acknowledged'
    }),
    acknowledgedAt: Type.Optional(
      Type.String({
        pattern: IsoTimePattern,
        description: 'ISO 8601 timestamp when the alarm was acknowledged'
      })
    ),
    canSilence: Type.Boolean({
      description: 'Whether the alarm can be silenced'
    }),
    canAcknowledge: Type.Boolean({
      description: 'Whether the alarm can be acknowledged'
    }),
    canClear: Type.Boolean({
      description: 'Whether the alarm can be cleared'
    })
  },
  {
    $id: 'AlarmStatus',
    description: 'Status flags for an active alarm/notification'
  }
)
export type AlarmStatus = Static<typeof AlarmStatusSchema>

/**
 * Stored display-units metadata — the minimal form persisted in path metadata.
 * The server resolves this into EnhancedDisplayUnits before sending to clients.
 */
export const DisplayUnitsMetadataSchema = Type.Object(
  {
    category: Type.String({
      description: 'Unit category (e.g. "speed", "temperature", "distance")'
    }),
    targetUnit: Type.Optional(
      Type.String({
        description: 'Per-path target unit override (e.g. "kn", "°C")'
      })
    ),
    displayFormat: Type.Optional(
      Type.String({
        description: 'Display format string (e.g. "0.0", "0.00")'
      })
    )
  },
  {
    $id: 'DisplayUnitsMetadata',
    description: 'Stored display-units metadata for a Signal K path'
  }
)
export type DisplayUnitsMetadata = Static<typeof DisplayUnitsMetadataSchema>

/**
 * Enhanced display-units metadata — the resolved form returned to clients,
 * containing the Math.js conversion formulas needed to convert from SI.
 */
export const EnhancedDisplayUnitsSchema = Type.Object(
  {
    category: Type.String({
      description: 'Unit category (e.g. "speed", "temperature")'
    }),
    targetUnit: Type.String({
      description: 'Target display unit (e.g. "kn", "°C")'
    }),
    formula: Type.String({
      description:
        'Math.js formula to convert from SI to target unit (e.g. "value * 1.94384")'
    }),
    inverseFormula: Type.String({
      description:
        'Math.js formula to convert from target unit back to SI (e.g. "value * 0.514444")'
    }),
    symbol: Type.String({
      description: 'Unit symbol for display (e.g. "kn", "°C")'
    }),
    displayFormat: Type.Optional(
      Type.String({
        description: 'Display format string (e.g. "0.0")'
      })
    )
  },
  {
    $id: 'EnhancedDisplayUnits',
    description:
      'Resolved display-units metadata with conversion formulas, as returned to clients'
  }
)
export type EnhancedDisplayUnits = Static<typeof EnhancedDisplayUnitsSchema>

/**
 * Update contract of a path: whether silence means failure (`periodic`)
 * or unchanged state (`event`). Consumed by the staleness enforcer.
 */
export const UpdateContractSchema = Type.Union(
  [Type.Literal('periodic'), Type.Literal('event')],
  {
    $id: 'UpdateContract',
    description:
      'Update contract for staleness enforcement: periodic (regular updates, silence = failure) or event (emits only on change, silence = unchanged). Defaults to periodic when absent.'
  }
)
export type UpdateContract = Static<typeof UpdateContractSchema>

/**
 * Metadata payload for a Signal K path.
 * Contains display hints, units, timeout, and alarm zones.
 */
export const MetaValueSchema = Type.Object(
  {
    description: Type.Optional(
      Type.String({ description: 'Description of the Signal K path' })
    ),
    units: Type.Optional(
      Type.String({
        description:
          'Allowed units of physical quantities. Units should be (derived) SI units where possible.'
      })
    ),
    example: Type.Optional(
      Type.String({ description: 'An example value for this path' })
    ),
    timeout: Type.Optional(
      Type.Union(
        [
          Type.Number({
            minimum: 0,
            description:
              'Numeric timeout in seconds; 0 disables enforcement for the path'
          }),
          Type.Literal('auto', {
            description:
              'Server derives the effective timeout from observed delta arrival rate'
          })
        ],
        {
          description:
            'The timeout in seconds after which the value should be considered stale, or "auto" for server-derived timeout'
        }
      )
    ),
    updateContract: Type.Optional(UpdateContractSchema),
    displayName: Type.Optional(
      Type.String({
        description: 'A human-readable display name for this path'
      })
    ),
    displayScale: Type.Optional(
      Type.Object({
        lower: Type.Number({ description: 'Lower bound of display scale' }),
        upper: Type.Number({ description: 'Upper bound of display scale' }),
        type: Type.Optional(
          Type.Union(
            [
              Type.Literal('linear'),
              Type.Literal('logarithmic'),
              Type.Literal('power'),
              Type.Literal('squareroot')
            ],
            {
              description:
                'Scale type used to map values onto the display range'
            }
          )
        ),
        power: Type.Optional(
          Type.Number({
            description: 'Exponent used when type is power'
          })
        )
      })
    ),
    zones: Type.Optional(
      Type.Array(ZoneSchema, {
        description:
          'The zones defining the range of values for this Signal K value.'
      })
    ),
    supportsPut: Type.Optional(
      Type.Boolean({
        description: 'Whether this path supports PUT operations'
      })
    ),
    enum: Type.Optional(
      Type.Array(
        Type.Union([
          Type.String(),
          Type.Object({ id: Type.Number(), name: Type.String() })
        ]),
        {
          description:
            'The values the path takes; an { id, name } entry stands for the value id, shown as name'
        }
      )
    ),
    displayUnits: Type.Optional(
      Type.Union([DisplayUnitsMetadataSchema, EnhancedDisplayUnitsSchema], {
        description:
          'Display unit preferences — either stored metadata or resolved with conversion formulas'
      })
    )
  },
  {
    $id: 'MetaValue',
    description: 'Metadata about a Signal K path'
  }
)
export type MetaValue = Static<typeof MetaValueSchema>

/**
 * Meta message — a path paired with its metadata.
 */
export const MetaSchema = Type.Object(
  {
    path: Type.String({ description: 'Signal K path' }),
    value: MetaValueSchema
  },
  {
    $id: 'Meta',
    description: 'A path with its metadata value'
  }
)
export type Meta = Static<typeof MetaSchema>

/**
 * Source of data in delta format — a record of where the data was received from.
 *
 * Properties cover NMEA 0183 (talker, sentence), NMEA 2000 (src, pgn, canName,
 * instance), and AIS (aisType 1-27) sources.
 *
 * @see specification/schemas/definitions.json#/definitions/source
 */
export const SourceSchema = Type.Object(
  {
    label: Type.String({
      description:
        'A label to identify the source bus, e.g. serial-COM1, eth-local, etc.',
      examples: ['N2K-1']
    }),
    type: Type.Optional(
      Type.String({
        description:
          'A human name to identify the type. NMEA0183, NMEA2000, signalk',
        default: 'NMEA2000',
        examples: ['NMEA2000']
      })
    ),
    // NMEA 2000 fields
    src: Type.Optional(
      Type.String({
        description:
          'NMEA2000 src value or any similar value for encapsulating the original source of the data',
        examples: ['36']
      })
    ),
    canName: Type.Optional(
      Type.String({
        description: 'NMEA2000 CAN name of the source device',
        examples: ['13877444229283709432']
      })
    ),
    pgn: Type.Optional(
      Type.Number({
        description: 'NMEA2000 PGN of the source message',
        examples: [130312]
      })
    ),
    instance: Type.Optional(
      Type.String({
        description: 'NMEA2000 instance value of the source message'
      })
    ),
    // NMEA 0183 fields
    sentence: Type.Optional(
      Type.String({
        description:
          'Sentence type of the source NMEA0183 sentence, e.g. RMC from $GPRMC,...',
        examples: ['RMC']
      })
    ),
    talker: Type.Optional(
      Type.String({
        description:
          'Talker id of the source NMEA0183 sentence, e.g. GP from $GPRMC,...',
        examples: ['GP']
      })
    ),
    // AIS fields
    aisType: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: 27,
        description: 'AIS Message Type',
        examples: [15]
      })
    )
  },
  {
    $id: 'Source',
    description:
      'Source of data in delta format, a record of where the data was received from.'
  }
)
export type Source = Static<typeof SourceSchema>

// @see specification/schemas/groups/notifications.json#/definitions/notification

/**
 * Notification payload — state, method, message, and optional position/status.
 */
export const NotificationSchema = Type.Object(
  {
    state: AlarmStateSchema,
    method: Type.Array(AlarmMethodSchema, {
      description: 'Methods to use to raise this notification'
    }),
    message: Type.String({
      description: 'Message to display or speak'
    }),
    location: Type.Optional(
      Type.String({
        description:
          "The location or part of the vessel where the notification originates from, for display purposes (e.g. 'Engine Room'). Not the vessel's geographic position."
      })
    ),
    status: Type.Optional(AlarmStatusSchema),
    position: Type.Optional(
      Type.Ref(PositionSchema, {
        description:
          'Geographic position associated with the notification, when relevant (e.g. MOB, anchor alarm, waypoint arrival)'
      })
    ),
    createdAt: Type.Optional(
      Type.String({
        pattern: IsoTimePattern,
        description: 'ISO 8601 timestamp when the notification was created'
      })
    ),
    id: Type.Optional(
      Type.String({
        pattern: SignalKUuidPattern,
        description: 'Unique notification identifier (UUID)',
        examples: ['ac3a3b2d-07e8-4f25-92bc-98e7c92f7f1a']
      })
    )
  },
  {
    $id: 'Notification',
    description: 'A Signal K notification with alarm state and message'
  }
)
export type Notification = Static<typeof NotificationSchema>

/**
 * Server-emitted metadata about a delta value. The `timedOut` flag
 * distinguishes a synthetic null produced by the staleness enforcer from
 * a sensor that legitimately reports `value: null`.
 */
export const PathValueStateSchema = Type.Object(
  {
    timedOut: Type.Optional(
      Type.Boolean({
        description:
          "True when this delta is the server's stale-timeout signal for the path+source"
      })
    ),
    lastValue: Type.Optional(
      Type.Object({
        timestamp: Type.String({
          pattern: IsoTimePattern,
          description: 'Timestamp of the last good value'
        }),
        value: Type.Unknown({ description: 'The last good value' })
      })
    )
  },
  {
    $id: 'PathValueState',
    description:
      "Out-of-band metadata about a particular delta value (e.g. server's staleness indicator). Clients that don't recognise it ignore the field."
  }
)
export type PathValueState = Static<typeof PathValueStateSchema>

/**
 * A path-value pair in an update delta.
 */
export const PathValueSchema = Type.Object(
  {
    path: Type.String({ description: 'Signal K path' }),
    value: Type.Unknown({ description: 'The value for this path' }),
    state: Type.Optional(PathValueStateSchema)
  },
  {
    $id: 'PathValue',
    description: 'A Signal K path and its value'
  }
)
export type PathValue = Static<typeof PathValueSchema>

/**
 * An update within a delta message.
 * Must contain values[] or meta[] (or both), plus optional timestamp and source.
 *
 * Uses a Union to match the Signal K specification's oneOf constraint:
 * an update with neither values nor meta is invalid.
 * @see specification delta.json oneOf constraint
 */
const UpdateBase = Type.Object({
  timestamp: Type.Optional(
    Type.String({
      pattern: IsoTimePattern,
      description:
        'RFC 3339 (UTC only without local offset) string representing date and time.'
    })
  ),
  source: Type.Optional(SourceSchema),
  $source: Type.Optional(
    Type.String({
      pattern: '^[A-Za-z0-9-_.]*$',
      description:
        'Reference to the source under /sources. A dot separated path to the data, e.g. [type].[bus].[device]',
      examples: ['NMEA0183.COM1.GP']
    })
  ),
  notificationId: Type.Optional(
    Type.String({ description: 'Notification identifier' })
  )
})

const ValuesFields = Type.Object({
  values: Type.Array(PathValueSchema, {
    description: 'Array of path-value pairs'
  }),
  meta: Type.Optional(
    Type.Array(MetaSchema, {
      description: 'Array of path-metadata pairs'
    })
  )
})

const MetaFields = Type.Object({
  meta: Type.Array(MetaSchema, {
    description: 'Array of path-metadata pairs'
  }),
  values: Type.Optional(
    Type.Array(PathValueSchema, {
      description: 'Array of path-value pairs'
    })
  )
})

export const UpdateSchema = Type.Union(
  [
    Type.Intersect([UpdateBase, ValuesFields]),
    Type.Intersect([UpdateBase, MetaFields])
  ],
  {
    $id: 'Update',
    description:
      'A Signal K update containing path-value and/or path-meta pairs with timestamp and source'
  }
)

/**
 * A Signal K delta message — the fundamental unit of data exchange.
 * Contains a context (vessel/aircraft/etc.) and one or more updates.
 */
export const DeltaSchema = Type.Object(
  {
    context: Type.Optional(
      Type.String({
        description:
          'The context path, usually a vessel URN (e.g. vessels.urn:mrn:signalk:uuid:...)',
        examples: [
          'vessels.urn:mrn:signalk:uuid:b7590868-1d62-47d9-989c-32321b349fb9'
        ]
      })
    ),
    updates: Type.Array(UpdateSchema, {
      description: 'One or more updates in this delta'
    })
  },
  {
    $id: 'Delta',
    description:
      'A Signal K delta message — the fundamental unit of data exchange'
  }
)
