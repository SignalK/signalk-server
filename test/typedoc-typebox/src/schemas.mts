import { Type, type Static } from '@sinclair/typebox'

export const PointSchema = Type.Object(
  {
    latitude: Type.Number({
      description: 'Latitude',
      units: 'deg',
      minimum: -90,
      maximum: 90
    }),
    longitude: Type.Number({ description: 'Longitude', units: 'deg' })
  },
  { $id: 'Point', description: 'A position.' }
)
export type Point = Static<typeof PointSchema>

export const LegSchema = Type.Object(
  {
    from: Type.Union([PointSchema, Type.Null()], {
      description: 'Where the leg starts, or null when unknown'
    }),
    via: Type.Array(
      Type.Object({ name: Type.String({ description: 'Mark name' }) })
    ),
    speed: Type.Number({
      description: 'Planned speed',
      default: 3,
      examples: [2.5]
    })
  },
  { $id: 'Leg', description: 'One leg of a passage.' }
)
/** Kept as written: the schema description fills only an empty comment. */
export type Leg = Static<typeof LegSchema>

export const RouteRefSchema = Type.Object(
  { href: Type.String({ description: 'Route resource' }) },
  { $id: 'RouteRef' }
)
export type RouteRef = Static<typeof RouteRefSchema>

export const StartSchema = Type.Intersect(
  [
    Type.Union([PointSchema, RouteRefSchema]),
    Type.Object({
      arrivalCircle: Type.Optional(
        Type.Number({ description: 'Arrival radius', units: 'm' })
      )
    })
  ],
  { $id: 'Start', description: 'Where to go.' }
)
export type Start = Static<typeof StartSchema>

export const KindASchema = Type.Object(
  { kind: Type.Literal('a'), value: Type.Number({ description: 'A value' }) },
  { $id: 'KindA' }
)
export type KindA = Static<typeof KindASchema>

export const KindBSchema = Type.Object(
  { kind: Type.Literal('b'), value: Type.String({ description: 'B value' }) },
  { $id: 'KindB' }
)
export type KindB = Static<typeof KindBSchema>

export const ReadingSchema = Type.Object(
  {
    reading: Type.Union([KindASchema, KindBSchema]),
    control: Type.Ref(PointSchema, { description: 'Control point' })
  },
  { $id: 'Reading' }
)
export type Reading = Static<typeof ReadingSchema>

export const FleetSchema = Type.Record(Type.String(), PointSchema, {
  $id: 'Fleet',
  description: 'Positions by boat name.'
})
export type Fleet = Static<typeof FleetSchema>

export const CruiseSpeedSchema = Type.Number({
  $id: 'CruiseSpeed',
  description: 'Cruising speed',
  default: 3
})
/** @defaultValue 7 */
export type CruiseSpeed = Static<typeof CruiseSpeedSchema>
