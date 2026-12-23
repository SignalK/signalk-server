/**
 * Worker entry that owns the alerts database connection.
 *
 * node:sqlite is synchronous, so a write waiting on a lock another process
 * holds would stall whichever thread runs it. Here that is this worker, not
 * the event loop that annunciates alerts.
 */

import { parentPort, workerData } from 'worker_threads'
import { isAlertsError } from '@signalk/server-api'
import { AlertStore, asError } from './alertStore'
import type {
  StoreRequest,
  StoreResponse,
  StoreWorkerData
} from './workerProtocol'

const port = parentPort
if (!port) {
  throw new Error('alertStoreWorker must run in a worker thread')
}

const store = new AlertStore((workerData as StoreWorkerData).dbPath)

function handle(request: StoreRequest): Promise<unknown> {
  switch (request.kind) {
    case 'open':
      return store.initialize()
    case 'getAll':
      return store.getAll()
    case 'commit':
      return store.commit(request.transition)
    case 'queryHistory':
      return store.queryHistory(request.query)
    case 'pruneHistory':
      return store.pruneHistory(request.olderThanDays)
    case 'close':
      return store.close()
  }
}

// Chained, so requests are applied strictly in the order they arrived even if
// a store method ever stops settling synchronously.
let queue: Promise<void> = Promise.resolve()

port.on('message', (request: StoreRequest) => {
  queue = queue.then(async () => {
    let response: StoreResponse
    try {
      response = { id: request.id, ok: true, value: await handle(request) }
    } catch (error) {
      response = {
        id: request.id,
        ok: false,
        message: asError(error).message,
        code: isAlertsError(error) ? error.code : undefined
      }
    }
    port.postMessage(response)
  })
})
