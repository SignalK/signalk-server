/**
 * The alerts store as the main thread sees it: every call is a message to the
 * worker that owns the SQLite connection.
 */

import * as path from 'path'
import { Worker } from 'worker_threads'
import type {
  Alert,
  AlertHistoryPage,
  AlertHistoryQuery
} from '@signalk/server-api'
import type { AlertTransition, IAlertStore } from '../types'
import { asError } from './alertStore'
import type {
  StoreRequestBody,
  StoreResponse,
  StoreWorkerData
} from './workerProtocol'

/**
 * How long `close` waits for queued writes before giving up on them.
 *
 * Each write can wait out SQLite's busy timeout on a lock another process
 * holds, so a wedged lock could otherwise hold shutdown indefinitely. It
 * stays below the server's 8 s shutdown deadline, so that the timeout logs
 * and terminates the worker before the server force-exits.
 */
export const CLOSE_TIMEOUT_MS = 5000

const WORKER_SCRIPT = 'alertStoreWorker'

export interface WorkerAlertStoreOptions {
  /** Extra Node options for the worker thread. */
  execArgv?: string[]
  /** How long `close` waits for queued writes; defaults to CLOSE_TIMEOUT_MS. */
  closeTimeoutMs?: number
}

interface Pending {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}

/**
 * Start the worker script that sits beside this module.
 *
 * Built, the module and the worker are both compiled JavaScript. The test
 * suites run this module from TypeScript source through ts-node, and a worker
 * does not inherit the parent's require hooks, so there the worker registers
 * ts-node itself before loading its source. Transpile-only, because the main
 * thread has already type-checked the same files.
 */
function spawnStoreWorker(dbPath: string, execArgv: string[]): Worker {
  const workerData: StoreWorkerData = { dbPath }
  const extension = path.extname(__filename)
  const script = path.join(__dirname, `${WORKER_SCRIPT}${extension}`)
  if (extension !== '.ts') {
    return new Worker(script, { workerData, execArgv })
  }
  const tsNode = require.resolve('ts-node/register/transpile-only')
  const bootstrap =
    `require(${JSON.stringify(tsNode)});` + `require(${JSON.stringify(script)})`
  return new Worker(bootstrap, { eval: true, workerData, execArgv })
}

/**
 * Persistence through a worker-owned SQLite connection.
 *
 * Each call posts its request synchronously, so a commit's snapshot is taken
 * and its place in the queue fixed before the call returns. The worker
 * applies requests one at a time in that order, and each promise settles when
 * the worker has answered.
 */
export class WorkerAlertStore implements IAlertStore {
  private worker: Worker | undefined
  private nextId = 0
  private readonly pending = new Map<number, Pending>()

  constructor(
    private readonly dbPath: string,
    private readonly options: WorkerAlertStoreOptions = {}
  ) {}

  async initialize(): Promise<void> {
    if (this.worker) {
      return
    }

    const worker = spawnStoreWorker(this.dbPath, this.options.execArgv ?? [])
    worker.on('message', (response: StoreResponse) => {
      this.settle(response)
    })
    worker.on('error', (error) => {
      this.abandon(worker, asError(error))
    })
    worker.on('exit', (code) => {
      this.abandon(
        worker,
        new Error(`The alerts store worker exited with code ${String(code)}`)
      )
    })
    this.worker = worker

    try {
      await this.request({ kind: 'open' })
    } catch (error) {
      // Nobody closes a store that never opened, so the worker goes now.
      this.worker = undefined
      await worker.terminate()
      throw error
    }
  }

  /**
   * Wait for every queued write, then close the database and stop the
   * worker. Writes still queued after the close timeout are abandoned.
   */
  async close(): Promise<void> {
    const worker = this.worker
    if (!worker) {
      return
    }
    // Requests made from here on fail at once rather than queue behind the
    // close, where the worker would find the database gone.
    const closed = this.request({ kind: 'close' })
    this.worker = undefined

    const timeoutMs = this.options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS
    let timer: NodeJS.Timeout | undefined
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), timeoutMs)
    })
    try {
      const outcome = await Promise.race([closed, timedOut])
      if (outcome === 'timeout') {
        console.error(
          `The alerts store did not finish its queued writes within ` +
            `${String(timeoutMs)} ms and was stopped with them pending.`
        )
      }
    } finally {
      clearTimeout(timer)
      await worker.terminate()
    }
  }

  async getAll(): Promise<Alert[]> {
    return (await this.request({ kind: 'getAll' })) as Alert[]
  }

  async commit(transition: AlertTransition): Promise<void> {
    await this.request({ kind: 'commit', transition })
  }

  async queryHistory(query: AlertHistoryQuery): Promise<AlertHistoryPage> {
    return (await this.request({
      kind: 'queryHistory',
      query
    })) as AlertHistoryPage
  }

  async pruneHistory(olderThanDays: number): Promise<number> {
    return (await this.request({
      kind: 'pruneHistory',
      olderThanDays
    })) as number
  }

  /**
   * Post a request. Not async: the post has to happen before the caller
   * continues, since the order of posts is the order of writes.
   */
  private request(body: StoreRequestBody): Promise<unknown> {
    const worker = this.worker
    if (!worker) {
      return Promise.reject(
        new Error('The alerts store is not open. Call initialize() first.')
      )
    }
    const id = this.nextId++
    const settled = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
    })
    worker.postMessage({ ...body, id })
    return settled
  }

  private settle(response: StoreResponse): void {
    const pending = this.pending.get(response.id)
    if (!pending) {
      return
    }
    this.pending.delete(response.id)
    if (response.ok) {
      pending.resolve(response.value)
    } else {
      const error = new Error(response.message)
      pending.reject(
        response.code === undefined
          ? error
          : Object.assign(error, { code: response.code })
      )
    }
  }

  /**
   * Fail every request the worker will now never answer. The store stays
   * unusable until reopened; the manager reports it as degraded.
   */
  private abandon(worker: Worker, error: Error): void {
    if (this.worker === worker) {
      this.worker = undefined
    }
    for (const pending of this.pending.values()) {
      pending.reject(error)
    }
    this.pending.clear()
  }
}
