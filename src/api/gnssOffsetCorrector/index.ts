import {
  Context,
  Delta,
  GnssCorrectionMode,
  GnssCorrectionStatus,
  NormalizedDelta,
  Path,
  PathValue,
  PositionOffset,
  SourceRef,
  Update
} from '@signalk/server-api'
import { IRouter } from 'express'
import { get as _get } from 'lodash'
import { SignalKMessageHub, WithConfig } from '../../app'
import { ConfigApp } from '../../config/config'
import { WithSecurityStrategy } from '../../security'
import { StreamBundle } from '../../streambundle'
import { correctPosition, AntennaOffset, Position } from './leverArm'

export interface GnssCorrectorApplication
  extends
    IRouter,
    ConfigApp,
    WithConfig,
    WithSecurityStrategy,
    SignalKMessageHub {
  streambundle: StreamBundle
  getMaxFailoverTimeoutMs?: (path: string) => number
}

const POSITION_PATH = 'navigation.position' as Path
export const CORRECTOR_ID = 'gnssOffsetCorrector'
// $source suffix for corrected positions published alongside the
// original in 'both' mode. Also serves as the recursion guard: rows
// bound to a *.ccrp ref are never used for correction.
const CCRP_SOURCE_SUFFIX = '.ccrp'
const MAX_CORRECTABLE_LATITUDE = 89.999999
// Raised when a correction mode is active and vessel length is set but
// neither a heading nor a usable course over ground is available, so vessel
// reference point correction cannot run. Cleared when either returns.
const HEADING_NOTIFICATION_PATH =
  'notifications.navigation.gnss.headingUnavailable' as Path
const HEADING_TRUE_PATH = 'navigation.headingTrue' as Path
const HEADING_MAGNETIC_PATH = 'navigation.headingMagnetic' as Path
const COG_TRUE_PATH = 'navigation.courseOverGroundTrue' as Path
const SOG_PATH = 'navigation.speedOverGround' as Path
// A heading not received for longer than this no longer describes the
// vessel's orientation; rotating the antenna-to-CCRP vector with it would
// misplace the CCRP by up to twice that vector's length. Raised to the path's
// source-priority failover timeout when that is longer, so a heading
// source failing over to its fallback does not stop the correction.
const HEADING_MAX_AGE_MS = 3000
// Slowest speed over ground (m/s, 3 kn) at which course over ground stands
// in for a missing heading. Below it COG need not follow the bow: going
// astern while docking puts it 180 degrees off, and drifting it follows the
// current, either of which misplaces the CCRP by up to twice the antenna
// offset, worse than leaving the position uncorrected. Above it leeway and
// current rarely put COG more than ~10 degrees off the heading, which moves
// a 6 m antenna offset by ~1 m, within typical GNSS error.
const MIN_COG_SPEED = 1.5433

// The single-GPS antenna offsets that predate gnssSensors. Consumers such as
// AIS reporting and anchor alarms read them to place the hull around
// navigation.position (see referencePoint).
const GPS_FROM_BOW_PATH = 'sensors.gps.fromBow' as Path
const GPS_FROM_CENTER_PATH = 'sensors.gps.fromCenter' as Path

export type { GnssCorrectionMode, GnssCorrectionStatus }

// Age is measured by server arrival time rather than the delta timestamp,
// which comes from the provider and is not guaranteed to match the server
// clock; on a server without time sync every heading could otherwise look
// stale or fresh.
interface ReceivedValue {
  value: number
  receivedAt: number
}

interface SensorEntry {
  sensorId: string
  offset: AntennaOffset
}

// Server-side vessel reference point (CCRP) correction for GNSS antenna
// offsets.
//
// How configured offsets are applied is governed by
// settings.gnssCorrection:
//
//   'off'     - (default) offsets are stored and documented but
//               navigation.position data is not touched.
//   'replace' - navigation.position deltas whose $source matches a
//               configured gnssSensors row are rewritten in place, so
//               downstream consumers (full data model, streambundle,
//               WebSocket subscribers, history-recording plugins) see
//               the position at the Consistent Common Reference Point
//               (CCRP) rather than at the antenna. The raw antenna value
//               is not retained; use 'both' to keep both positions.
//   'both'    - the original delta passes through untouched and the
//               corrected position is additionally published under
//               `<sensorId>.ccrp`, so both positions coexist as
//               separate sources on navigation.position and clients
//               choose via source priorities.
//
// CCRP is defined as center-of-vessel on the centerline: body coordinates
// (length/2, 0) measured from the bow. Derived from design.length.overall
// (already in Server -> Settings -> Vessel Configuration). When length is
// unavailable, or neither a heading nor (while making way) a course over
// ground was received within the age limit, the delta passes through
// unmodified.
//
// The corrector is a delta input handler, so it runs before the delta
// cache and source priority (see handleMessage). In 'replace' mode every
// consumer, including the per-source view in the Data Browser, sees the
// corrected value, and source priority chooses among positions that are
// already at the CCRP.
//
// When gnssSensors has rows, the legacy sensors.gps.fromBow/fromCenter
// offsets describe where navigation.position is on the hull, as single-GPS
// consumers assume (see referencePoint).
export class GnssOffsetCorrector {
  private lookup: Map<string, SensorEntry> = new Map()
  private mode: GnssCorrectionMode = 'off'
  private warnedNoLength = false
  // True while the headingUnavailable notification is raised. Tracked so
  // the notification is emitted only on transition (raise/clear), keeping
  // the per-delta path free of a delta on every position message.
  private headingNotificationActive = false
  private referenceUpdateScheduled = false
  private headingTrue: ReceivedValue = { value: NaN, receivedAt: -Infinity }
  private headingMagnetic: ReceivedValue = {
    value: NaN,
    receivedAt: -Infinity
  }
  private courseOverGround: ReceivedValue = {
    value: NaN,
    receivedAt: -Infinity
  }
  private speedOverGround: ReceivedValue = {
    value: NaN,
    receivedAt: -Infinity
  }

  // Heading age uses a monotonic clock: the wall clock can step backwards
  // (a boat computer without an RTC syncing to GNSS or NTP), which would
  // keep an old heading fresh. Injectable so tests control elapsed time.
  constructor(
    private app: GnssCorrectorApplication,
    private readonly monotonicNow: () => number = () => performance.now()
  ) {}

  async start(): Promise<void> {
    this.rebuildLookup()
    this.track(HEADING_TRUE_PATH, this.headingTrue)
    this.track(HEADING_MAGNETIC_PATH, this.headingMagnetic)
    this.track(COG_TRUE_PATH, this.courseOverGround)
    this.track(SOG_PATH, this.speedOverGround)
    this.app.on('serverevent', (e: { type?: string }) => {
      if (e?.type === 'GNSS_SENSORS') {
        this.rebuildLookup()
        this.warnedNoLength = false
        // Config changed (mode/sensors); clear any stale heading warning so
        // the next correction attempt re-evaluates and re-raises if needed.
        this.clearHeadingNotification()
        this.scheduleReferenceUpdate()
      } else if (e?.type === 'VESSEL_INFO') {
        // The vessel length may have changed, and the base data is re-sent
        // right after this event, possibly carrying stale legacy offsets.
        this.scheduleReferenceUpdate()
      } else if (e?.type === 'POSITION_SOURCES') {
        // The alias -> canName mapping can resolve after the last
        // config save (cold boot, late address claim). POSITION_SOURCES
        // fires when that happens, so re-canonicalising here keeps the
        // lookup keys aligned with incoming refs.
        this.rebuildLookup()
      }
    })
    this.app.registerDeltaInputHandler(
      (delta: Delta, next: (delta: Delta) => void) => {
        next(this.handle(delta))
      }
    )
    this.scheduleReferenceUpdate()
  }

  // Report whether correction can currently run. When a mode is selected
  // the missing input (if any) is surfaced so the sensors API and admin UI
  // can tell the user why correction is inactive.
  getStatus(): GnssCorrectionStatus {
    if (this.mode === 'off') {
      return { mode: 'off', active: false }
    }
    if (this.readLengthOverall() === undefined) {
      return { mode: this.mode, active: false, blocked: 'no-length' }
    }
    if (this.readOrientation() === undefined) {
      return { mode: this.mode, active: false, blocked: 'no-heading' }
    }
    return { mode: this.mode, active: true }
  }

  private rebuildLookup(): void {
    this.mode = this.app.config.settings.gnssCorrection ?? 'off'
    const next = new Map<string, SensorEntry>()
    const sensors = this.app.config.settings.gnssSensors ?? []
    for (const s of sensors) {
      // An empty $source would hijack every position delta; a *.ccrp ref
      // would make the corrector correct its own output and recurse.
      if (!s.$source) continue
      if (s.$source.endsWith(CCRP_SOURCE_SUFFIX)) continue
      // gnssSensors is config-backed input: a hand-edited or restored file
      // can carry a half-filled row (null/undefined axis) or a non-finite
      // value (NaN/Infinity). Either would fabricate geometry or produce a
      // NaN position, so skip the row. The typeof checks also narrow away
      // null/undefined for the offset assignment below.
      if (
        typeof s.fromBow !== 'number' ||
        !Number.isFinite(s.fromBow) ||
        typeof s.fromCenter !== 'number' ||
        !Number.isFinite(s.fromCenter)
      ) {
        continue
      }
      // Key by the canonical form: a row saved while the device's CAN
      // name was still unresolved holds the alias ref, while incoming
      // deltas are canonicalised before the lookup in handleUpdate.
      const canonical = this.app.deltaCache.canonicaliseSourceRef(s.$source)
      next.set(canonical, {
        sensorId: s.sensorId,
        offset: {
          fromBow: s.fromBow,
          fromCenter: s.fromCenter
        }
      })
    }
    this.lookup = next
  }

  private handle(delta: Delta): Delta {
    if (this.mode === 'off') return delta
    if (this.lookup.size === 0) return delta
    if (delta.context !== this.app.selfContext) return delta
    if (!delta.updates) return delta
    let emitted: Update[] | undefined
    for (const update of delta.updates) {
      const emission = this.handleUpdate(update)
      if (emission) {
        emitted = emitted ?? []
        emitted.push(emission)
      }
    }
    if (emitted) {
      // Publish outside the input-handler call stack: handleMessage runs
      // the delta chain synchronously, and re-entering it here would let
      // the corrected delta reach cache/streambundle before the original
      // finishes its own pass.
      const companions = emitted
      setImmediate(() => {
        this.app.handleMessage(CORRECTOR_ID, {
          context: delta.context,
          updates: companions
        })
      })
    }
    return delta
  }

  // In 'replace' mode the update is corrected in place and nothing is
  // returned. In 'both' mode the update is left untouched and the
  // corrected position is returned as a new update to publish under
  // the sensor's *.ccrp source.
  private handleUpdate(update: Update): Update | undefined {
    if (!('values' in update) || !update.values) return undefined
    let posPv: { path: Path; value: Position } | undefined
    let entry: SensorEntry | undefined
    for (const pv of update.values) {
      if (pv.path !== POSITION_PATH) continue
      if (pv.value === null || typeof pv.value !== 'object') continue
      const sourceRef = update.$source
      if (!sourceRef) continue
      // Configured rows hold the canonical (canName-form) ref offered by
      // positionSources; N2K deltas that arrive before the device's
      // address claim is observed are tagged with the numeric-src alias.
      // Canonicalise before the lookup so those deltas still match.
      entry = this.lookup.get(
        this.app.deltaCache.canonicaliseSourceRef(sourceRef)
      )
      if (entry) {
        posPv = pv as { path: Path; value: Position }
        break
      }
    }
    if (!posPv || !entry) return undefined
    const corrected = this.computeCorrection(posPv.value, entry)
    if (!corrected) return undefined
    if (this.mode === 'both') {
      const ccrpRef = `${entry.sensorId}${CCRP_SOURCE_SUFFIX}` as SourceRef
      return {
        $source: ccrpRef,
        timestamp: update.timestamp,
        values: [{ path: POSITION_PATH, value: corrected } as PathValue]
      } as Update
    }
    posPv.value = corrected
    return undefined
  }

  private computeCorrection(
    raw: Position,
    entry: SensorEntry
  ): Position | undefined {
    // Providers are external input: a malformed position (missing or
    // non-finite coordinates) passes through untouched instead of being
    // turned into NaN by the trigonometry.
    if (!Number.isFinite(raw.latitude) || !Number.isFinite(raw.longitude)) {
      return undefined
    }
    // The east/west metres-per-degree scale (cos latitude) vanishes at
    // the poles; skip correction rather than emit a garbage longitude.
    if (Math.abs(raw.latitude) > MAX_CORRECTABLE_LATITUDE) {
      return undefined
    }
    const lengthOverall = this.readLengthOverall()
    if (lengthOverall === undefined) {
      if (!this.warnedNoLength) {
        // User-actionable misconfiguration (a correction mode is on but the
        // vessel length it needs is unset), so surface it at warn level
        // rather than hiding it behind the debug flag. Warned once until the
        // config changes to avoid flooding the log on the per-delta path.
        console.warn(
          'GNSS vessel reference point (CCRP) correction skipped: design.length.overall not configured; set it under Server > Settings > Vessel Configuration'
        )
        this.warnedNoLength = true
      }
      return undefined
    }
    const orientation = this.readOrientation()
    if (orientation === undefined) {
      // Length is set and a mode is active, so this is a real loss of a
      // required input: raise a notification (once, on transition) so the
      // user learns correction has stopped rather than silently getting
      // uncorrected positions.
      this.raiseHeadingNotification()
      return undefined
    }
    // Orientation is back; retract any outstanding notification.
    this.clearHeadingNotification()
    return correctPosition(raw, entry.offset, lengthOverall, orientation)
  }

  private raiseHeadingNotification(): void {
    if (this.headingNotificationActive) return
    this.headingNotificationActive = true
    this.scheduleReferenceUpdate()
    this.emitHeadingNotification(
      'warn',
      'GNSS vessel reference point (CCRP) correction inactive: no heading, and no usable course over ground'
    )
  }

  private clearHeadingNotification(): void {
    if (!this.headingNotificationActive) return
    this.headingNotificationActive = false
    this.scheduleReferenceUpdate()
    this.emitHeadingNotification(
      'normal',
      'GNSS vessel reference point (CCRP) correction resumed: heading or course over ground available'
    )
  }

  private emitHeadingNotification(state: string, message: string): void {
    this.app.handleMessage(CORRECTOR_ID, {
      updates: [
        {
          values: [
            {
              path: HEADING_NOTIFICATION_PATH,
              value: { state, method: ['visual'], message }
            }
          ]
        }
      ]
    })
  }

  // Where navigation.position is on the hull. The CCRP while 'replace'
  // corrects positions; otherwise the antenna position, which is only known
  // when there is a single one. null means several antennas may publish, so
  // no single offset is right. undefined means gnssSensors has no rows and
  // the base data values stand.
  private referencePoint(): AntennaOffset | null | undefined {
    const rows = this.app.config.settings.gnssSensors ?? []
    if (rows.length === 0) return undefined
    const lengthOverall = this.readLengthOverall()
    if (
      this.mode === 'replace' &&
      lengthOverall !== undefined &&
      !this.headingNotificationActive
    ) {
      return { fromBow: lengthOverall / 2, fromCenter: 0 }
    }
    if (rows.length === 1 && this.lookup.size === 1) {
      return [...this.lookup.values()][0].offset
    }
    return null
  }

  // Where on the hull navigation.position from sourceRef is: the CCRP for
  // positions this corrector moved there, the sensor's offset for ones it
  // passed through. Without gnssSensors rows the base data offsets stand. A
  // source matching no row has no known offset.
  positionOffset(sourceRef?: string): PositionOffset | undefined {
    const ref =
      sourceRef ??
      (_get(this.app.signalk.self, 'navigation.position.$source') as
        string | undefined)
    const rows = this.app.config.settings.gnssSensors ?? []
    if (rows.length === 0) return this.baseDataOffset()
    if (typeof ref !== 'string' || ref.length === 0) {
      const reference = this.referencePoint()
      return reference ? { ...reference } : undefined
    }
    const lengthOverall = this.readLengthOverall()
    const ccrp =
      lengthOverall !== undefined
        ? { fromBow: lengthOverall / 2, fromCenter: 0 }
        : undefined
    if (
      ref.endsWith(CCRP_SOURCE_SUFFIX) &&
      rows.some((r) => `${r.sensorId}${CCRP_SOURCE_SUFFIX}` === ref)
    ) {
      return ccrp
    }
    const entry = this.lookup.get(
      this.app.deltaCache.canonicaliseSourceRef(ref)
    )
    if (!entry) return undefined
    if (this.mode === 'replace' && ccrp && this.getStatus().active) {
      return ccrp
    }
    return { ...entry.offset }
  }

  private baseDataOffset(): PositionOffset | undefined {
    const self = this.app.signalk.self
    const fromBow = _get(self, `${GPS_FROM_BOW_PATH}.value`)
    if (typeof fromBow !== 'number' || !Number.isFinite(fromBow)) {
      return undefined
    }
    const fromCenter = _get(self, `${GPS_FROM_CENTER_PATH}.value`)
    return typeof fromCenter === 'number' && Number.isFinite(fromCenter)
      ? { fromBow, fromCenter }
      : { fromBow }
  }

  // Deferred so it runs outside the delta chain (heading transitions are
  // detected inside it) and after a VESSEL_INFO event's base data re-send.
  private scheduleReferenceUpdate(): void {
    if (this.referenceUpdateScheduled) return
    this.referenceUpdateScheduled = true
    setImmediate(() => {
      this.referenceUpdateScheduled = false
      this.publishReferencePoint()
    })
  }

  // Compared with the data model rather than the last published value, so
  // the offsets are restored after the base data is re-sent.
  private publishReferencePoint(): void {
    const reference = this.referencePoint()
    if (reference === undefined) return
    const fromBow = reference?.fromBow ?? null
    const fromCenter = reference?.fromCenter ?? null
    const self = this.app.signalk.self
    // An absent value already means "not provided".
    const holds = (path: Path, value: number | null) =>
      (_get(self, `${path}.value`) ?? null) === value
    if (
      holds(GPS_FROM_BOW_PATH, fromBow) &&
      holds(GPS_FROM_CENTER_PATH, fromCenter)
    ) {
      return
    }
    this.app.handleMessage(CORRECTOR_ID, {
      context: this.app.selfContext as Context,
      updates: [
        {
          values: [
            { path: GPS_FROM_BOW_PATH, value: fromBow },
            { path: GPS_FROM_CENTER_PATH, value: fromCenter }
          ]
        }
      ]
    })
  }

  // Read directly from app.signalk.self the same way put.ts and the
  // plugin-facing getSelfPath helper do. The plugin `getSelfPath` wrapper
  // is only assembled inside interfaces/plugins.ts and is not exposed on
  // the bare app passed into startApis, so we cannot rely on it here.
  private readLengthOverall(): number | undefined {
    const length = _get(this.app.signalk.self, 'design.length.value') as
      { overall?: number } | number | undefined
    const overall = typeof length === 'number' ? length : length?.overall
    // A non-positive or non-finite length would place the CCRP nowhere
    // sensible and feed correctPosition garbage; treat it as unavailable.
    return typeof overall === 'number' &&
      Number.isFinite(overall) &&
      overall > 0
      ? overall
      : undefined
  }

  // The self bus carries values after source priority, so this follows
  // the same source as the data model. A null (source lost or timed out)
  // makes the value unavailable at once.
  private track(path: Path, received: ReceivedValue): void {
    this.app.streambundle.getSelfBus(path).onValue((delta: NormalizedDelta) => {
      if (delta.isMeta) return
      received.value =
        typeof delta.value === 'number' && Number.isFinite(delta.value)
          ? delta.value
          : NaN
      received.receivedAt = this.monotonicNow()
    })
  }

  // Only the heading itself must be fresh: magnetic variation changes over
  // days and is commonly sent rarely or configured once. Course over ground
  // stands in for a missing heading only while the vessel makes way, since
  // it is the direction of travel, not of the bow.
  private readOrientation(): number | undefined {
    const now = this.monotonicNow()
    if (this.isFresh(HEADING_TRUE_PATH, this.headingTrue, now)) {
      return this.headingTrue.value
    }
    if (this.isFresh(HEADING_MAGNETIC_PATH, this.headingMagnetic, now)) {
      const v = _get(
        this.app.signalk.self,
        'navigation.magneticVariation.value'
      )
      if (typeof v === 'number' && Number.isFinite(v)) {
        return this.headingMagnetic.value + v
      }
    }
    if (
      this.isFresh(COG_TRUE_PATH, this.courseOverGround, now) &&
      this.isFresh(SOG_PATH, this.speedOverGround, now) &&
      this.speedOverGround.value >= MIN_COG_SPEED
    ) {
      return this.courseOverGround.value
    }
    return undefined
  }

  private isFresh(path: Path, received: ReceivedValue, now: number): boolean {
    const maxAgeMs = Math.max(
      HEADING_MAX_AGE_MS,
      this.app.getMaxFailoverTimeoutMs?.(path) ?? 0
    )
    return (
      Number.isFinite(received.value) && now - received.receivedAt <= maxAgeMs
    )
  }
}
