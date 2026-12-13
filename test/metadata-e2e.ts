import { expect } from 'chai'
import { getMetadata, metadataRegistry } from '@signalk/path-metadata'
import {
  getAdminToken,
  getReadOnlyToken,
  getWriteToken,
  LIMITED_USER_NAME,
  sendDelta,
  serverTestConfigDirectory,
  startServerFromConfigP,
  startServerP,
  WsPromiser
} from './servertestutilities'
import {
  awaitPutSuccess,
  freeport,
  SERVER_START_TIMEOUT
} from './ts-servertestutilities'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { rimraf } from 'rimraf'
import { SERVERSTATEDIRNAME } from '../src/serverstate/store'
import DeltaEditor from '../src/deltaeditor'
import { saveUserPreferences } from '../dist/unitpreferences/loader'
import { DisplayUnitsMetadata } from '../src/unitpreferences/types'

const TEST_PATH_DOTS = 'a.test.path'
const TEST_PATH_SLASHES = 'a/test/path'
// A speed path no other suite reads: meta deltas land in a process-wide
// registry that outlives the server they were sent to.
const SPEED_PATH_DOTS = 'performance.velocityMadeGoodToWaypoint'
const SPEED_PATH_SLASHES = 'performance/velocityMadeGoodToWaypoint'

// A metadata PUT answers 202 before it persists anything; the write is done
// once the request the response links to leaves PENDING.
const REQUEST_DEADLINE_MS = 5000
const REQUEST_POLL_MS = 10
// WsPromiser resolves 'timeout' after this much silence.
const WS_MESSAGE_TIMEOUT_MS = 500

type ServerHandle = { stop: () => Promise<unknown> }

const emptyConfigDirectory = () =>
  Promise.all(
    [SERVERSTATEDIRNAME, 'resources', 'plugin-config-data', 'baseDeltas.json']
      .map((subDir) => path.join(serverTestConfigDirectory(), subDir))
      .map((dir) => rimraf(dir))
  )

describe('Metadata end to end', function () {
  this.timeout(SERVER_START_TIMEOUT)

  let port: number
  let server: ServerHandle
  let v1Api: string

  const getV1 = (p: string) => fetch(`${v1Api}${p}`)
  const selfGetMetaJson = () =>
    getV1(`/vessels/self/${TEST_PATH_SLASHES}/meta`).then((r) => r.json())
  const selfPutV1 = (p: string, body: object) =>
    fetch(`${v1Api}/vessels/self/${p}`, {
      method: 'PUT',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' }
    })
  const createMetaWsPromiser = () =>
    new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )

  // Each start takes a new port: fetch would otherwise reuse a pooled
  // keep-alive connection that the stopped server has already closed.
  const startServer = async () => {
    port = await freeport()
    v1Api = `http://localhost:${port}/signalk/v1/api`
    server = await startServerP(port, false, {
      settings: {
        interfaces: {
          plugins: false
        }
      }
    })
  }
  const restartServer = async () => {
    await server.stop()
    await startServer()
  }

  before(async () => {
    await emptyConfigDirectory()
    await startServer()
  })

  after(async () => {
    await server.stop()
  })

  it('sends metadata via websocket, retrieves it over HTTP, adds zones via PUT, receives zones update via websocket, persists across restart, and merges additional metadata', async () => {
    // 1. Send metadata for a.test.path with units=V via websocket
    const sender = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&metaDeltas=none&sendCachedValues=false`
    )
    await sender.nextMsg() // hello

    await sender.send({
      context: 'vessels.self',
      updates: [
        {
          meta: [
            {
              path: TEST_PATH_DOTS,
              value: { units: 'V' }
            }
          ]
        }
      ]
    })

    // 2. Assert that retrieving metadata over HTTP includes the unit
    const meta1 = await selfGetMetaJson()
    expect(meta1).to.have.property('units', 'V')
    console.log(JSON.stringify(meta1, null, 2))

    // 3. Connect a websocket client that receives meta updates
    const metaReceiver = createMetaWsPromiser()
    await metaReceiver.nextMsg() // hello

    // 4. Simulate a user specifying a zone for high voltage above 14.4V
    const zones = [
      {
        lower: 14.4,
        state: 'alarm',
        message: 'High voltage'
      }
    ]
    // Set up the message promise before triggering the PUT
    const metaMsgPromise = metaReceiver.nextMsg()
    const putResult = await selfPutV1(`${TEST_PATH_SLASHES}/meta/zones`, {
      value: zones
    })
    expect(putResult.status).to.equal(202)

    // 5. Assert that the connected websocket client receives metadata update with zones and unit
    const metaMsg = await metaMsgPromise
    expect(metaMsg).to.not.equal('timeout')
    const metaDelta = JSON.parse(metaMsg)
    expect(metaDelta).to.have.property('updates')
    const metaUpdate = metaDelta.updates[0].meta[0]
    expect(metaUpdate.path).to.equal(TEST_PATH_DOTS)
    expect(metaUpdate.value).to.have.property('units', 'V')
    expect(metaUpdate.value).to.have.property('zones').that.is.an('array')
    expect(metaUpdate.value.zones[0]).to.deep.include({
      lower: 14.4,
      state: 'alarm',
      message: 'High voltage'
    })

    // 6. Restart the server and assert metadata persists
    await restartServer()

    const meta2 = await selfGetMetaJson()
    expect(meta2).to.have.property('units', 'V')
    expect(meta2).to.have.property('zones').that.is.an('array')
    expect(meta2.zones[0]).to.deep.include({
      lower: 14.4,
      state: 'alarm',
      message: 'High voltage'
    })

    // 7. Send additional metadata (description) via websocket
    const sender2 = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&metaDeltas=none&sendCachedValues=false`
    )
    await sender2.nextMsg() // hello

    await sender2.send({
      context: 'vessels.self',
      updates: [
        {
          meta: [
            {
              path: TEST_PATH_DOTS,
              value: { description: 'A test path' }
            }
          ]
        }
      ]
    })

    // 8. Assert that retrieving metadata over HTTP includes unit, zones, and description
    const meta3 = await selfGetMetaJson()
    expect(meta3).to.have.property('units', 'V')
    expect(meta3).to.have.property('zones').that.is.an('array')
    expect(meta3.zones[0]).to.deep.include({
      lower: 14.4,
      state: 'alarm',
      message: 'High voltage'
    })
    expect(meta3).to.have.property('description', 'A test path')
  })

  it('sends the metadata of a top-level path to a stream that asks for metadata', async () => {
    const rootPath = 'rootMetaTestPath'
    const deltaUrl = `http://localhost:${port}/signalk/v1/api/_test/delta`
    // Stored before the stream connects, so only the value can bring the
    // metadata to it.
    await sendDelta(
      {
        context: 'vessels.self',
        updates: [
          { meta: [{ path: rootPath, value: { updateContract: 'event' } }] }
        ]
      },
      deltaUrl
    )

    const receiver = createMetaWsPromiser()
    await receiver.nthMessage(1) // hello
    await sendDelta(
      {
        context: 'vessels.self',
        updates: [{ values: [{ path: rootPath, value: 'France' }] }]
      },
      deltaUrl
    )

    let metaValue: Record<string, unknown> | undefined
    for (let n = 2; !metaValue; n++) {
      const delta = JSON.parse(await receiver.nthMessage(n))
      metaValue = delta.updates
        ?.flatMap((u: { meta?: object[] }) => u.meta ?? [])
        .find((m: { path: string }) => m.path === rootPath)?.value
    }
    receiver.close()
    expect(metaValue).to.have.property('updateContract', 'event')
  })

  it('deletes a metadata field and it does not reappear', async () => {
    const zones = [{ lower: 14.4, state: 'alarm', message: 'High voltage' }]
    const setupResult = await selfPutV1(`${TEST_PATH_SLASHES}/meta/zones`, {
      value: zones
    })
    await awaitPutSuccess(port, setupResult)

    const metaBefore = await selfGetMetaJson()
    expect(metaBefore).to.have.property('zones')

    const deleteResult = await fetch(
      `${v1Api}/vessels/self/${TEST_PATH_SLASHES}/meta/zones`,
      { method: 'DELETE' }
    )
    expect(deleteResult.status).to.equal(202)

    const metaAfterDelete = await selfGetMetaJson()
    expect(metaAfterDelete).to.not.have.property('zones')

    const putResult = await selfPutV1(`${TEST_PATH_SLASHES}/meta/description`, {
      value: 'Updated description'
    })
    expect(putResult.status).to.equal(202)

    const metaAfterPut = await selfGetMetaJson()
    expect(metaAfterPut).to.not.have.property('zones')
    expect(metaAfterPut).to.have.property('description', 'Updated description')

    await restartServer()

    const metaAfterRestart = await selfGetMetaJson()
    expect(metaAfterRestart).to.not.have.property('zones')
    expect(metaAfterRestart).to.have.property(
      'description',
      'Updated description'
    )
  })

  it('allows renderer changes when security is disabled', async () => {
    const renderer = {
      name: 'SimpleHTML',
      options: { html: '<b>{{value}}</b>' }
    }
    await awaitPutSuccess(
      port,
      await selfPutV1('a/test/unsecuredRenderer/meta/renderer', {
        value: renderer
      })
    )
    expect(
      (
        getMetadata('vessels.self.a.test.unsecuredRenderer') as
          { renderer?: unknown } | undefined
      )?.renderer
    ).to.deep.equal(renderer)
  })

  it('deletes a metadata field on a path that inherits an update contract', async () => {
    // navigation.anchor is event-driven, so the registry's lookup for this
    // path carries a contract its stored entry does not.
    const anchorMeta = 'navigation/anchor/maxRadius/meta'
    const zones = [{ lower: 50, state: 'alarm', message: 'Dragging' }]
    await awaitPutSuccess(
      port,
      await selfPutV1(`${anchorMeta}/zones`, { value: zones })
    )

    // A fresh process rebuilds the entry from the stored meta alone, with
    // no contract of its own.
    metadataRegistry.reset()
    await sendDelta(
      {
        context: 'vessels.self',
        updates: [
          { meta: [{ path: 'navigation.anchor.maxRadius', value: { zones } }] }
        ]
      },
      `http://localhost:${port}/signalk/v1/api/_test/delta`
    )
    const before = await getV1(`/vessels/self/${anchorMeta}`).then((r) =>
      r.json()
    )
    expect(before).to.have.property('zones')

    await awaitPutSuccess(
      port,
      await fetch(`${v1Api}/vessels/self/${anchorMeta}/zones`, {
        method: 'DELETE'
      })
    )

    const after = await getV1(`/vessels/self/${anchorMeta}`).then((r) =>
      r.json()
    )
    expect(after).to.not.have.property('zones')
    expect(after).to.have.property('updateContract', 'event')
  })
})

describe('Renderer metadata authorization', function () {
  this.timeout(SERVER_START_TIMEOUT)

  const renderer = { name: 'SimpleHTML', options: { html: '<b>{{value}}</b>' } }
  const otherRenderer = { name: 'Direction' }
  const pathDots = 'a.test.rendererAuthorization'
  const pathSlashes = 'a/test/rendererAuthorization'
  const livePath = 'a.test.rendererLiveAuthorization'
  let port: number
  let server: ServerHandle
  let configDir: string
  let admin: string
  let writer: string

  const request = (
    token: string,
    method: string,
    suffix: string,
    value?: unknown
  ) =>
    fetch(
      `http://localhost:${port}/signalk/v1/api/vessels/self/${pathSlashes}/meta${suffix}`,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        ...(method === 'PUT' ? { body: JSON.stringify({ value }) } : {})
      }
    )

  const liveRenderer = (path: string) =>
    getMetadata(`vessels.self.${path}`) as
      { renderer?: unknown; description?: string } | undefined

  before(async () => {
    port = await freeport()
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-renderer-auth-'))
    server = await startServerP(
      port,
      true,
      { settings: { interfaces: { plugins: false } } },
      undefined,
      configDir
    )
    admin = await getAdminToken(server)
    writer = await getWriteToken(server)
  })

  after(async () => {
    await server.stop()
    await rimraf(configDir)
  })

  it('restricts renderer PUTs but allows other metadata and unchanged echoes', async () => {
    expect(
      (await request(writer, 'PUT', '/renderer', renderer)).status
    ).to.equal(403)
    expect((await request(writer, 'PUT', '', { renderer })).status).to.equal(
      403
    )
    await awaitPutSuccess(
      port,
      await request(writer, 'PUT', '/description', 'Writer description')
    )
    await awaitPutSuccess(
      port,
      await request(admin, 'PUT', '/renderer', renderer)
    )
    expect(
      (await request(writer, 'PUT', '/renderer', otherRenderer)).status
    ).to.equal(403)
    expect(
      (await request(writer, 'PUT', '', { renderer: otherRenderer })).status
    ).to.equal(403)
    await awaitPutSuccess(
      port,
      await request(writer, 'PUT', '', {
        renderer,
        description: 'Updated by writer'
      })
    )
    await awaitPutSuccess(
      port,
      await request(writer, 'PUT', '/renderer', renderer)
    )
    expect(liveRenderer(pathDots)).to.include({
      description: 'Updated by writer'
    })
    expect(liveRenderer(pathDots)?.renderer).to.deep.equal(renderer)
  })

  it('prevents removing a saved renderer through whole PUT or DELETE', async () => {
    expect(
      (await request(writer, 'PUT', '', { description: 'No renderer' })).status
    ).to.equal(403)
    expect((await request(writer, 'DELETE', '/renderer')).status).to.equal(403)
    expect((await request(writer, 'DELETE', '')).status).to.equal(403)
    expect(liveRenderer(pathDots)?.renderer).to.deep.equal(renderer)
    await awaitPutSuccess(port, await request(admin, 'DELETE', '/renderer'))
    await awaitPutSuccess(port, await request(writer, 'DELETE', ''))
  })

  it('filters renderer changes from writer deltas while accepting other fields', async () => {
    const receiver = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false&token=${admin}`,
      REQUEST_DEADLINE_MS
    )
    const adminSender = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&token=${admin}`,
      REQUEST_DEADLINE_MS
    )
    const writerSender = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&token=${writer}`,
      REQUEST_DEADLINE_MS
    )
    try {
      await Promise.all([
        receiver.nextMsg(),
        adminSender.nextMsg(),
        writerSender.nextMsg()
      ])
      const firstMeta = receiver.nextMsg()
      await adminSender.send({
        context: 'vessels.self',
        updates: [
          {
            values: [{ path: livePath, value: 1 }],
            meta: [{ path: livePath, value: { renderer } }]
          }
        ]
      })
      expect(await firstMeta).not.to.equal('timeout')
      expect(liveRenderer(livePath)?.renderer).to.deep.equal(renderer)

      const nextMeta = receiver.nextMsg()
      await writerSender.send({
        context: 'vessels.self',
        updates: [
          {
            values: [{ path: livePath, value: 2 }],
            meta: [
              {
                path: livePath,
                value: { renderer: otherRenderer, description: 'Allowed' }
              }
            ]
          }
        ]
      })
      expect(await nextMeta).not.to.equal('timeout')
      expect(liveRenderer(livePath)).to.include({ description: 'Allowed' })
      expect(liveRenderer(livePath)?.renderer).to.deep.equal(renderer)
    } finally {
      receiver.close()
      adminSender.close()
      writerSender.close()
    }
  })
})

// The active preset is nautical-metric: speeds in knots, formatted "0.0".
const PRESET_SPEED_UNIT = 'kn'

describe('Display unit metadata', function () {
  this.timeout(SERVER_START_TIMEOUT)

  let port: number
  let server: ServerHandle
  let v1Api: string

  const putSpeedMeta = async (
    displayUnits: DisplayUnitsMetadata,
    description?: string
  ) => {
    const result = await fetch(
      `${v1Api}/vessels/self/${SPEED_PATH_SLASHES}/meta`,
      {
        method: 'PUT',
        body: JSON.stringify({
          value: { units: 'm/s', description, displayUnits }
        }),
        headers: { 'Content-Type': 'application/json' }
      }
    )
    await awaitPutSuccess(port, result)
  }

  const servedDisplayUnits = async (
    skPath = SPEED_PATH_SLASHES,
    includeOverride = false
  ) => {
    const query = includeOverride ? '?displayUnitsOverride=true' : ''
    const meta = await fetch(
      `${v1Api}/vessels/self/${skPath}/meta${query}`
    ).then((r) => r.json())
    return meta.displayUnits
  }

  // The metadata a client receives for a path once a value for it arrives.
  // The stream carries other traffic, so read on until the metadata shows up.
  const streamedDisplayUnits = async (includeOverride: boolean) => {
    const receiver = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false` +
        (includeOverride ? '&displayUnitsOverride=true' : ''),
      WS_MESSAGE_TIMEOUT_MS
    )
    await receiver.nextMsg() // hello

    const sender = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await sender.nextMsg() // hello
    await sender.send({
      context: 'vessels.self',
      updates: [{ values: [{ path: SPEED_PATH_DOTS, value: 1 }] }]
    })

    const until = Date.now() + REQUEST_DEADLINE_MS
    while (Date.now() < until) {
      for (const msg of receiver.parsedMessages()) {
        for (const update of msg.updates ?? []) {
          for (const entry of update.meta ?? []) {
            if (entry.path === SPEED_PATH_DOTS && entry.value?.displayUnits) {
              return entry.value.displayUnits
            }
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, REQUEST_POLL_MS))
    }
    throw new Error('no displayUnits metadata on the stream')
  }

  const storedDisplayUnits = (): DisplayUnitsMetadata | undefined => {
    const deltas = JSON.parse(
      fs.readFileSync(
        path.join(serverTestConfigDirectory(), 'baseDeltas.json'),
        'utf8'
      )
    )
    for (const delta of deltas) {
      for (const update of delta.updates || []) {
        for (const meta of update.meta || []) {
          if (meta.path === SPEED_PATH_DOTS) {
            return meta.value.displayUnits
          }
        }
      }
    }
    return undefined
  }

  before(async () => {
    port = await freeport()
    v1Api = `http://localhost:${port}/signalk/v1/api`
    await emptyConfigDirectory()
    server = await startServerP(port, false, {
      settings: { interfaces: { plugins: false } }
    })
  })

  after(async () => {
    await server.stop()
    await rimraf(path.join(serverTestConfigDirectory(), 'baseDeltas.json'))
  })

  it('stores no override when the metadata carries the preset unit', async () => {
    await putSpeedMeta({
      category: 'speed',
      targetUnit: PRESET_SPEED_UNIT,
      formula: 'value * 1.94384',
      inverseFormula: 'value * 0.514444',
      symbol: PRESET_SPEED_UNIT,
      displayFormat: '0.0'
    })
    expect(storedDisplayUnits()).to.deep.equal({ category: 'speed' })
  })

  it('stores a target unit that differs from the preset unit', async () => {
    await putSpeedMeta({
      category: 'speed',
      targetUnit: 'm/s',
      formula: 'value',
      inverseFormula: 'value',
      symbol: 'm/s',
      displayFormat: '0.0'
    })
    expect(storedDisplayUnits()).to.deep.equal({
      category: 'speed',
      targetUnit: 'm/s'
    })
  })

  it('keeps the stored target unit when other metadata changes', async () => {
    await putSpeedMeta(
      {
        category: 'speed',
        targetUnit: 'm/s',
        formula: 'value',
        inverseFormula: 'value',
        symbol: 'm/s',
        displayFormat: '0.0'
      },
      'Apparent wind speed'
    )
    expect(storedDisplayUnits()).to.deep.equal({
      category: 'speed',
      targetUnit: 'm/s'
    })
  })

  it('stores the preset unit when it is stated as an override', async () => {
    await putSpeedMeta({ category: 'speed', targetUnit: PRESET_SPEED_UNIT })
    expect(storedDisplayUnits()).to.deep.equal({
      category: 'speed',
      targetUnit: PRESET_SPEED_UNIT
    })
  })

  it('drops an override the metadata no longer states', async () => {
    await putSpeedMeta({ category: 'speed' })
    expect(storedDisplayUnits()).to.deep.equal({ category: 'speed' })
  })

  it('reports the path-specific override when the request asks for it', async () => {
    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })
    expect(await servedDisplayUnits()).to.include({
      targetUnit: 'm/s',
      symbol: 'm/s'
    })
    expect(
      (await servedDisplayUnits(SPEED_PATH_SLASHES, true)).override
    ).to.deep.equal({ targetUnit: 'm/s' })
  })

  it('reports no override unless the request asks for it', async () => {
    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })
    expect(await servedDisplayUnits()).to.not.have.property('override')
  })

  it('leaves the override empty for a path that follows the preset', async () => {
    const displayUnits = await servedDisplayUnits(
      'navigation/speedOverGround',
      true
    )
    expect(displayUnits.targetUnit).to.equal(PRESET_SPEED_UNIT)
    expect(displayUnits.override).to.deep.equal({})
  })

  it('reports the path-specific override on a stream that asks for it', async () => {
    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })
    expect((await streamedDisplayUnits(true)).override).to.deep.equal({
      targetUnit: 'm/s'
    })
  })

  it('reports no override on a stream that does not ask for it', async () => {
    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })
    expect(await streamedDisplayUnits(false)).to.not.have.property('override')
  })

  it('keeps the path override when re-sending meta after a preset change', async () => {
    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })
    // The re-send covers the paths that have values.
    const sender = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await sender.nextMsg() // hello
    await sender.send({
      context: 'vessels.self',
      updates: [{ values: [{ path: SPEED_PATH_DOTS, value: 1 }] }]
    })

    const receiver = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&sendMeta=all&sendCachedValues=false&displayUnitsOverride=true`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await receiver.nextMsg() // hello
    const sentBeforeChange = receiver.parsedMessages().length

    const setActivePreset = (activePreset: string) =>
      fetch(`http://localhost:${port}/signalk/v1/unitpreferences/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activePreset })
      })

    let resent: DisplayUnitsMetadata | undefined
    try {
      expect((await setActivePreset('imperial-us')).status).to.equal(200)
      const until = Date.now() + REQUEST_DEADLINE_MS
      while (!resent && Date.now() < until) {
        for (const msg of receiver.parsedMessages().slice(sentBeforeChange)) {
          for (const update of msg.updates ?? []) {
            for (const entry of update.meta ?? []) {
              if (entry.path === SPEED_PATH_DOTS) {
                resent = entry.value.displayUnits
              }
            }
          }
        }
        await new Promise((resolve) => setTimeout(resolve, REQUEST_POLL_MS))
      }
    } finally {
      await setActivePreset('nautical-metric')
    }

    expect(resent).to.include({ category: 'speed', targetUnit: 'm/s' })
    expect(resent?.override).to.deep.equal({ targetUnit: 'm/s' })
  })

  it('keeps the override a resolved response is saved back with', async () => {
    await putSpeedMeta({
      category: 'speed',
      targetUnit: PRESET_SPEED_UNIT,
      formula: 'value * 1.94384',
      inverseFormula: 'value * 0.514444',
      symbol: PRESET_SPEED_UNIT,
      displayFormat: '0.0',
      override: { targetUnit: PRESET_SPEED_UNIT }
    })
    expect(storedDisplayUnits()).to.deep.equal({
      category: 'speed',
      targetUnit: PRESET_SPEED_UNIT
    })
  })

  it('drops what a resolved response does not mark as an override', async () => {
    await putSpeedMeta({
      category: 'speed',
      targetUnit: 'm/s',
      formula: 'value',
      inverseFormula: 'value',
      symbol: 'm/s',
      displayFormat: '0.0',
      override: {}
    })
    expect(storedDisplayUnits()).to.deep.equal({ category: 'speed' })
  })

  it('sends the resolved conversion to connected clients', async () => {
    const receiver = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await receiver.nextMsg() // hello
    const metaMsgPromise = receiver.nextMsg()

    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })

    const metaMsg = await metaMsgPromise
    expect(metaMsg).to.not.equal('timeout')
    const metaUpdate = JSON.parse(metaMsg).updates[0].meta[0]
    expect(metaUpdate.path).to.equal(SPEED_PATH_DOTS)
    expect(metaUpdate.value.displayUnits).to.include({
      category: 'speed',
      targetUnit: 'm/s',
      symbol: 'm/s',
      formula: 'value'
    })
    expect(metaUpdate.value.displayUnits).to.not.have.property('override')
  })

  it('resolves the metadata a PUT sends for each stream', async () => {
    const plain = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    const editor = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false&displayUnitsOverride=true`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await plain.nextMsg() // hello
    await editor.nextMsg() // hello
    const plainMsg = plain.nextMsg()
    const editorMsg = editor.nextMsg()

    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })

    const plainMeta = JSON.parse(await plainMsg).updates[0].meta[0]
    const editorMeta = JSON.parse(await editorMsg).updates[0].meta[0]
    expect(plainMeta.value.displayUnits).to.not.have.property('override')
    expect(editorMeta.value.displayUnits.override).to.deep.equal({
      targetUnit: 'm/s'
    })
    expect(storedDisplayUnits()).to.deep.equal({
      category: 'speed',
      targetUnit: 'm/s'
    })
  })

  it('keeps the stored target unit when a meta delta leaves display units out', async () => {
    await putSpeedMeta({ category: 'speed', targetUnit: 'm/s' })
    const receiver = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await receiver.nextMsg() // hello
    const metaMsg = receiver.nextMsg()

    const sender = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await sender.nextMsg() // hello
    await sender.send({
      context: 'vessels.self',
      updates: [
        {
          meta: [
            { path: SPEED_PATH_DOTS, value: { description: 'from a plugin' } }
          ]
        }
      ]
    })

    const metaUpdate = JSON.parse(await metaMsg).updates[0].meta[0]
    expect(metaUpdate.path).to.equal(SPEED_PATH_DOTS)
    expect(metaUpdate.value.displayUnits).to.include({
      category: 'speed',
      targetUnit: 'm/s'
    })
  })

  it('resolves display units in metadata that arrives after a value', async () => {
    // A path no spec entry covers, so nothing is registered for it until the
    // meta delta below, as for a plugin that describes a path it has just
    // started to emit.
    const latePath = 'a.test.lateMeta.angle'
    const receiver = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await receiver.nextMsg() // hello

    const sender = new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=none&sendCachedValues=false`,
      WS_MESSAGE_TIMEOUT_MS
    )
    await sender.nextMsg() // hello
    await sender.send({
      context: 'vessels.self',
      updates: [{ values: [{ path: latePath, value: 1 }] }]
    })
    await sender.send({
      context: 'vessels.self',
      updates: [{ meta: [{ path: latePath, value: { units: 'rad' } }] }]
    })

    const until = Date.now() + REQUEST_DEADLINE_MS
    let streamed: Record<string, unknown> | undefined
    while (Date.now() < until && !streamed) {
      for (const msg of receiver.parsedMessages()) {
        for (const update of msg.updates ?? []) {
          for (const entry of update.meta ?? []) {
            if (entry.path === latePath) {
              streamed = entry.value
            }
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, REQUEST_POLL_MS))
    }

    expect(streamed).to.not.equal(undefined)
    expect(streamed!.displayUnits).to.deep.equal(
      await servedDisplayUnits('a/test/lateMeta/angle')
    )
    expect(streamed!.displayUnits).to.include({ category: 'angle' })
  })

  it('resolves display units in the full tree with the current preset', async () => {
    // A path no other test gives an override.
    const skPath = 'performance.polarSpeed'
    await sendDelta(
      {
        context: 'vessels.self',
        updates: [{ values: [{ path: skPath, value: 3 }] }]
      },
      `http://localhost:${port}/signalk/v1/api/_test/delta`
    )
    const treeDisplayUnits = async () => {
      const vessel = await fetch(`${v1Api}/vessels/self`).then((r) => r.json())
      return skPath.split('.').reduce((node, key) => node?.[key], vessel)?.meta
        ?.displayUnits
    }
    const setActivePreset = (activePreset: string) =>
      fetch(`http://localhost:${port}/signalk/v1/unitpreferences/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ activePreset })
      })

    expect(await treeDisplayUnits()).to.include({
      targetUnit: PRESET_SPEED_UNIT
    })
    try {
      expect((await setActivePreset('imperial-us')).status).to.equal(200)
      expect(await treeDisplayUnits()).to.include({ targetUnit: 'mph' })
    } finally {
      await setActivePreset('nautical-metric')
    }
    // The bulk endpoint reads the tree, so it shows an override left there.
    const allMeta = await fetch(
      `${v1Api}/vessels/self/meta?displayUnitsOverride=true`
    ).then((r) => r.json())
    expect(allMeta[skPath].displayUnits.override).to.deep.equal({})
  })

  it('stores a custom unit with its conversion', async () => {
    await putSpeedMeta({
      category: 'custom',
      targetUnit: 'Bf',
      formula: '(value / 0.836)^(2/3)',
      inverseFormula: '0.836 * value^1.5',
      symbol: 'Bf'
    })
    expect(storedDisplayUnits()).to.deep.equal({
      category: 'custom',
      targetUnit: 'Bf',
      formula: '(value / 0.836)^(2/3)',
      inverseFormula: '0.836 * value^1.5',
      symbol: 'Bf'
    })
  })
})

// A config directory from before baseDeltas.json holds a defaults.json and
// opts out of conversion with useBaseDeltas: false. Metadata PUTs then
// persist through the defaults-file branch of putMetaHandler, which must
// apply the same displayUnits normalization as the base-deltas branch.
describe('Display unit metadata for each user', function () {
  this.timeout(SERVER_START_TIMEOUT)

  let port: number
  let server: ServerHandle

  const metaStream = (token: string) =>
    new WsPromiser(
      `ws://localhost:${port}/signalk/v1/stream?subscribe=self&sendMeta=all&sendCachedValues=false&token=${token}`,
      WS_MESSAGE_TIMEOUT_MS
    )

  before(async () => {
    port = await freeport()
    await emptyConfigDirectory()
    server = await startServerP(port, true, {
      settings: { interfaces: { plugins: false } }
    })
    saveUserPreferences(LIMITED_USER_NAME, { activePreset: 'imperial-us' })
  })

  after(async () => {
    await server.stop()
    await rimraf(path.join(serverTestConfigDirectory(), 'baseDeltas.json'))
    await rimraf(path.join(serverTestConfigDirectory(), 'applicationData'))
  })

  it("resolves a PUT echo with each receiver's preset", async () => {
    const writeToken = await getWriteToken(server)
    const writer = metaStream(writeToken)
    const imperialReader = metaStream(await getReadOnlyToken(server))
    await writer.nextMsg() // hello
    await imperialReader.nextMsg() // hello
    const writerMsg = writer.nextMsg()
    const imperialMsg = imperialReader.nextMsg()

    const result = await fetch(
      `http://localhost:${port}/signalk/v1/api/vessels/self/${SPEED_PATH_SLASHES}/meta`,
      {
        method: 'PUT',
        body: JSON.stringify({
          value: { units: 'm/s', displayUnits: { category: 'speed' } }
        }),
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${writeToken}`
        }
      }
    )
    expect(result.status).to.equal(202)

    const writerMeta = JSON.parse(await writerMsg).updates[0].meta[0]
    const imperialMeta = JSON.parse(await imperialMsg).updates[0].meta[0]
    expect(writerMeta.value.displayUnits.targetUnit).to.equal(PRESET_SPEED_UNIT)
    expect(imperialMeta.value.displayUnits.targetUnit).to.equal('mph')
    expect(imperialMeta.value.displayUnits.formula).to.not.equal(
      writerMeta.value.displayUnits.formula
    )
  })
})

describe('Display unit metadata with a legacy defaults file', function () {
  this.timeout(SERVER_START_TIMEOUT)

  let port: number
  let server: ServerHandle
  let configDir: string

  const storedLegacyMeta = () => {
    const defaults = JSON.parse(
      fs.readFileSync(path.join(configDir, 'defaults.json'), 'utf8')
    )
    return SPEED_PATH_DOTS.split('.').reduce(
      (node, key) => node?.[key],
      defaults?.vessels?.self
    )?.meta
  }

  before(async () => {
    port = await freeport()
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-legacy-'))
    fs.writeFileSync(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        port,
        mdns: false,
        interfaces: { plugins: false },
        useBaseDeltas: false,
        pipedProviders: []
      })
    )
    fs.writeFileSync(
      path.join(configDir, 'defaults.json'),
      JSON.stringify({ vessels: { self: { name: 'legacy' } } })
    )
    server = await startServerFromConfigP(configDir)
  })

  after(async () => {
    await server.stop()
    await rimraf(configDir)
  })

  // The single-field form: metaValue is a fresh merge here, so nothing
  // aliases the raw request value into the normalized object.
  it('strips preset-derived fields before writing the defaults file', async () => {
    const result = await fetch(
      `http://localhost:${port}/signalk/v1/api/vessels/self/${SPEED_PATH_SLASHES}/meta/displayUnits`,
      {
        method: 'PUT',
        body: JSON.stringify({
          value: {
            category: 'speed',
            targetUnit: PRESET_SPEED_UNIT,
            formula: 'value * 1.94384',
            inverseFormula: 'value * 0.514444',
            symbol: PRESET_SPEED_UNIT,
            displayFormat: '0.0'
          }
        }),
        headers: { 'Content-Type': 'application/json' }
      }
    )
    await awaitPutSuccess(port, result)

    expect(storedLegacyMeta().displayUnits).to.deep.equal({
      category: 'speed'
    })
  })
})

describe('setDefaultMetadata per-field merge logic', function () {
  it('sets all fields when no existing metadata', () => {
    const editor = new DeltaEditor()
    const context = 'vessels.self'
    const skPath = 'electrical.batteries.house.energy'

    const existing = editor.getMeta(context, skPath)
    expect(existing).to.be.null

    const value = { units: 'J', description: 'Battery energy' }
    const { hasNewFields, merged } = DeltaEditor.computeDefaultFields(
      existing,
      value
    )
    expect(hasNewFields).to.be.true
    editor.setMeta(context, skPath, merged)

    const result = editor.getMeta(context, skPath)
    expect(result).to.deep.equal({ units: 'J', description: 'Battery energy' })
  })

  it('skips fields already set by the user', () => {
    const editor = new DeltaEditor()
    const context = 'vessels.self'
    const skPath = 'electrical.batteries.house.energy'

    editor.setMeta(context, skPath, { units: 'J', displayName: 'My Energy' })

    const existing = editor.getMeta(context, skPath) as Record<string, unknown>
    const value = {
      units: 'C',
      displayName: 'Default Name',
      description: 'Battery energy'
    }

    const { hasNewFields, fieldsToSet, merged } =
      DeltaEditor.computeDefaultFields(existing, value)

    expect(hasNewFields).to.be.true
    expect(fieldsToSet).to.deep.equal({ description: 'Battery energy' })
    expect(fieldsToSet).to.not.have.property('units')
    expect(fieldsToSet).to.not.have.property('displayName')

    editor.setMeta(context, skPath, merged)

    const result = editor.getMeta(context, skPath)
    expect(result).to.deep.equal({
      units: 'J',
      displayName: 'My Energy',
      description: 'Battery energy'
    })
  })

  it('returns no new fields when all fields already exist', () => {
    const editor = new DeltaEditor()
    const context = 'vessels.self'
    const skPath = 'electrical.batteries.house.energy'

    editor.setMeta(context, skPath, { units: 'J', description: 'Existing' })

    const existing = editor.getMeta(context, skPath) as Record<string, unknown>
    const value = { units: 'C', description: 'New description' }

    const { hasNewFields } = DeltaEditor.computeDefaultFields(existing, value)
    expect(hasNewFields).to.be.false
  })
})
