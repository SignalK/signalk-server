import { expect } from 'chai'
import { startServer } from './ts-servertestutilities'
import DeltaCache from '../src/deltacache'

interface DepthConfig {
  sensors: Array<{
    sensorId: string
    $source: string
    fromBow: number | null
    fromCenter: number | null
    fromWaterline: number | null
  }>
}

const KEEL_TRANSDUCER = {
  sensorId: 'keel',
  $source: 'test.35',
  fromBow: 6.5,
  fromCenter: -0.3,
  fromWaterline: 0.7
}

describe('Sensors API - depth', () => {
  it('GET returns no transducers by default', async function () {
    const { selfGetJson, stop } = await startServer()
    try {
      const data = (await selfGetJson('sensors/depth')) as DepthConfig
      expect(data).to.deep.equal({ sensors: [] })
    } finally {
      await stop()
    }
  })

  it('PUT stores the transducers and GET reflects them', async function () {
    const { selfPut, selfGetJson, stop } = await startServer()
    try {
      const second = {
        sensorId: 'forward',
        $source: 'nmea0183.II',
        fromBow: 3,
        fromCenter: 0,
        fromWaterline: null
      }
      const put = await selfPut('sensors/depth', {
        sensors: [KEEL_TRANSDUCER, second]
      })
      expect(put.status).to.equal(200)
      expect(await put.json()).to.deep.equal({ result: 'ok' })

      const data = (await selfGetJson('sensors/depth')) as DepthConfig
      expect(data.sensors).to.deep.equal([KEEL_TRANSDUCER, second])
    } finally {
      await stop()
    }
  })

  it('PUT rejects a duplicate $source with 400', async function () {
    const { selfPut, stop } = await startServer()
    try {
      const put = await selfPut('sensors/depth', {
        sensors: [KEEL_TRANSDUCER, { ...KEEL_TRANSDUCER, sensorId: 'other' }]
      })
      expect(put.status).to.equal(400)
      const body = (await put.json()) as { message: string }
      expect(body.message).to.match(/Duplicate \$source/)
    } finally {
      await stop()
    }
  })

  it('PUT rejects a transducer above the waterline with 400', async function () {
    const { selfPut, stop } = await startServer()
    try {
      const put = await selfPut('sensors/depth', {
        sensors: [{ ...KEEL_TRANSDUCER, fromWaterline: -0.2 }]
      })
      expect(put.status).to.equal(400)
      const body = (await put.json()) as { message: string }
      expect(body.message).to.match(/above the waterline/)
    } finally {
      await stop()
    }
  })

  it('PUT rejects a transducer below the keel with 400', async function () {
    const { selfPut, host, stop } = await startServer()
    try {
      const vesselPut = await fetch(`${host}/skServer/vessel`, {
        method: 'PUT',
        body: JSON.stringify({ length: 20, beam: 6, draft: 1.7 }),
        headers: { 'Content-Type': 'application/json' }
      })
      expect(vesselPut.status).to.equal(200)

      const put = await selfPut('sensors/depth', {
        sensors: [{ ...KEEL_TRANSDUCER, fromWaterline: 2 }]
      })
      expect(put.status).to.equal(400)
      const body = (await put.json()) as { message: string }
      expect(body.message).to.match(/below the draft 1.7/)
    } finally {
      await stop()
    }
  })

  it('DELETE clears the transducers', async function () {
    const { selfPut, selfDelete, selfGetJson, stop } = await startServer()
    try {
      await selfPut('sensors/depth', { sensors: [KEEL_TRANSDUCER] })
      const del = await selfDelete('sensors/depth')
      expect(del.status).to.equal(200)
      const data = (await selfGetJson('sensors/depth')) as DepthConfig
      expect(data.sensors).to.deep.equal([])
    } finally {
      await stop()
    }
  })

  it('lists the sources reporting a depth, without derived ones', async function () {
    const { host, sendADelta, stop } = await startServer()
    try {
      const depthUpdate = (
        $source: string,
        path: string
      ): Record<string, unknown> => ({
        context: 'vessels.self',
        updates: [{ $source, values: [{ path, value: 10 }] }]
      })
      await sendADelta(
        depthUpdate('test.35', 'environment.depth.belowTransducer')
      )
      await sendADelta(depthUpdate('test.II', 'environment.depth.belowKeel'))
      await sendADelta(
        depthUpdate('test.35.derived', 'environment.depth.belowSurface')
      )
      await sendADelta(depthUpdate('test.gps', 'navigation.speedOverGround'))

      const res = await fetch(`${host}/skServer/depthSources`)
      expect(res.status).to.equal(200)
      const sources = (await res.json()) as string[]
      expect(sources).to.deep.equal(['test.35', 'test.II'])
    } finally {
      await stop()
    }
  })

  it('announces the first depth source of a filtered-out stream within seconds', async function () {
    this.timeout(5000)
    const events: Array<{ type: string; data: unknown }> = []
    const cacheApp = {
      selfContext: 'vessels.self',
      signalk: { sources: {} },
      config: {},
      on: () => undefined,
      emit: (name: string, event: { type: string; data: unknown }) => {
        if (name === 'serverevent') events.push(event)
      }
    }
    const streambundle = { keys: { onValue: () => undefined } }
    type CacheCtor = new (app: unknown, streambundle: unknown) => DeltaCache
    const deltaCache = new (DeltaCache as unknown as CacheCtor)(
      cacheApp,
      streambundle
    )

    deltaCache.ingestDelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'test.35',
          timestamp: new Date().toISOString(),
          values: [{ path: 'environment.depth.belowTransducer', value: 10 }]
        }
      ]
    } as Parameters<DeltaCache['ingestDelta']>[0])
    await new Promise((resolve) => setTimeout(resolve, 2500))

    const depthEvents = events.filter((e) => e.type === 'DEPTH_SOURCES')
    expect(depthEvents.map((e) => e.data)).to.deep.equal([['test.35']])
  })
})

describe('depth sensor saves', () => {
  type Rows = Array<{ sensorId: string; $source: string }>
  type Settings = { depthSensors?: Rows }
  const rows = (sensorId: string): Rows => [{ sensorId, $source: 'test.35' }]

  it('lets a later save start from the rows a failed save restored', async function () {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const config = require('../dist/config/config')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { applyDepthSensors } = require('../dist/api/sensors/atomicApply')
    const original = config.writeSettingsFile
    const writes: Array<{ rows?: Rows; cb: (err?: Error) => void }> = []
    config.writeSettingsFile = (
      _app: unknown,
      settings: Settings,
      cb: (err?: Error) => void
    ) => writes.push({ rows: settings.depthSensors, cb })
    try {
      const app = {
        config: { settings: { depthSensors: rows('a') } as Settings },
        emit: () => undefined
      }
      const replies: number[] = []
      const res = () => ({
        headersSent: false,
        status(code: number) {
          replies.push(code)
          return { send: () => undefined }
        },
        json: () => replies.push(200)
      })
      const settle = () => new Promise((resolve) => setImmediate(resolve))

      applyDepthSensors(app, rows('b'), res())
      applyDepthSensors(app, rows('c'), res())
      await settle()
      expect(writes.map((w) => w.rows)).to.deep.equal([rows('b')])

      writes[0].cb(new Error('disk full'))
      await settle()
      expect(writes.map((w) => w.rows)).to.deep.equal([rows('b'), rows('c')])

      writes[1].cb()
      await settle()
      expect(replies).to.deep.equal([500, 200])
      expect(app.config.settings.depthSensors).to.deep.equal(rows('c'))
    } finally {
      config.writeSettingsFile = original
    }
  })
})
