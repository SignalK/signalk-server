import { expect } from 'chai'
import fs from 'fs'
import path from 'path'
import {
  isAlertsError,
  type AlertsApi,
  type AlertsProvider,
  type ServerAPI
} from '@signalk/server-api'
import { freeport, SERVER_START_TIMEOUT } from '../../ts-servertestutilities'
import { alertFixture, fakeProvider } from './helpers/fakeProvider'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Server = require('../../../dist/')

/** Booting a real server with its plugins is slow on a cold cache. */

const CONFIG_DIR = path.join(__dirname, '..', '..', 'plugin-test-config')
const PLUGIN_A = 'alerts-provider-a'
const PLUGIN_B = 'alerts-provider-b'
const BUNDLED_PROVIDER = 'alerts-provider'
const configFile = (pluginId: string) =>
  path.join(CONFIG_DIR, 'plugin-config-data', `${pluginId}.json`)

interface LoadedPlugin {
  id: string
  app: ServerAPI
}

interface ServerEvent {
  type: string
  data: unknown
}

interface ProviderStatusEntry {
  id: string
  type: string
  message: string
}

interface RunningServer {
  start: () => Promise<unknown>
  stop: () => Promise<unknown>
  app: {
    plugins: LoadedPlugin[]
    stopPlugin: (id: string) => Promise<void>
    getProviderStatus: () => ProviderStatusEntry[]
    selfContext: string
    alertsApiRegistry: { status: () => { provider: string | null } }
  }
}

const RAISE = {
  path: 'propulsion.port.oilPressureLow',
  priority: 'alarm',
  message: 'Oil pressure low',
  context: 'vessels.self'
} as Parameters<AlertsApi['raise']>[0]

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return expect.fail('expected a rejection')
}

// Asserted against each plugin's real `app` copy from a booted server: the
// facade and the slot are wired per plugin in the plugin loader, so a test
// that rebuilt the wiring would pass whatever the loader does.
describe('alerts plugin API', function () {
  this.timeout(SERVER_START_TIMEOUT)

  let origConfigDir: string | undefined
  let server: RunningServer
  let pluginA: LoadedPlugin
  let pluginB: LoadedPlugin

  before(() => {
    // Restored afterwards: mocha runs every test file in one process.
    origConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR
    process.env.SIGNALK_NODE_CONFIG_DIR = CONFIG_DIR
    fs.mkdirSync(path.join(CONFIG_DIR, 'plugin-config-data'), {
      recursive: true
    })
    for (const id of [PLUGIN_A, PLUGIN_B]) {
      fs.writeFileSync(
        configFile(id),
        JSON.stringify({ enabled: true, configuration: {} })
      )
    }
  })

  after(() => {
    for (const id of [PLUGIN_A, PLUGIN_B]) {
      fs.rmSync(configFile(id), { force: true })
    }
    if (origConfigDir === undefined) {
      delete process.env.SIGNALK_NODE_CONFIG_DIR
    } else {
      process.env.SIGNALK_NODE_CONFIG_DIR = origConfigDir
    }
  })

  beforeEach(async () => {
    const port = await freeport()
    server = new Server({ config: { settings: { port } } })
    await server.start()
    // The bundled provider is enabled by default and registers once its
    // store opens, racing the fixtures for the slot.
    await server.app.stopPlugin(BUNDLED_PROVIDER)
    const find = (id: string) => {
      const plugin = server.app.plugins.find((p) => p.id === id)
      expect(plugin, `${id} should be loaded`).to.not.equal(undefined)
      return plugin as LoadedPlugin
    }
    pluginA = find(PLUGIN_A)
    pluginB = find(PLUGIN_B)
  })

  afterEach(async () => {
    await server.stop()
  })

  it('hands a facade raise to the provider as the calling plugin, under the canonical self context', async () => {
    const provider = fakeProvider()
    pluginA.app.registerAlertsProvider(provider)

    await pluginB.app.alerts.raise(RAISE)

    expect(provider.callsTo('raise')[0].args).to.deep.equal([
      { ...RAISE, context: server.app.selfContext },
      { $source: PLUGIN_B, userId: PLUGIN_B }
    ])
  })

  it('refuses a second provider plugin and shows the conflict in its status', () => {
    const first = fakeProvider()
    pluginA.app.registerAlertsProvider(first)

    let thrown: unknown
    try {
      pluginB.app.registerAlertsProvider(fakeProvider())
    } catch (error) {
      thrown = error
    }

    expect(isAlertsError(thrown, 'ALERTS_PROVIDER_ALREADY_REGISTERED')).to.be
      .true
    const status = server.app
      .getProviderStatus()
      .find((entry) => entry.id === PLUGIN_B)
    expect(status).to.include({ type: 'error' })
    expect(status?.message).to.contain(PLUGIN_A)
    expect(server.app.alertsApiRegistry.status().provider).to.equal(PLUGIN_A)
  })

  it('frees the slot when the provider plugin stops', async () => {
    pluginA.app.registerAlertsProvider(fakeProvider())

    await server.app.stopPlugin(PLUGIN_A)

    expect(server.app.alertsApiRegistry.status().provider).to.equal(null)
    const error = await rejection(pluginB.app.alerts.raise(RAISE))
    expect(isAlertsError(error, 'ALERTS_PROVIDER_UNAVAILABLE')).to.be.true
    pluginB.app.registerAlertsProvider(fakeProvider())
    expect(server.app.alertsApiRegistry.status().provider).to.equal(PLUGIN_B)
  })

  it('withdraws a provider without stopping the plugin', () => {
    pluginA.app.registerAlertsProvider(fakeProvider())

    pluginA.app.unregisterAlertsProvider()

    expect(server.app.alertsApiRegistry.status().provider).to.equal(null)
  })

  it('takes alert updates only from the plugin holding the slot', () => {
    const provider: AlertsProvider = fakeProvider()
    pluginA.app.registerAlertsProvider(provider)

    expect(() => pluginA.app.alertsUpdate(alertFixture())).to.not.throw()
    expect(() => pluginB.app.alertsUpdate(alertFixture())).to.throw(
      `${PLUGIN_B} is not the registered alerts provider`
    )
  })

  it('lets a plugin watch for the provider through server events', async () => {
    // ServerAPI does not declare the EventEmitter methods every plugin's app
    // has at runtime; the alerts API docs point plugins at this event.
    const events = pluginB.app as unknown as {
      on(event: 'serverevent', listener: (event: ServerEvent) => void): void
    }
    const seen: ServerEvent[] = []
    events.on('serverevent', (event) => {
      if (event.type === 'ALERTSPROVIDER') seen.push(event)
    })

    pluginA.app.registerAlertsProvider(fakeProvider())
    // Announced once the server has published the new provider's alerts.
    await new Promise((resolve) => setImmediate(resolve))
    pluginA.app.unregisterAlertsProvider()

    expect(seen.map((event) => event.data)).to.deep.equal([
      { provider: PLUGIN_A },
      { provider: null }
    ])
  })

  it('does not hand a plugin the raw registry', () => {
    expect(pluginA.app).to.not.have.property('alertsApiRegistry')
  })
})
