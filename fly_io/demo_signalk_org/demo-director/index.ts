import type {
  Delta,
  Path,
  Plugin,
  ServerAPI,
  Timestamp
} from '@signalk/server-api'
import { cpSync, existsSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { magvar } from 'magvar'
import {
  chartedDepth,
  loadDepthGrid,
  Sounder,
  type DepthGrid
} from './depth.ts'

const PLUGIN_ID = 'signalk-demo-director'
const TICK_MS = 5000
const VARIATION_EVERY_TICKS = 60
// Turn round a little before the final waypoint so the boat never reaches the
// harbour wall, and the autopilot's own arrival handling never ends the route.
const TURN_ROUND_DISTANCE_M = 250
// The autopilot advances only on a newly raised arrival notification, so one
// raised while a visitor steered stays up and holds the route on a passed point.
const ROUTE_STALL_MS = 30 * 1000
// The simulator puts a boat stranded on the shore back at its start. No tick
// at sailing speed moves the boat this far, so a longer step is that reset.
const SIMULATOR_RESET_JUMP_M = 1000
const ARRIVAL_PATHS = [
  'notifications.navigation.course.perpendicularPassed',
  'notifications.navigation.course.arrivalCircleEntered'
]
const ARRIVAL_STATES = new Set(['alert', 'warn', 'alarm', 'emergency'])
const MS_PER_HOUR = 3600 * 1000
// The demo runs on Fly, not on a Raspberry Pi, so the system health tile and
// RPI Manager are fed what a Pi 4 on a boat typically reads; values wander
// slowly so they look alive, and the CPU runs warmer in the afternoon. Paths
// and units follow signalk-rpi-stats.
const KELVIN_OFFSET = 273.15
const PI_PREFIX = 'environment.rpi'
const PI_WANDER_PERIOD_MS = 10 * 60 * 1000
const PI_CORES = 4
const PI_CLOCK_HZ = { base: 1.5e9, swing: 0.3e9 }
const PI_MEMORY_BYTES = 4 * 1024 ** 3
const PI_STORAGE_BYTES = 64e9
const PI_STORAGE_SHARE = 0.38
// a boat's computer runs for weeks; longer than the history it fills in
const PI_UPTIME_AT_START_MS = 9 * 24 * MS_PER_HOUR
// RPI Manager charts up to 7 days, and the demo starts with no history: the
// director fills it in, hourly for the week and every 10 minutes for the
// last day. The history recorder keeps at most one value per path and
// second and subscribes once a path appears, so the readings go out
// slowly, after the first live ones.
const PI_HISTORY = [
  { fromMs: 7 * 24 * MS_PER_HOUR, stepMs: MS_PER_HOUR },
  { fromMs: 24 * MS_PER_HOUR, stepMs: 10 * 60 * 1000 }
]
const PI_HISTORY_DELAY_MS = 30 * 1000
const PI_HISTORY_PACE_MS = 1100
// The simulator sails exactly at its polar, so the polar performance tile and
// strip would sit on a flat 100 %. The demo sails a little below the polar
// instead, now and then above it, and derives the polar speeds from that.
const POLAR_RATIOS = {
  speed: { base: 0.93, swing: 0.09 },
  vmg: { base: 0.88, swing: 0.08 }
}
const POLAR_WANDER_PERIOD_MS = 7 * 60 * 1000
// Visitors steer with the public demo login, which the ACL limits to the
// autopilot. Once nobody has touched the autopilot for a while, the boat
// goes back to the route for the next visitor.
const VISITOR_IDLE_MS = 5 * 60 * 1000
export const DEMO_LOGIN = { username: 'demo', password: 'demo' }
const SERVER_URL = 'http://127.0.0.1:3000'
// The simulator's wind is a weather observation, refreshed once a minute, so
// it would stand still between polls. The director lets it gust around that
// observation, by up to 10 % in speed and 10 degrees in direction, drifting
// back over about 20 seconds like a real breeze.
const SIMULATOR_ID = 'signalk-sailboat-simulator'
const GUST_SPEED_SHARE = 0.1
const GUST_DIRECTION_RAD = degToRad(10)
const GUST_RETURN_S = 20
const GUST_STEP = 0.16
// The echo sounder pings once a second from a transducer 0.5 m down
const SOUNDER_MS = 1000
const TRANSDUCER_DEPTH_M = 0.5
const AUTOPILOT_PATHS = [
  'steering.autopilot.state',
  'steering.autopilot.mode',
  'steering.autopilot.target'
]

interface Position {
  latitude: number
  longitude: number
}

interface RouteResource {
  feature: { geometry: { coordinates: [number, number][] } }
}

const EARTH_RADIUS_M = 6371000

function degToRad(deg: number) {
  return (deg * Math.PI) / 180
}

function wrapPi(angle: number) {
  return Math.atan2(Math.sin(angle), Math.cos(angle))
}

// one step of a random walk pulled back towards 0, kept within [-1, 1]
export function nextGust(gust: number, dtS: number, random = Math.random) {
  const shove = (random() * 2 - 1) * GUST_STEP * Math.sqrt(3 * dtS)
  const next = gust - (gust * dtS) / GUST_RETURN_S + shove
  return Math.max(-1, Math.min(1, next))
}

export interface Gust {
  speed: number
  direction: number
}

// Applies a gust to the simulator's wind values. Apparent wind follows from
// the gusting true wind, the heading and the speed through the water, so the
// five paths stay consistent with each other.
export function gustWind(
  values: { path: string; value: unknown }[],
  gust: Gust,
  headingTrue: unknown,
  speedThroughWater: unknown
) {
  const byPath = new Map(values.map((v) => [v.path, v.value]))
  const speed = byPath.get('environment.wind.speedTrue')
  const direction = byPath.get('environment.wind.directionTrue')
  if (typeof speed !== 'number' || typeof direction !== 'number') return values
  const speedTrue = speed * (1 + GUST_SPEED_SHARE * gust.speed)
  const directionTrue =
    (direction + GUST_DIRECTION_RAD * gust.direction + 2 * Math.PI) %
    (2 * Math.PI)
  const gusted: Record<string, number> = {
    'environment.wind.speedTrue': speedTrue,
    'environment.wind.directionTrue': directionTrue
  }
  if (typeof headingTrue === 'number') {
    const angleTrue = wrapPi(directionTrue - headingTrue)
    const stw = typeof speedThroughWater === 'number' ? speedThroughWater : 0
    const forward = speedTrue * Math.cos(angleTrue) + stw
    const starboard = speedTrue * Math.sin(angleTrue)
    gusted['environment.wind.angleTrueWater'] = angleTrue
    gusted['environment.wind.speedApparent'] = Math.hypot(forward, starboard)
    gusted['environment.wind.angleApparent'] = Math.atan2(starboard, forward)
  }
  return values.map((v) =>
    v.path in gusted ? { ...v, value: gusted[v.path] } : v
  )
}

function distanceM(a: Position, b: Position) {
  const dLat = degToRad(b.latitude - a.latitude)
  const dLon = degToRad(b.longitude - a.longitude)
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(degToRad(a.latitude)) *
      Math.cos(degToRad(b.latitude)) *
      Math.sin(dLon / 2) ** 2
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(h))
}

function piReadings(time: number, bootedAt: number) {
  const wave = (phase: number, period = PI_WANDER_PERIOD_MS) =>
    Math.sin((2 * Math.PI * time) / period + phase)
  const afternoon = wave(-Math.PI / 2, 24 * MS_PER_HOUR)
  const cpu = 0.25 + 0.1 * wave(1)
  const memory = 0.45 + 0.03 * wave(2)
  const readings: Record<string, number> = {
    'cpu.temperature': 54 + KELVIN_OFFSET + 4 * wave(0) + 3 * afternoon,
    'cpu.utilisation': cpu,
    'cpu.frequency': PI_CLOCK_HZ.base + PI_CLOCK_HZ.swing * wave(3),
    'cpu.load.1m': PI_CORES * cpu,
    'cpu.load.5m': PI_CORES * (0.25 + 0.06 * wave(0.6)),
    'cpu.load.15m': PI_CORES * (0.25 + 0.03 * wave(0.3)),
    'memory.utilisation': memory,
    'memory.total': PI_MEMORY_BYTES,
    'memory.used': memory * PI_MEMORY_BYTES,
    'storage.utilisation': PI_STORAGE_SHARE,
    'storage.capacity': PI_STORAGE_BYTES,
    'storage.used': PI_STORAGE_SHARE * PI_STORAGE_BYTES,
    uptime: (time - bootedAt) / 1000
  }
  for (let core = 0; core < PI_CORES; core++) {
    readings[`cpu.core.${core}.utilisation`] = Math.min(
      1,
      Math.max(0, cpu + 0.08 * wave(4 + core * 1.7, PI_WANDER_PERIOD_MS / 3))
    )
  }
  return Object.entries(readings).map(([path, value]) => ({
    path: `${PI_PREFIX}.${path}` as Path,
    value
  }))
}

export default function (app: ServerAPI): Plugin {
  let timer: ReturnType<typeof setInterval> | undefined
  let ticksSinceVariation = VARIATION_EVERY_TICKS
  let turning = false
  let startedAt = Date.now()
  let autopilotSetting = ''
  let autopilotChangedAt = Date.now()
  let resuming = false
  let stalledPoint = ''
  let stalledSince = 0
  let advancing = false
  let lastPosition: Position | undefined
  let rejoining = false
  let rejoinPending = false
  let nightSince: number | undefined
  let historyTimer: ReturnType<typeof setInterval> | undefined
  let historyStart: ReturnType<typeof setTimeout> | undefined
  const gust: Gust = { speed: 0, direction: 0 }
  let gustedAt = Date.now()
  let depthGrid: DepthGrid | undefined
  let sounderTimer: ReturnType<typeof setInterval> | undefined
  const sounder = new Sounder()

  function letTheWindGust(delta: Delta, next: (delta: Delta) => void) {
    for (const update of delta.updates) {
      if (update.$source !== SIMULATOR_ID || !('values' in update)) continue
      if (!update.values.some((v) => v.path === 'environment.wind.speedTrue'))
        continue
      const now = Date.now()
      const dtS = Math.min((now - gustedAt) / 1000, GUST_RETURN_S)
      gustedAt = now
      gust.speed = nextGust(gust.speed, dtS)
      gust.direction = nextGust(gust.direction, dtS)
      const own = (path: string) =>
        update.values.find((v) => v.path === path)?.value ??
        app.getSelfPath(`${path}.value`)
      update.values = gustWind(
        update.values,
        gust,
        own('navigation.headingTrue'),
        own('navigation.speedThroughWater')
      ) as typeof update.values
    }
    next(delta)
  }

  function selfPosition() {
    // a position the server lost is null
    const position = app.getSelfPath('navigation.position.value') as
      Position | null | undefined
    return position ?? undefined
  }

  function publishVariation() {
    const position = selfPosition()
    if (!position) return
    ticksSinceVariation = 0
    app.handleMessage(PLUGIN_ID, {
      updates: [
        {
          values: [
            {
              path: 'navigation.magneticVariation' as Path,
              value: degToRad(magvar(position.latitude, position.longitude))
            }
          ]
        }
      ]
    })
  }

  function publishPiHealth(time = Date.now()) {
    app.handleMessage(PLUGIN_ID, {
      updates: [
        {
          timestamp: new Date(time).toISOString() as Timestamp,
          values: piReadings(time, startedAt - PI_UPTIME_AT_START_MS)
        }
      ]
    })
  }

  function piHistoryTimes(now: number) {
    const times: number[] = []
    PI_HISTORY.forEach(({ fromMs, stepMs }, i) => {
      const untilMs = PI_HISTORY[i + 1]?.fromMs ?? 0
      for (let ago = fromMs; ago > untilMs; ago -= stepMs) times.push(now - ago)
    })
    return times
  }

  function startPiHistory() {
    const times = piHistoryTimes(Date.now())
    historyTimer = setInterval(() => {
      const time = times.shift()
      if (time !== undefined) publishPiHealth(time)
      if (times.length === 0) stopPiHistory()
    }, PI_HISTORY_PACE_MS)
  }

  function stopPiHistory() {
    if (historyTimer) clearInterval(historyTimer)
    historyTimer = undefined
  }

  function wander(
    { base, swing }: { base: number; swing: number },
    phase: number
  ) {
    const elapsed = Date.now() - startedAt
    return (
      base +
      swing * Math.sin((2 * Math.PI * elapsed) / POLAR_WANDER_PERIOD_MS + phase)
    )
  }

  function publishPolarPerformance() {
    const stw = app.getSelfPath('navigation.speedThroughWater.value')
    const twa = app.getSelfPath('environment.wind.angleTrueWater.value')
    if (typeof stw !== 'number' || typeof twa !== 'number' || stw <= 0) return
    const speedRatio = wander(POLAR_RATIOS.speed, 0)
    const vmgRatio = wander(POLAR_RATIOS.vmg, 2)
    const vmg = stw * Math.abs(Math.cos(twa))
    app.handleMessage(PLUGIN_ID, {
      updates: [
        {
          values: [
            { path: 'performance.polarSpeed' as Path, value: stw / speedRatio },
            { path: 'performance.polarSpeedRatio' as Path, value: speedRatio },
            {
              path: 'performance.polarVelocityMadeGood' as Path,
              value: vmg / vmgRatio
            },
            {
              path: 'performance.polarVelocityMadeGoodRatio' as Path,
              value: vmgRatio
            }
          ]
        }
      ]
    })
  }

  // Below the transducer is what a sounder measures; below the surface is
  // what the depth widget and the tide plugin read.
  function sound() {
    const position = selfPosition()
    const charted =
      depthGrid &&
      position &&
      chartedDepth(depthGrid, position.latitude, position.longitude)
    if (charted === undefined) {
      sounder.reset()
      return
    }
    const tide = app.getSelfPath('environment.tide.heightNow.value')
    const belowSurface = sounder.next(
      charted,
      typeof tide === 'number' ? tide : 0,
      SOUNDER_MS / 1000
    )
    app.handleMessage(PLUGIN_ID, {
      updates: [
        {
          values: [
            {
              path: 'environment.depth.belowSurface' as Path,
              value: belowSurface
            },
            {
              path: 'environment.depth.belowTransducer' as Path,
              value: Math.max(0, belowSurface - TRANSDUCER_DEPTH_M)
            },
            {
              path: 'environment.depth.surfaceToTransducer' as Path,
              value: TRANSDUCER_DEPTH_M
            }
          ]
        }
      ]
    })
  }

  async function turnRoundAtEnd() {
    if (turning) return
    turning = true
    try {
      // the active route lives in the Course API, not in the data model
      const course = await app.getCourse()
      const route = course.activeRoute
      const waypoint = course.nextPoint?.position
      const position = selfPosition()
      if (!route || !waypoint || !position) return
      if (route.pointIndex < route.pointTotal - 1) return
      // calcValues.distance can still be to the previous point just after
      // the route advances, so measure to the final point itself
      if (distanceM(position, waypoint) > TURN_ROUND_DISTANCE_M) return
      await app.activateRoute({
        href: route.href,
        reverse: !route.reverse,
        pointIndex: 1
      })
    } catch (error) {
      app.error(`Could not turn the demo route round: ${String(error)}`)
    } finally {
      turning = false
    }
  }

  // After a reset the active route still points where the boat stranded, and
  // the way there from the start can cross land. A failed attempt is retried
  // on the next tick, since the jump itself is seen only once.
  async function rejoinRouteAfterReset() {
    const position = selfPosition()
    const previous = lastPosition
    lastPosition = position
    if (
      position &&
      previous &&
      distanceM(previous, position) >= SIMULATOR_RESET_JUMP_M
    )
      rejoinPending = true
    if (rejoining || !rejoinPending || !position) return
    rejoining = true
    try {
      const route = (await app.getCourse()).activeRoute
      if (!route) {
        rejoinPending = false
        return
      }
      const id = route.href.split('/').pop() ?? ''
      const resource = (await app.resourcesApi.getResource(
        'routes',
        id
      )) as RouteResource
      const points = resource.feature.geometry.coordinates.map(
        ([longitude, latitude]) => ({ latitude, longitude })
      )
      if (route.reverse) points.reverse()
      let nearest = 0
      points.forEach((point, index) => {
        if (distanceM(position, point) < distanceM(position, points[nearest]))
          nearest = index
      })
      await app.activateRoute({
        href: route.href,
        reverse: route.reverse,
        pointIndex: Math.min(nearest + 1, points.length - 1)
      })
      rejoinPending = false
    } catch (error) {
      app.error(
        `Could not take the demo route up again after a reset: ${String(error)}`
      )
    } finally {
      rejoining = false
    }
  }

  function arrived() {
    return ARRIVAL_PATHS.some((path) => {
      const notification = app.getSelfPath(`${path}.value`) as
        { state?: string } | null | undefined
      return ARRIVAL_STATES.has(notification?.state ?? '')
    })
  }

  async function advanceStalledRoute() {
    if (advancing || !followsRoute() || !arrived()) {
      stalledPoint = ''
      return
    }
    advancing = true
    try {
      const route = (await app.getCourse()).activeRoute
      // the final point is turnRoundAtEnd's
      if (!route || route.pointIndex >= route.pointTotal - 1) return
      const point = `${route.href}:${route.reverse}:${route.pointIndex}`
      if (point !== stalledPoint) {
        stalledPoint = point
        stalledSince = Date.now()
        return
      }
      if (Date.now() - stalledSince < ROUTE_STALL_MS) return
      await app.activateRoute({
        href: route.href,
        reverse: route.reverse,
        pointIndex: route.pointIndex + 1
      })
      stalledPoint = ''
    } catch (error) {
      app.error(`Could not advance the demo route: ${String(error)}`)
    } finally {
      advancing = false
    }
  }

  function followsRoute() {
    return (
      app.getSelfPath('steering.autopilot.mode.value') === 'route' &&
      app.getSelfPath('steering.autopilot.engaged.value') === true
    )
  }

  // The plugin API has no autopilot commands, so the director steers through
  // the REST API with the same login the visitors use.
  async function resumeRoute() {
    const idleSetting = autopilotSetting
    const idleSince = autopilotChangedAt
    const login = await fetch(`${SERVER_URL}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(DEMO_LOGIN)
    })
    if (!login.ok) throw new Error(`login answered ${login.status}`)
    const { token } = (await login.json()) as { token: string }
    // a visitor who steered while the login was under way is not idle
    if (
      currentAutopilotSetting() !== idleSetting ||
      autopilotChangedAt !== idleSince
    )
      return
    const resumed = await fetch(
      `${SERVER_URL}/signalk/v2/api/vessels/self/autopilots/_default/courseCurrentPoint`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` } }
    )
    if (!resumed.ok) throw new Error(`autopilot answered ${resumed.status}`)
    // visitors share the login, so the next one starts from the demo layout
    rmSync(demoUserData(), { recursive: true, force: true })
    seedDemoUser()
  }

  function applicationData() {
    return resolve(app.getDataDirPath(), '../../applicationData')
  }

  function demoUserData() {
    return resolve(applicationData(), 'users', DEMO_LOGIN.username)
  }

  // The demo login gets the SKIP dashboards anonymous visitors see, which
  // SKIP reads from the global scope only for a visitor with no login
  function seedDemoUser() {
    const skip = resolve(applicationData(), 'global/skip')
    const userSkip = resolve(demoUserData(), 'skip')
    if (existsSync(skip) && !existsSync(userSkip))
      cpSync(skip, userSkip, { recursive: true })
  }

  function currentAutopilotSetting() {
    return JSON.stringify(
      AUTOPILOT_PATHS.map((path) => app.getSelfPath(`${path}.value`))
    )
  }

  async function returnToRouteWhenIdle() {
    const setting = currentAutopilotSetting()
    if (setting !== autopilotSetting) {
      autopilotSetting = setting
      autopilotChangedAt = Date.now()
    }
    if (resuming || followsRoute()) return
    if (Date.now() - autopilotChangedAt < VISITOR_IDLE_MS) return
    resuming = true
    try {
      await resumeRoute()
    } catch (error) {
      app.error(
        `Could not take the demo boat back to its route: ${String(error)}`
      )
    } finally {
      autopilotChangedAt = Date.now()
      resuming = false
    }
  }

  // Night mode is one setting for every visitor, so one visitor's night
  // would stay dark for everyone who comes after.
  function returnToDayWhenIdle() {
    if (app.getSelfPath('environment.mode.value') !== 'night') {
      nightSince = undefined
      return
    }
    nightSince ??= Date.now()
    if (Date.now() - nightSince < VISITOR_IDLE_MS) return
    nightSince = undefined
    // Through App Dock's own handler, so the mode keeps one source and a
    // client never gets a stale night next to the day.
    void app.putSelfPath('environment.mode', 'day', () => {})
  }

  function tick() {
    if (ticksSinceVariation >= VARIATION_EVERY_TICKS) publishVariation()
    ticksSinceVariation++
    // live readings would take the recorder's one value per second
    if (!historyTimer) publishPiHealth()
    publishPolarPerformance()
    void turnRoundAtEnd()
    void rejoinRouteAfterReset()
    void advanceStalledRoute()
    void returnToRouteWhenIdle()
    returnToDayWhenIdle()
  }

  return {
    id: PLUGIN_ID,
    name: 'Demo director',
    description:
      'Keeps the demo boat under way: publishes magnetic variation, the computer health, the polar performance and the depth from the chart and the tide, lets the simulated wind gust, turns the active route round at its end, moves it on when it hangs on a passed point, takes it up again from the start after the simulator resets a stranded boat, takes the boat back to the route when visitors stop steering, and switches back to day mode',
    schema: () => ({ type: 'object', properties: {} }),
    start: () => {
      ticksSinceVariation = VARIATION_EVERY_TICKS
      startedAt = Date.now()
      autopilotChangedAt = Date.now()
      stalledPoint = ''
      lastPosition = undefined
      rejoinPending = false
      gustedAt = Date.now()
      app.registerDeltaInputHandler(letTheWindGust)
      depthGrid = loadDepthGrid(app.getDataDirPath())
      seedDemoUser()
      sounder.reset()
      sounderTimer = setInterval(sound, SOUNDER_MS)
      tick()
      historyStart = setTimeout(startPiHistory, PI_HISTORY_DELAY_MS)
      timer = setInterval(tick, TICK_MS)
      app.setPluginStatus('Directing the demo boat')
    },
    stop: () => {
      if (timer) clearInterval(timer)
      timer = undefined
      if (sounderTimer) clearInterval(sounderTimer)
      sounderTimer = undefined
      clearTimeout(historyStart)
      stopPiHistory()
    }
  }
}
