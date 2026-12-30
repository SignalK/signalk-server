/**
 * Alerts provider plugin.
 *
 * Restores the active alerts from the database, then registers the manager as
 * the server's alerts provider. The server holds no provider until then, so
 * nothing reaches the manager before its state is back.
 */

import * as path from 'path'
import type {
  AlertsProviderRegistry,
  Plugin,
  ServerAPI
} from '@signalk/server-api'
import { AlertManager } from './alertManager'
import { AlertsProviderConfigSchema, parseConfig } from './config'
import { WorkerAlertStore } from './store/workerAlertStore'
import type { IAlertStore } from './types'

const DATABASE_FILE = 'alerts.db'

/** The parts of the server API the plugin uses. */
export type AlertsProviderApp = AlertsProviderRegistry &
  Pick<ServerAPI, 'getDataDirPath' | 'setPluginError'>

/** Open the database at `dbPath`, ready for the manager to load. */
export type OpenStore = (dbPath: string) => Promise<IAlertStore>

/**
 * Open the SQLite store in its worker. `node:sqlite` is loaded there rather
 * than when the plugin is, so a Node without it fails this plugin's start with
 * the version it needs instead of failing to load it at all.
 */
async function openSqliteStore(dbPath: string): Promise<IAlertStore> {
  const store = new WorkerAlertStore(dbPath)
  await store.initialize()
  return store
}

interface Provider {
  manager: AlertManager
  store: IAlertStore
  registered: boolean
}

async function shutDown({ manager, store }: Provider): Promise<void> {
  manager.stop()
  await store.close()
}

export default function alertsProviderPlugin(
  app: AlertsProviderApp,
  openStore: OpenStore = openSqliteStore
): Plugin {
  /** The provider of the current start, once it is up; undefined if it failed. */
  let current: Promise<Provider | undefined> | undefined
  /** Bumped by every start and stop, so a start can tell it was overtaken. */
  let generation = 0
  /** The latest stop; settles once it and every stop before it are done. */
  let stopping: Promise<void> = Promise.resolve()

  async function open(options: unknown): Promise<Provider> {
    const config = parseConfig(options)
    const store = await openStore(
      path.join(app.getDataDirPath(), DATABASE_FILE)
    )
    const provider: Provider = {
      manager: new AlertManager(
        config,
        (alert) => {
          // The server publishes the active set itself on registration, so
          // what the restore changes is not news before then.
          if (provider.registered) {
            app.alertsUpdate(alert)
          }
        },
        undefined,
        store
      ),
      store,
      registered: false
    }
    try {
      await provider.manager.loadFromStore()
    } catch (error) {
      await shutDown(provider)
      throw error
    }
    return provider
  }

  function reportFailure(error: unknown): undefined {
    app.setPluginError(error instanceof Error ? error.message : String(error))
    return undefined
  }

  async function start(
    options: unknown,
    startGeneration: number
  ): Promise<Provider | undefined> {
    let provider: Provider
    try {
      provider = await open(options)
    } catch (error) {
      return reportFailure(error)
    }

    // A stop while the store was loading has already moved on: this start
    // must neither register nor keep the store open.
    if (startGeneration !== generation) {
      await shutDown(provider)
      return undefined
    }

    try {
      app.registerAlertsProvider(provider.manager)
    } catch (error) {
      await shutDown(provider)
      return reportFailure(error)
    }
    provider.registered = true
    return provider
  }

  return {
    id: 'alerts-provider',
    name: 'Alerts provider (built-in)',
    description:
      'Runs the alert lifecycle behind the alerts API: escalation, ' +
      'silencing, stale sources, and the persisted active set and history.',
    schema: () => AlertsProviderConfigSchema,

    start(options: object) {
      generation += 1
      current = start(options, generation)
    },

    /**
     * Resolves once the store is closed. The server drops the registration
     * itself when the plugin stops.
     */
    stop() {
      generation += 1
      const pending = current
      current = undefined
      // Chained, so a stop during another's close resolves only after it: the
      // server starts the plugin again as each stop resolves.
      const previous = stopping
      stopping = (async () => {
        await previous.catch(() => undefined)
        const provider = await pending
        if (provider) {
          await shutDown(provider)
        }
      })()
      return stopping
    }
  }
}
