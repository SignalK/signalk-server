import { strict as assert } from 'node:assert'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it, mock } from 'node:test'
import type { Plugin, ServerAPI } from '@signalk/server-api'
import { magvar } from 'magvar'
import director, { DEMO_LOGIN, gustWind, nextGust } from './index.ts'

const FINAL_WAYPOINT = { latitude: 53.296, longitude: 5.086 }
// about 110 m south of the final waypoint
const NEAR_FINAL = { latitude: 53.295, longitude: 5.086 }
// about 1.1 km south of it
const FAR_FROM_FINAL = { latitude: 53.286, longitude: 5.086 }

// the start of the demo route at Harlingen, then on towards Vlieland
const ROUTE_COORDINATES = [
  [5.39095, 53.17843],
  [5.34548, 53.18869],
  [5.32517, 53.18923],
  [5.31898, 53.19111],
  [5.086, 53.296]
]
// off the middle of the route, so the forward and the reversed order differ
const NEAR_SECOND_POINT = { latitude: 53.18869, longitude: 5.34548 }

interface RouteState {
  pointIndex: number
  pointTotal: number
  reverse: boolean
}

function fakeApp(
  route: RouteState,
  position: typeof FINAL_WAYPOINT,
  selfValues: Record<string, unknown> = {},
  configDir = tmpdir()
) {
  const activated: unknown[] = []
  const messages: unknown[] = []
  const puts: unknown[] = []
  const app = {
    getSelfPath: (path: string) => selfValues[path] ?? position,
    handleMessage: (_id: string, delta: unknown) => {
      messages.push(delta)
    },
    putSelfPath: async (path: string, value: unknown) => {
      puts.push({ path, value })
    },
    setPluginStatus: () => {},
    registerDeltaInputHandler: () => {},
    getDataDirPath: () => join(configDir, 'plugin-config-data', 'director'),
    error: (msg: string) => assert.fail(msg),
    getCourse: async () => ({
      activeRoute: { href: '/resources/routes/demo', ...route },
      nextPoint: { position: FINAL_WAYPOINT }
    }),
    activateRoute: async (dest: unknown) => {
      activated.push(dest)
    },
    resourcesApi: {
      getResource: async () => ({
        feature: { geometry: { coordinates: ROUTE_COORDINATES } }
      })
    }
  }
  return { app: app as unknown as ServerAPI, activated, messages, puts }
}

describe('demo director', () => {
  let plugin: Plugin | undefined

  afterEach(() => {
    plugin?.stop()
    mock.reset()
    mock.timers.reset()
  })

  async function runFirstTick(app: ServerAPI) {
    plugin = director(app)
    await plugin.start({}, () => {})
    await new Promise((resolve) => setImmediate(resolve))
  }

  for (const reverse of [false, true]) {
    it(`turns a ${reverse ? 'reversed' : 'forward'} route round near its final waypoint`, async () => {
      const { app, activated } = fakeApp(
        { pointIndex: 4, pointTotal: 5, reverse },
        NEAR_FINAL
      )
      await runFirstTick(app)
      assert.deepEqual(activated, [
        { href: '/resources/routes/demo', reverse: !reverse, pointIndex: 1 }
      ])
    })
  }

  function published(messages: unknown[], path: string) {
    const values = messages.flatMap(
      (m) =>
        (m as { updates: { values: { path: string; value: unknown }[] }[] })
          .updates[0].values
    )
    return values.filter((v) => v.path === path).map((v) => v.value)
  }

  it('publishes the magnetic variation at the boat on the first tick', async () => {
    const { app, messages } = fakeApp(
      { pointIndex: 3, pointTotal: 5, reverse: false },
      NEAR_FINAL
    )
    await runFirstTick(app)
    assert.deepEqual(published(messages, 'navigation.magneticVariation'), [
      (magvar(NEAR_FINAL.latitude, NEAR_FINAL.longitude) * Math.PI) / 180
    ])
  })

  it('publishes a Pi health reading in Signal K units', async () => {
    const { app, messages } = fakeApp(
      { pointIndex: 3, pointTotal: 5, reverse: false },
      NEAR_FINAL
    )
    await runFirstTick(app)
    const [kelvin] = published(messages, 'environment.rpi.cpu.temperature')
    assert.ok(typeof kelvin === 'number' && kelvin > 320 && kelvin < 335)
    const [cpu] = published(messages, 'environment.rpi.cpu.utilisation')
    assert.ok(typeof cpu === 'number' && cpu > 0 && cpu < 1)
  })

  it('fills in a week of Pi history, slowly, after the first live readings', async () => {
    mock.timers.enable({
      apis: ['Date', 'setInterval', 'setTimeout'],
      now: 1e12
    })
    const { app, messages } = fakeApp(
      { pointIndex: 3, pointTotal: 5, reverse: false },
      NEAR_FINAL,
      {
        'steering.autopilot.mode.value': 'route',
        'steering.autopilot.engaged.value': true
      }
    )
    plugin = director(app)
    await plugin.start({}, () => {})
    // timers set while ticking run from the next tick on
    for (let s = 0; s < 10 * 60; s++) mock.timers.tick(1000)
    const HOUR = 3600 * 1000
    // the history starts 30 s after the plugin
    const START = 1e12 + 30 * 1000
    const readings = messages.flatMap((m) => {
      const update = (
        m as {
          updates: {
            timestamp?: string
            values: { path: string; value: number }[]
          }[]
        }
      ).updates[0]
      const uptime = update.values.find(
        (v) => v.path === 'environment.rpi.uptime'
      )
      return uptime && update.timestamp
        ? [{ time: Date.parse(update.timestamp), uptime: uptime.value }]
        : []
    })
    const history = readings.filter((r) => r.time < 1e12)
    assert.equal(history.length, 144 + 144)
    assert.equal(history[0].time, START - 7 * 24 * HOUR)
    assert.equal(history[144].time, START - 24 * HOUR)
    for (let i = 1; i < history.length; i++) {
      assert.ok(history[i].time > history[i - 1].time)
      assert.ok(history[i].uptime > history[i - 1].uptime)
    }
    assert.ok(history[0].uptime > 0)
    // a live reading came first, so the recorder knows the paths
    assert.ok(readings[0].time >= 1e12)
    for (const core of [0, 1, 2, 3]) {
      for (const value of published(
        messages,
        `environment.rpi.cpu.core.${core}.utilisation`
      )) {
        assert.ok(typeof value === 'number' && value >= 0 && value <= 1)
      }
    }
  })

  it('publishes polar speeds that match the boat speed and the ratio', async () => {
    const stw = 3
    const { app, messages } = fakeApp(
      { pointIndex: 3, pointTotal: 5, reverse: false },
      NEAR_FINAL,
      {
        'navigation.speedThroughWater.value': stw,
        'environment.wind.angleTrueWater.value': Math.PI / 3
      }
    )
    await runFirstTick(app)
    const [ratio] = published(messages, 'performance.polarSpeedRatio')
    const [polarSpeed] = published(messages, 'performance.polarSpeed')
    assert.ok(typeof ratio === 'number' && ratio > 0.8 && ratio < 1.05)
    assert.ok(typeof polarSpeed === 'number')
    assert.ok(Math.abs(polarSpeed * ratio - stw) < 1e-9)
    const [vmgRatio] = published(
      messages,
      'performance.polarVelocityMadeGoodRatio'
    )
    const [polarVmg] = published(messages, 'performance.polarVelocityMadeGood')
    assert.ok(typeof vmgRatio === 'number' && typeof polarVmg === 'number')
    assert.ok(Math.abs(polarVmg * vmgRatio - stw * 0.5) < 1e-9)
  })

  it('publishes no polar performance without boat speed and wind', async () => {
    const { app, messages } = fakeApp(
      { pointIndex: 3, pointTotal: 5, reverse: false },
      NEAR_FINAL
    )
    await runFirstTick(app)
    assert.deepEqual(published(messages, 'performance.polarSpeedRatio'), [])
  })

  it('keeps the route while the boat is short of the final waypoint', async () => {
    const { app, activated } = fakeApp(
      { pointIndex: 4, pointTotal: 5, reverse: false },
      FAR_FROM_FINAL
    )
    await runFirstTick(app)
    assert.deepEqual(activated, [])
  })

  it('keeps the route before its final leg', async () => {
    const { app, activated } = fakeApp(
      { pointIndex: 3, pointTotal: 5, reverse: false },
      NEAR_FINAL
    )
    await runFirstTick(app)
    assert.deepEqual(activated, [])
  })

  describe('when the route hangs on a passed point', () => {
    const TICK = 5000
    const STALL = 30 * 1000
    const ON_ROUTE = {
      'steering.autopilot.mode.value': 'route',
      'steering.autopilot.engaged.value': true,
      'notifications.navigation.course.perpendicularPassed.value': {
        state: 'alert'
      }
    }

    async function runFor(app: ServerAPI, ms: number) {
      mock.timers.enable({ apis: ['Date', 'setInterval'] })
      plugin = director(app)
      await plugin.start({}, () => {})
      for (let t = 0; t < ms; t += TICK) {
        mock.timers.tick(TICK)
        for (let i = 0; i < 3; i++) {
          await new Promise((resolve) => setImmediate(resolve))
        }
      }
    }

    it('moves the route on to the next point', async () => {
      const { app, activated } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        ON_ROUTE
      )
      await runFor(app, STALL + TICK)
      assert.deepEqual(activated, [
        { href: '/resources/routes/demo', reverse: false, pointIndex: 3 }
      ])
    })

    it('gives the autopilot time to advance first', async () => {
      const { app, activated } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        ON_ROUTE
      )
      await runFor(app, STALL - TICK)
      assert.deepEqual(activated, [])
    })

    it('leaves the route alone while a visitor steers', async () => {
      const { app, activated } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        { ...ON_ROUTE, 'steering.autopilot.mode.value': 'compass' }
      )
      await runFor(app, STALL + TICK)
      assert.deepEqual(activated, [])
    })

    it('leaves the final point to the turn round', async () => {
      const { app, activated } = fakeApp(
        { pointIndex: 4, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        ON_ROUTE
      )
      await runFor(app, STALL + TICK)
      assert.deepEqual(activated, [])
    })

    it('starts the wait again after a restart', async () => {
      const { app, activated } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        ON_ROUTE
      )
      await runFor(app, STALL - TICK)
      plugin?.stop()
      await plugin?.start({}, () => {})
      for (let t = 0; t < 2 * TICK; t += TICK) {
        mock.timers.tick(TICK)
        for (let i = 0; i < 3; i++) {
          await new Promise((resolve) => setImmediate(resolve))
        }
      }
      assert.deepEqual(activated, [])
    })

    it('leaves the route alone without an arrival', async () => {
      const { app, activated } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        {
          ...ON_ROUTE,
          'notifications.navigation.course.perpendicularPassed.value': {
            state: 'normal'
          }
        }
      )
      await runFor(app, STALL + TICK)
      assert.deepEqual(activated, [])
    })
  })

  describe('when the simulator resets a stranded boat', () => {
    const TICK = 5000
    const POSITION = 'navigation.position.value'

    async function tickWith(app: ServerAPI, ticks: number) {
      for (let t = 0; t < ticks; t++) {
        mock.timers.tick(TICK)
        for (let i = 0; i < 3; i++) {
          await new Promise((resolve) => setImmediate(resolve))
        }
      }
    }

    async function strandThenReset(
      reverse: boolean,
      to: typeof FINAL_WAYPOINT
    ) {
      const values: Record<string, unknown> = { [POSITION]: FAR_FROM_FINAL }
      const fake = fakeApp(
        { pointIndex: 3, pointTotal: 5, reverse },
        FAR_FROM_FINAL,
        values
      )
      mock.timers.enable({ apis: ['Date', 'setInterval'] })
      plugin = director(fake.app)
      await plugin.start({}, () => {})
      await tickWith(fake.app, 1)
      values[POSITION] = to
      await tickWith(fake.app, 1)
      return fake
    }

    it('takes the route up again from the point after the start', async () => {
      const { activated } = await strandThenReset(false, NEAR_SECOND_POINT)
      assert.deepEqual(activated, [
        { href: '/resources/routes/demo', reverse: false, pointIndex: 2 }
      ])
    })

    it('counts the points of a reversed route from its far end', async () => {
      const { activated } = await strandThenReset(true, NEAR_SECOND_POINT)
      assert.deepEqual(activated, [
        { href: '/resources/routes/demo', reverse: true, pointIndex: 4 }
      ])
    })

    it('tries again on the next tick when the route cannot be read', async () => {
      const values: Record<string, unknown> = { [POSITION]: FAR_FROM_FINAL }
      const fake = fakeApp(
        { pointIndex: 3, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        values
      )
      const errors: string[] = []
      const app = fake.app as unknown as {
        error: (msg: string) => void
        resourcesApi: { getResource: () => Promise<unknown> }
      }
      app.error = (msg) => errors.push(msg)
      const getResource = app.resourcesApi.getResource
      let failures = 1
      app.resourcesApi.getResource = () =>
        failures-- > 0 ? Promise.reject(new Error('not ready')) : getResource()
      mock.timers.enable({ apis: ['Date', 'setInterval'] })
      plugin = director(fake.app)
      await plugin.start({}, () => {})
      await tickWith(fake.app, 1)
      values[POSITION] = NEAR_SECOND_POINT
      await tickWith(fake.app, 2)
      assert.equal(errors.length, 1)
      assert.deepEqual(fake.activated, [
        { href: '/resources/routes/demo', reverse: false, pointIndex: 2 }
      ])
    })

    it('leaves the route alone while the boat sails on', async () => {
      const { activated } = await strandThenReset(false, {
        latitude: FAR_FROM_FINAL.latitude + 0.001,
        longitude: FAR_FROM_FINAL.longitude
      })
      assert.deepEqual(activated, [])
    })
  })

  describe('when a visitor switches to night mode', () => {
    const FIVE_MINUTES = 5 * 60 * 1000
    const TICK = 5000

    it('switches back to day after five minutes', async () => {
      mock.timers.enable({ apis: ['Date', 'setInterval'] })
      const values: Record<string, unknown> = {
        'environment.mode.value': 'night',
        // a boat on its route needs no help from the director
        'steering.autopilot.mode.value': 'route',
        'steering.autopilot.engaged.value': true
      }
      const { app, puts } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        values
      )
      plugin = director(app)
      await plugin.start({}, () => {})
      mock.timers.tick(FIVE_MINUTES - TICK)
      assert.deepEqual(puts, [])
      mock.timers.tick(TICK)
      assert.deepEqual(puts, [{ path: 'environment.mode', value: 'day' }])
    })

    it('starts counting again after a switch to day', async () => {
      mock.timers.enable({ apis: ['Date', 'setInterval'] })
      const values: Record<string, unknown> = {
        'environment.mode.value': 'night',
        // a boat on its route needs no help from the director
        'steering.autopilot.mode.value': 'route',
        'steering.autopilot.engaged.value': true
      }
      const { app, puts } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        values
      )
      plugin = director(app)
      await plugin.start({}, () => {})
      mock.timers.tick(FIVE_MINUTES - TICK)
      values['environment.mode.value'] = 'day'
      mock.timers.tick(TICK)
      values['environment.mode.value'] = 'night'
      mock.timers.tick(FIVE_MINUTES - TICK)
      assert.deepEqual(puts, [])
    })
  })

  describe('when a visitor steers', () => {
    const FIVE_MINUTES = 5 * 60 * 1000
    const TICK = 5000

    function steeredBy(mode: string, engaged = true) {
      return {
        'steering.autopilot.mode.value': mode,
        'steering.autopilot.engaged.value': engaged,
        'steering.autopilot.state.value': engaged ? 'auto' : 'standby',
        'steering.autopilot.target.value': 1.2
      }
    }

    function fakeServer() {
      const calls: { url: string; init?: RequestInit }[] = []
      mock.method(
        globalThis,
        'fetch',
        async (url: string, init?: RequestInit) => {
          calls.push({ url, init })
          return url.endsWith('/auth/login')
            ? Response.json({ token: 'demo-token' })
            : Response.json({ state: 'COMPLETED' })
        }
      )
      return calls
    }

    async function startAt(app: ServerAPI) {
      mock.timers.enable({ apis: ['Date', 'setInterval'] })
      plugin = director(app)
      await plugin.start({}, () => {})
    }

    async function advance(ms: number) {
      mock.timers.tick(ms)
      for (let i = 0; i < 5; i++) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    }

    it('takes the boat back to the route after five idle minutes', async () => {
      const configDir = mkdtempSync(join(tmpdir(), 'director-'))
      const userData = join(
        configDir,
        'applicationData/users',
        DEMO_LOGIN.username
      )
      mkdirSync(userData, { recursive: true })
      const calls = fakeServer()
      const { app } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        steeredBy('compass'),
        configDir
      )
      await startAt(app)
      await advance(FIVE_MINUTES - TICK)
      assert.equal(calls.length, 0)
      await advance(TICK)
      assert.deepEqual(
        calls.map((c) => c.url.replace(/^http:\/\/[^/]+/, '')),
        [
          '/signalk/v1/auth/login',
          '/signalk/v2/api/vessels/self/autopilots/_default/courseCurrentPoint'
        ]
      )
      assert.deepEqual(JSON.parse(String(calls[0].init?.body)), DEMO_LOGIN)
      assert.deepEqual(calls[1].init?.headers, {
        Authorization: 'Bearer demo-token'
      })
      assert.equal(existsSync(userData), false)
    })

    it('gives the next visitor the demo dashboards again', async () => {
      const configDir = mkdtempSync(join(tmpdir(), 'director-'))
      const globalSkip = join(configDir, 'applicationData/global/skip')
      mkdirSync(globalSkip, { recursive: true })
      writeFileSync(join(globalSkip, '11.0.0.json'), '{"default":{}}')
      const userSkip = join(
        configDir,
        'applicationData/users',
        DEMO_LOGIN.username,
        'skip/11.0.0.json'
      )
      fakeServer()
      const { app } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        steeredBy('compass'),
        configDir
      )
      await startAt(app)
      assert.equal(readFileSync(userSkip, 'utf8'), '{"default":{}}')
      writeFileSync(userSkip, '{"default":{"changed":true}}')
      await advance(FIVE_MINUTES)
      assert.equal(readFileSync(userSkip, 'utf8'), '{"default":{}}')
    })

    it('stays off the autopilot when the visitor steers during the login', async () => {
      const values = steeredBy('compass')
      const calls: string[] = []
      let answerLogin = () => {}
      mock.method(globalThis, 'fetch', async (url: string) => {
        calls.push(url.replace(/^http:\/\/[^/]+/, ''))
        if (!url.endsWith('/auth/login')) return Response.json({})
        await new Promise<void>((resolve) => {
          answerLogin = resolve
        })
        return Response.json({ token: 'demo-token' })
      })
      const { app } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        values
      )
      await startAt(app)
      await advance(FIVE_MINUTES)
      assert.deepEqual(calls, ['/signalk/v1/auth/login'])
      values['steering.autopilot.target.value'] = 1.4
      answerLogin()
      await advance(0)
      assert.deepEqual(calls, ['/signalk/v1/auth/login'])
    })

    it('stays off the autopilot when a tick sees the visitor steer during the login', async () => {
      const values = steeredBy('compass')
      const calls: string[] = []
      let answerLogin = () => {}
      mock.method(globalThis, 'fetch', async (url: string) => {
        calls.push(url.replace(/^http:\/\/[^/]+/, ''))
        if (!url.endsWith('/auth/login')) return Response.json({})
        await new Promise<void>((resolve) => {
          answerLogin = resolve
        })
        return Response.json({ token: 'demo-token' })
      })
      const { app } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        values
      )
      await startAt(app)
      await advance(FIVE_MINUTES)
      values['steering.autopilot.target.value'] = 1.4
      await advance(TICK)
      answerLogin()
      await advance(0)
      assert.deepEqual(calls, ['/signalk/v1/auth/login'])
    })

    it('waits while the visitor keeps adjusting the autopilot', async () => {
      const calls = fakeServer()
      const values = steeredBy('compass')
      const { app } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        values
      )
      await startAt(app)
      await advance(FIVE_MINUTES - TICK)
      values['steering.autopilot.target.value'] = 1.4
      await advance(FIVE_MINUTES - TICK)
      assert.equal(calls.length, 0)
    })

    it('leaves a boat alone that already follows the route', async () => {
      const calls = fakeServer()
      const { app } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        steeredBy('route')
      )
      await startAt(app)
      await advance(2 * FIVE_MINUTES)
      assert.equal(calls.length, 0)
    })

    it('takes back a boat left in standby', async () => {
      const calls = fakeServer()
      const { app } = fakeApp(
        { pointIndex: 2, pointTotal: 5, reverse: false },
        FAR_FROM_FINAL,
        steeredBy('route', false)
      )
      await startAt(app)
      await advance(FIVE_MINUTES)
      assert.equal(calls.length, 2)
    })
  })
})

describe('wind gusts', () => {
  const WIND = [
    { path: 'environment.wind.speedTrue', value: 8 },
    { path: 'environment.wind.directionTrue', value: Math.PI / 2 },
    { path: 'environment.wind.angleTrueWater', value: 0 },
    { path: 'environment.wind.speedApparent', value: 8 },
    { path: 'environment.wind.angleApparent', value: 0 },
    { path: 'navigation.headingTrue', value: 0 }
  ]

  function valueOf(values: { path: string; value: unknown }[], path: string) {
    return values.find((v) => v.path === path)?.value as number
  }

  it('keeps the wind as it is without a gust', () => {
    const gusted = gustWind(WIND, { speed: 0, direction: 0 }, 0, 0)
    assert.equal(valueOf(gusted, 'environment.wind.speedTrue'), 8)
    assert.equal(valueOf(gusted, 'environment.wind.directionTrue'), Math.PI / 2)
    assert.equal(
      valueOf(gusted, 'environment.wind.angleTrueWater'),
      Math.PI / 2
    )
  })

  it('gusts by at most 10 % and 10 degrees', () => {
    const gusted = gustWind(WIND, { speed: 1, direction: -1 }, 0, 0)
    assert.ok(
      Math.abs(valueOf(gusted, 'environment.wind.speedTrue') - 8.8) < 1e-9
    )
    const direction = valueOf(gusted, 'environment.wind.directionTrue')
    assert.ok(Math.abs(direction - (Math.PI / 2 - (10 * Math.PI) / 180)) < 1e-9)
  })

  it('derives the apparent wind from the gusting true wind', () => {
    // wind from straight ahead, boat making 2 m/s into it
    const ahead = [
      { path: 'environment.wind.speedTrue', value: 5 },
      { path: 'environment.wind.directionTrue', value: 0 },
      { path: 'environment.wind.speedApparent', value: 0 },
      { path: 'environment.wind.angleApparent', value: 0 }
    ]
    const gusted = gustWind(ahead, { speed: 0, direction: 0 }, 0, 2)
    assert.ok(
      Math.abs(valueOf(gusted, 'environment.wind.speedApparent') - 7) < 1e-9
    )
    assert.ok(
      Math.abs(valueOf(gusted, 'environment.wind.angleApparent')) < 1e-9
    )
  })

  it('leaves values without true wind alone', () => {
    const other = [{ path: 'navigation.headingTrue', value: 1 }]
    assert.deepEqual(gustWind(other, { speed: 1, direction: 1 }, 0, 0), other)
  })

  it('drifts back towards calm and stays within bounds', () => {
    assert.ok(nextGust(1, 1, () => 0.5) < 1)
    assert.ok(nextGust(-1, 1, () => 0.5) > -1)
    let gust = 0
    for (let i = 0; i < 1000; i++) {
      gust = nextGust(gust, 1, () => 1)
      assert.ok(gust <= 1)
    }
  })
})
