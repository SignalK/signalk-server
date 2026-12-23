import { expect } from 'chai'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { Alert, AlertsProvider, Plugin } from '@signalk/server-api'
import alertsProviderPlugin, {
  type AlertsProviderApp,
  type OpenStore
} from '../../packages/alerts-provider-plugin/src/index'
import { AlertsProviderConfigSchema } from '../../packages/alerts-provider-plugin/src/config'
import { AlertStore } from '../../packages/alerts-provider-plugin/src/store/alertStore'
import { WorkerAlertStore } from '../../packages/alerts-provider-plugin/src/store/workerAlertStore'
import type { IAlertStore } from '../../packages/alerts-provider-plugin/src/types'
import {
  captureConsole,
  MockAlertStore,
  raiseArgs,
  storedAlert,
  type StoredAlertOverrides
} from './helpers/fixtures'

const DATABASE_FILE = 'alerts.db'

/** What the plugin did to the server, in the order it happened. */
interface Recorded {
  registered: AlertsProvider[]
  /** The active set each provider held when it registered */
  activeAtRegistration: Alert[][]
  errors: string[]
  updates: Alert[]
  /** Every call, by name, for ordering assertions */
  calls: string[]
}

interface FakeServer {
  app: AlertsProviderApp
  recorded: Recorded
  /** Resolves once the plugin registered or reported an error. */
  settled: Promise<void>
}

function fakeServer(dataDir: string): FakeServer {
  const recorded: Recorded = {
    registered: [],
    activeAtRegistration: [],
    errors: [],
    updates: [],
    calls: []
  }
  let settle: () => void = () => undefined
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  const app: AlertsProviderApp = {
    getDataDirPath: () => dataDir,
    setPluginError: (message) => {
      recorded.calls.push('setPluginError')
      recorded.errors.push(message)
      settle()
    },
    registerAlertsProvider: (provider) => {
      recorded.calls.push('registerAlertsProvider')
      recorded.registered.push(provider)
      recorded.activeAtRegistration.push(provider.list())
      settle()
    },
    unregisterAlertsProvider: () => {
      recorded.calls.push('unregisterAlertsProvider')
    },
    alertsUpdate: (alert) => {
      recorded.calls.push('alertsUpdate')
      recorded.updates.push(alert)
    }
  }
  return { app, recorded, settled }
}

/**
 * Open the worker store on a Node whose worker has no node:sqlite, as an older
 * or flagged build would have.
 */
const openWithoutSqlite: OpenStore = async (dbPath) => {
  const store = new WorkerAlertStore(dbPath, {
    execArgv: ['--no-experimental-sqlite']
  })
  await store.initialize()
  return store
}

/** A store that records whether it was closed. */
class ClosingStore extends MockAlertStore {
  closed = false

  close(): Promise<void> {
    this.closed = true
    return Promise.resolve()
  }
}

describe('alerts provider plugin', () => {
  let dataDir: string
  let plugin: Plugin | undefined

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alerts-provider-'))
    plugin = undefined
  })

  afterEach(async () => {
    await plugin?.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  async function seed(overrides: StoredAlertOverrides): Promise<Alert> {
    const store = new AlertStore(path.join(dataDir, DATABASE_FILE))
    await store.initialize()
    const alert = storedAlert(overrides)
    await store.commit({ alertId: alert.id, alert, history: [] })
    await store.close()
    return alert
  }

  function startPlugin(
    server: FakeServer,
    options: object = {},
    openStore?: OpenStore
  ): Plugin {
    plugin = alertsProviderPlugin(server.app, openStore)
    plugin.start(options, () => undefined)
    return plugin
  }

  it('identifies itself and offers its configuration schema', () => {
    const created = alertsProviderPlugin(fakeServer(dataDir).app)

    expect(created.id).to.equal('alerts-provider')
    expect(
      typeof created.schema === 'function' ? created.schema() : created.schema
    ).to.equal(AlertsProviderConfigSchema)
  })

  it('registers once, after restoring the active set from its data directory', async () => {
    const restored = await seed({ id: 'restored-1', path: 'bilge.high' })
    const server = fakeServer(dataDir)

    startPlugin(server)
    await server.settled

    expect(server.recorded.errors).to.deep.equal([])
    expect(server.recorded.registered).to.have.lengthOf(1)
    expect(
      server.recorded.activeAtRegistration[0].map((alert) => alert.id)
    ).to.deep.equal([restored.id])
    expect(fs.existsSync(path.join(dataDir, DATABASE_FILE))).to.equal(true)
  })

  it('publishes changes through alertsUpdate once registered', async () => {
    const server = fakeServer(dataDir)
    startPlugin(server)
    await server.settled

    const alert = await server.recorded.registered[0].raise(...raiseArgs())

    expect(server.recorded.updates.map((update) => update.id)).to.deep.equal([
      alert.id
    ])
  })

  it('does not publish what the restore changes before it registers', async () => {
    // A silence that ran out during the downtime is lifted while loading.
    await seed({
      id: 'expired-silence',
      silenced: true,
      silencedUntil: new Date(Date.now() - 1000).toISOString()
    })
    const server = fakeServer(dataDir)

    startPlugin(server)
    await server.settled

    expect(server.recorded.calls).to.deep.equal(['registerAlertsProvider'])
    expect(
      server.recorded.activeAtRegistration[0][0].silenced,
      'the restored alert is registered unsilenced'
    ).to.equal(false)
  })

  it('reports the Node requirement and does not register without node:sqlite', async () => {
    const server = fakeServer(dataDir)

    startPlugin(server, {}, openWithoutSqlite)
    await server.settled

    expect(server.recorded.registered).to.deep.equal([])
    expect(server.recorded.errors).to.have.lengthOf(1)
    expect(server.recorded.errors[0]).to.include('node:sqlite')
    expect(server.recorded.errors[0]).to.include('22.13.0')
    expect(server.recorded.errors[0]).to.include('23.4.0')
  })

  it('reports any other store failure as it is and does not register', async () => {
    const server = fakeServer(dataDir)
    const failing: OpenStore = () => Promise.reject(new Error('disk I/O error'))

    startPlugin(server, {}, failing)
    await server.settled

    expect(server.recorded.registered).to.deep.equal([])
    expect(server.recorded.errors).to.deep.equal(['disk I/O error'])
  })

  it('closes the store and does not register when the restore fails', async () => {
    const server = fakeServer(dataDir)
    const store = new ClosingStore()
    store.getAll = () => Promise.reject(new Error('unreadable row'))

    await captureConsole(async () => {
      startPlugin(server, {}, () => Promise.resolve(store))
      await server.settled
    })

    expect(server.recorded.registered).to.deep.equal([])
    expect(server.recorded.errors).to.deep.equal(['unreadable row'])
    expect(store.closed).to.equal(true)
  })

  it('reports a configuration the schema refuses without opening the store', async () => {
    const server = fakeServer(dataDir)
    let opened = false
    const openStore: OpenStore = () => {
      opened = true
      return Promise.resolve(new MockAlertStore())
    }

    startPlugin(server, { maxActiveAlerts: 0 }, openStore)
    await server.settled

    expect(opened).to.equal(false)
    expect(server.recorded.registered).to.deep.equal([])
    expect(server.recorded.errors[0]).to.include('/maxActiveAlerts')
  })

  it('closes the store when the server refuses the registration', async () => {
    const server = fakeServer(dataDir)
    const store = new ClosingStore()
    server.app.registerAlertsProvider = () => {
      throw new Error(
        'The alerts provider of plugin other is already registered'
      )
    }
    // registerAlertsProvider no longer settles, so wait on the error.
    const reported = new Promise<string>((resolve) => {
      server.app.setPluginError = resolve
    })

    startPlugin(server, {}, () => Promise.resolve(store))

    expect(await reported).to.include('already registered')
    expect(store.closed).to.equal(true)
  })

  it('resolves stop only once the store is closed', async () => {
    const server = fakeServer(dataDir)
    const store = new ClosingStore()
    const started = startPlugin(server, {}, () => Promise.resolve(store))
    await server.settled

    await started.stop()
    plugin = undefined

    expect(store.closed).to.equal(true)
  })

  it('resolves a second stop only once the first has closed the store', async () => {
    // Two configuration saves in a row stop the plugin twice, and the server
    // starts it again as each stop resolves.
    const server = fakeServer(dataDir)
    const store = new ClosingStore()
    let finishClose: () => void = () => undefined
    store.close = () =>
      new Promise((resolve) => {
        finishClose = () => {
          store.closed = true
          resolve()
        }
      })
    const started = startPlugin(server, {}, () => Promise.resolve(store))
    await server.settled

    const first = Promise.resolve(started.stop())
    const second = Promise.resolve(started.stop())
    plugin = undefined
    let secondResolved = false
    void second.then(() => {
      secondResolved = true
    })
    await new Promise((resolve) => setImmediate(resolve))

    expect(secondResolved, 'second stop resolved before the close').to.equal(
      false
    )
    finishClose()
    await Promise.all([first, second])
    expect(store.closed).to.equal(true)
  })

  it('neither registers nor keeps the store when stopped while loading', async () => {
    const server = fakeServer(dataDir)
    const store = new ClosingStore()
    let release: (store: IAlertStore) => void = () => undefined
    const gated: OpenStore = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const started = startPlugin(server, {}, gated)

    const stopping = started.stop()
    plugin = undefined
    release(store)
    await stopping

    expect(server.recorded.registered).to.deep.equal([])
    expect(server.recorded.errors).to.deep.equal([])
    expect(store.closed).to.equal(true)
  })
})
