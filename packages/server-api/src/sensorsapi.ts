import { SourceRef } from './deltas'

/**
 * How configured GNSS antenna offsets are applied to `navigation.position`:
 *
 * - `off`: the offsets are stored, positions are not touched.
 * - `replace`: positions from a configured sensor are rewritten to the
 *   vessel reference point (CCRP), the centre of the hull on the centerline.
 * - `both`: positions pass through untouched and the corrected position is
 *   also published under the `<sensorId>.ccrp` source.
 *
 * @category Sensors API
 */
export type GnssCorrectionMode = 'off' | 'replace' | 'both'

/**
 * A configured GNSS antenna.
 *
 * @category Sensors API
 * @property sensorId - Stable id of the sensor.
 * @property $source - Source reference of the positions it publishes; empty
 * when not yet linked to a source.
 * @property fromBow - Metres aft of the bow, `null` when not set.
 * @property fromCenter - Metres to starboard of the centerline (negative to
 * port), `null` when not set.
 */
export interface GnssSensor {
  sensorId: string
  $source: string
  fromBow: number | null
  fromCenter: number | null
}

/**
 * Whether vessel reference point correction can currently run. `active` is
 * true only when a correction mode is selected and both the vessel length
 * and its orientation are available; `blocked` names the missing input.
 *
 * @category Sensors API
 */
export interface GnssCorrectionStatus {
  mode: GnssCorrectionMode
  active: boolean
  blocked?: 'no-length' | 'no-heading'
}

/**
 * The GNSS sensor configuration, as served by
 * `GET /signalk/v2/api/vessels/self/sensors/gnss`.
 *
 * @category Sensors API
 */
export interface GnssConfiguration {
  correction: GnssCorrectionMode
  sensors: GnssSensor[]
  status: GnssCorrectionStatus
}

/**
 * Where a position is on the hull.
 *
 * @category Sensors API
 * @property fromBow - Metres aft of the bow.
 * @property fromCenter - Metres to starboard of the centerline (negative to
 * port), absent when not known.
 */
export interface PositionOffset {
  fromBow: number
  fromCenter?: number
}

/**
 * GNSS sensor configuration from the server's sensors API
 * (`/signalk/v2/api/vessels/self/sensors`), for use by plugins.
 *
 * @category Sensors API
 */
export interface SensorsApi {
  /**
   * The GNSS sensor configuration and correction status.
   *
   * @category Sensors API
   */
  getGnssConfiguration(): GnssConfiguration

  /**
   * Where on the hull `navigation.position` from a source is, for plugins
   * that place the hull, or its bow, around the vessel position.
   *
   * Accounts for the server's correction: a position the server moved to
   * the vessel reference point gives half the vessel length aft of the bow
   * on the centerline, one passed through gives the offset of the sensor
   * that published it. Without configured GNSS sensors it gives
   * `sensors.gps.fromBow` / `sensors.gps.fromCenter`.
   *
   * @param sourceRef - Source of the position. Defaults to the source of
   * the current `navigation.position`.
   * @returns `undefined` when the offset is not known, for example for a
   * source that matches no configured sensor.
   *
   * @example
   * ```ts
   * const offset = app.sensors.getPositionOffset()
   * const bow = offset ? moveForward(position, heading, offset.fromBow) : position
   * ```
   *
   * @category Sensors API
   */
  getPositionOffset(sourceRef?: SourceRef): PositionOffset | undefined
}

/** @category Sensors API */
export interface WithSensorsApi {
  sensors: SensorsApi
}
