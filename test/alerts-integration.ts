import { expect } from 'chai'
import fs from 'fs'
import path from 'path'
import type { Alert, ServerAPI } from '@signalk/server-api'
import { ALERTS_PROVIDER_GRACE_MS } from '../src/api/alerts/registry'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP } from './servertestutilities'

const CONFIG_DIR = path.join(__dirname, 'plugin-test-config')
const PLUGIN_DATA_DIR = path.join(CONFIG_DIR, 'plugin-config-data')
const PROVIDER_ID = 'alerts-provider'
const RAISER_ID = 'alerts-raiser'
const API = '/signalk/v2/api/alerts'
const SELF_V1 = '/signalk/v1/api/vessels/self'
const RAISED_V1 = `${SELF_V1}/alerts/test/raiser/condition`
const PROVIDER_NOTIFICATION_V1 = `${SELF_V1}/notifications/server/alerts/provider`

/** Longest a plugin start, stop or delta round trip may take. */
const SETTLE_TIMEOUT_MS = 10000
const POLL_MS = 20
/** Headroom past the grace window for the timer and the poll. */
const GRACE_MARGIN_MS = 5000

interface RaiserPlugin {
  id: string
  app: ServerAPI
  startRaise?: { first?: string; alert?: Alert }
}

interface RunningServer {
  stop: () => Promise<unknown>
  app: { plugins: RaiserPlugin[] }
}

interface AlertsStatus {
  provider: string | null
}

/** A v1 model leaf holding an alert or a notification. */
interface Leaf {
  value?: { id?: string; state?: string }
}

/**
 * Wait until `read` reports what the test is about to assert, returning the
 * last value read so that a timeout fails on the assertion that follows.
 */
async function eventually<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = SETTLE_TIMEOUT_MS
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (done(value) || Date.now() > deadline) {
      return value
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

const removeProviderState = () => {
  fs.rmSync(path.join(PLUGIN_DATA_DIR, PROVIDER_ID), {
    recursive: true,
    force: true
  })
  fs.rmSync(path.join(PLUGIN_DATA_DIR, `${PROVIDER_ID}.json`), { force: true })
}

const raiserConfigFile = path.join(PLUGIN_DATA_DIR, `${RAISER_ID}.json`)

// The real provider plugin, enabled by default, behind a running server: a
// plugin raises through it, REST acknowledges, and the v1 model mirrors it.
describe('alerts with the bundled provider', function () {
  this.timeout(SERVER_START_TIMEOUT)

  let server: RunningServer
  let url: string
  let origConfigDir: string | undefined

  const get = (route: string) => fetch(`${url}${route}`)
  const post = (route: string, body: object = {}) =>
    fetch(`${url}${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })

  /** The leaf at a v1 route, or undefined while the model has none. */
  const leaf = async (route: string): Promise<Leaf | undefined> => {
    const reply = await get(route)
    return reply.ok ? ((await reply.json()) as Leaf) : undefined
  }
  const status = async () =>
    (await (await get(`${API}/status`)).json()) as AlertsStatus
  const providerIs = (expected: string | null) =>
    eventually(status, (s) => s.provider === expected)
  const configurePlugin = async (id: string, enabled: boolean) => {
    const reply = await post(`/skServer/plugins/${id}/config`, {
      enabled,
      configuration: {}
    })
    expect(reply.status).to.equal(200)
  }
  const raiser = () => {
    const plugin = server.app.plugins.find((p) => p.id === RAISER_ID)
    expect(plugin, `${RAISER_ID} should be loaded`).to.not.equal(undefined)
    return plugin as RaiserPlugin
  }
  const raisedAlert = () =>
    eventually(
      async () => raiser().startRaise,
      (attempt) => attempt?.alert !== undefined
    ).then((attempt) => attempt?.alert)

  before(async function () {
    origConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR
    removeProviderState()
    fs.mkdirSync(PLUGIN_DATA_DIR, { recursive: true })
    fs.writeFileSync(
      raiserConfigFile,
      JSON.stringify({ enabled: true, configuration: {} })
    )
    const port = await freeport()
    url = `http://127.0.0.1:${port}`
    server = await startServerP(
      port,
      false,
      { settings: { interfaces: { plugins: true } } },
      undefined,
      CONFIG_DIR
    )
  })

  after(async function () {
    await server.stop()
    removeProviderState()
    fs.rmSync(raiserConfigFile, { force: true })
    if (origConfigDir === undefined) {
      delete process.env.SIGNALK_NODE_CONFIG_DIR
    } else {
      process.env.SIGNALK_NODE_CONFIG_DIR = origConfigDir
    }
  })

  it('registers the bundled provider on a fresh configuration', async () => {
    expect((await providerIs(PROVIDER_ID)).provider).to.equal(PROVIDER_ID)
  })

  it('takes a plugin raise, a REST acknowledgement and mirrors both', async () => {
    const raised = await raisedAlert()
    expect(raised?.path).to.equal('test.raiser.condition')

    const acked = await post(`${API}/${raised?.id}/acknowledge`)
    expect(acked.status).to.equal(200)

    const mirrored = await eventually(
      () => leaf(RAISED_V1),
      (leaf) => leaf?.value?.state === 'acknowledged'
    )
    expect(mirrored?.value?.id).to.equal(raised?.id)
    expect(mirrored?.value?.state).to.equal('acknowledged')
  })

  it('answers 503 and notifies while the provider is disabled, and restores its alerts when it is back', async function () {
    this.timeout(ALERTS_PROVIDER_GRACE_MS + SETTLE_TIMEOUT_MS + GRACE_MARGIN_MS)
    const raised = await raisedAlert()
    // Run alone, nothing earlier has acknowledged it.
    const acked = await post(`${API}/${raised?.id}/acknowledge`)
    expect(acked.status).to.equal(200)

    await configurePlugin(PROVIDER_ID, false)
    expect((await providerIs(null)).provider).to.equal(null)
    expect((await get(API)).status).to.equal(503)

    const notification = await eventually(
      () => leaf(PROVIDER_NOTIFICATION_V1),
      (leaf) => leaf?.value?.state === 'warn',
      ALERTS_PROVIDER_GRACE_MS + GRACE_MARGIN_MS
    )
    expect(notification?.value?.state).to.equal('warn')

    await configurePlugin(PROVIDER_ID, true)
    expect((await providerIs(PROVIDER_ID)).provider).to.equal(PROVIDER_ID)

    const restored = (await (await get(API)).json()) as Alert[]
    const again = restored.find((alert) => alert.id === raised?.id)
    expect(again?.state).to.equal('acknowledged')

    const cleared = await eventually(
      () => leaf(PROVIDER_NOTIFICATION_V1),
      (leaf) => leaf?.value?.state === 'normal'
    )
    expect(cleared?.value?.state).to.equal('normal')
  })

  it('lets a plugin that raised before the provider registered raise once it has', async () => {
    await configurePlugin(PROVIDER_ID, false)
    await providerIs(null)

    // Saving its configuration restarts the plugin, so its start() raises
    // into the empty slot.
    await configurePlugin(RAISER_ID, true)
    const refused = await eventually(
      async () => raiser().startRaise,
      (attempt) => attempt?.first !== undefined
    )
    expect(refused?.first).to.equal('ALERTS_PROVIDER_UNAVAILABLE')
    expect(refused?.alert).to.equal(undefined)

    await configurePlugin(PROVIDER_ID, true)
    expect((await raisedAlert())?.path).to.equal('test.raiser.condition')
  })

  it('removes the leaf from the v1 model once the alert resolves', async () => {
    const raised = await raisedAlert()
    expect(raised).to.not.equal(undefined)
    const { app } = raiser()

    // Acknowledged and then cleared, the alert has nothing left to announce.
    const current = app.alerts.get((raised as Alert).id) as Alert
    if (current.state !== 'acknowledged') {
      await app.alerts.acknowledge(current.id)
    }
    await app.alerts.clearCondition(current.id)

    const gone = await eventually(
      async () => (await get(RAISED_V1)).status,
      (code) => code === 404
    )
    expect(gone).to.equal(404)
    const listed = (await (await get(API)).json()) as Alert[]
    expect(listed.map((alert) => alert.id)).to.not.include(current.id)
  })
})
