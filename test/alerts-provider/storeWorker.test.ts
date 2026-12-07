/**
 * The alert manager on the worker-owned SQLite store.
 *
 * The store's connection lives in a worker so that SQLite never blocks the
 * event loop that annunciates alerts, and every write is queued in the order
 * its transition happened. These run the real manager on a real database file
 * and check both from the outside: a database another connection has locked,
 * and listeners that react to one transition with the next.
 */

import { expect } from 'chai'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { DatabaseSync } from 'node:sqlite'
import type { Worker } from 'worker_threads'
import { isAlertsError, type Alert } from '@signalk/server-api'
import {
  AlertManager,
  STORE_RETRY_INTERVAL_MS,
  type AlertEvent,
  type StoreFailureEvent
} from '../../packages/alerts-provider-plugin/src/alertManager'
import { parseConfig } from '../../packages/alerts-provider-plugin/src/config'
import {
  WorkerAlertStore,
  type WorkerAlertStoreOptions
} from '../../packages/alerts-provider-plugin/src/store/workerAlertStore'
import type {
  AlertTransition,
  IAlertStore
} from '../../packages/alerts-provider-plugin/src/types'
import { FakeTimerFunctions } from './helpers/fakeTimerFunctions'
import {
  captureConsole,
  operator,
  raiseArgs,
  storedAlert
} from './helpers/fixtures'

/** How long the test's own connection holds the write lock. */
const LOCK_HELD_MS = 200

/** A close timeout that runs out well inside LOCK_HELD_MS. */
const SHORT_CLOSE_TIMEOUT_MS = 50

/** The timer that must keep firing while the store waits on the lock. */
const PROBE_TIMER_MS = 50

/**
 * Slack for a probe timer on a loaded test machine. Far below the store's
 * busy timeout, so a write that blocks the event loop cannot hide in it.
 */
const TIMER_SLACK_MS = 150

function sqlite(): typeof import('node:sqlite') {
  const module = process.getBuiltinModule('node:sqlite')
  if (!module) {
    throw new Error('These tests need node:sqlite')
  }
  return module
}

/** Alerts raised while the lock holds their writes in the queue. */
const QUEUED_PATHS = ['bilge.high', 'engine.hot', 'battery.low']

/** How often and how long `waitFor` checks a detached sweep's outcome. */
const POLL_INTERVAL_MS = 10
const POLL_LIMIT_MS = 5000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The error a promise rejected with. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (err) {
    return err as Error
  }
  return expect.fail('expected a rejection, got a resolved promise')
}

/** A transition that writes one new alert. */
function newAlertTransition(): AlertTransition {
  const alert = storedAlert()
  return { alertId: alert.id, alert, history: [] }
}

/**
 * The thread behind a store. No public method exposes it, and these tests
 * need to stop it the way a crash would.
 */
function workerOf(store: WorkerAlertStore): Worker {
  return (store as unknown as { worker: Worker }).worker
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + POLL_LIMIT_MS
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('Condition not met in time')
    }
    await sleep(POLL_INTERVAL_MS)
  }
}

describe('alerts store worker', () => {
  let tempDir: string
  let dbPath: string
  let stores: IAlertStore[]
  let managers: AlertManager[]
  let outsider: DatabaseSync | undefined

  const config = parseConfig({})

  async function openStore(
    options?: WorkerAlertStoreOptions
  ): Promise<WorkerAlertStore> {
    const store = new WorkerAlertStore(dbPath, options)
    stores.push(store)
    await store.initialize()
    return store
  }

  function openManager(
    store: IAlertStore,
    publish: (alert: Alert) => void = () => undefined,
    timers = new FakeTimerFunctions()
  ): AlertManager {
    const manager = new AlertManager(config, publish, timers, store)
    managers.push(manager)
    return manager
  }

  /** A second connection to the file, as a backup job or sqlite3 would be. */
  function openOutsider(): DatabaseSync {
    outsider = new (sqlite().DatabaseSync)(dbPath)
    return outsider
  }

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alerts-worker-'))
    dbPath = path.join(tempDir, 'alerts.db')
    stores = []
    managers = []
    outsider = undefined
  })

  afterEach(async () => {
    try {
      if (outsider?.isTransaction) {
        outsider.exec('ROLLBACK')
      }
      outsider?.close()
      for (const manager of managers) {
        manager.stop()
      }
      for (const store of stores) {
        await store.close()
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('publishes and keeps timers running while another connection holds the write lock', async () => {
    const store = await openStore()
    const published: Alert[] = []
    const manager = openManager(store, (alert) => published.push(alert))
    const lock = openOutsider()
    lock.exec('BEGIN IMMEDIATE')

    const probeStart = Date.now()
    const probe = new Promise<number>((resolve) =>
      setTimeout(() => resolve(Date.now() - probeStart), PROBE_TIMER_MS)
    )
    const release = sleep(LOCK_HELD_MS).then(() => lock.exec('COMMIT'))

    const raising = manager.raise(...raiseArgs({ path: 'bilge.high' }))

    expect(
      published.map((alert) => alert.path),
      'the alert is published before its write lands'
    ).to.deep.equal(['bilge.high'])
    expect(await probe, 'the probe timer fires on time').to.be.below(
      PROBE_TIMER_MS + TIMER_SLACK_MS
    )

    await release
    const raised = await raising

    expect(manager.status().degraded, 'the write waited, not failed').to.equal(
      false
    )
    const row = lock
      .prepare('SELECT state FROM alerts WHERE id = ?')
      .get(raised.id) as { state: string } | undefined
    expect(row?.state, 'the write landed once the lock was released').to.equal(
      'unacknowledged'
    )
  })

  it('reports a write the worker could not apply as degraded and resyncs once writes land again', async () => {
    const store = await openStore()
    const manager = openManager(store)
    const failures: StoreFailureEvent[] = []
    manager.on('storeError', (event: StoreFailureEvent) => failures.push(event))
    const outside = openOutsider()
    outside.exec(`
      CREATE TRIGGER refuse_writes BEFORE INSERT ON alerts
      BEGIN SELECT RAISE(ABORT, 'injected write failure'); END
    `)

    const { result: refused } = await captureConsole(() =>
      manager.raise(...raiseArgs({ path: 'bilge.high' }))
    )

    expect(manager.status().degraded).to.equal(true)
    expect(failures.map((failure) => failure.operation)).to.deep.equal([
      'commit'
    ])
    expect(failures[0].error.message).to.include('injected write failure')

    outside.exec('DROP TRIGGER refuse_writes')
    const later = await manager.raise(...raiseArgs({ path: 'engine.hot' }))
    await waitFor(() => !manager.status().degraded)

    const stored = outside
      .prepare('SELECT id FROM alerts ORDER BY id')
      .all()
      .map((row) => row.id)
    expect(stored, 'the resync wrote the refused alert').to.have.members([
      refused.id,
      later.id
    ])
    const { entries } = await store.queryHistory({ alertId: refused.id })
    expect(
      entries.map((entry) => entry.eventType),
      'the refused raise is in the audit trail'
    ).to.deep.equal(['raise'])
  })

  /** An outside trigger that makes every new alert row fail to insert. */
  function refuseWrites(outside: DatabaseSync): void {
    outside.exec(`
      CREATE TRIGGER refuse_writes BEFORE INSERT ON alerts
      BEGIN SELECT RAISE(ABORT, 'injected write failure'); END
    `)
  }

  it('catches up state and held audit entries on its own once writes land again', async () => {
    const store = await openStore()
    const timers = new FakeTimerFunctions()
    const manager = openManager(store, undefined, timers)
    const outside = openOutsider()
    refuseWrites(outside)

    const { result: refused } = await captureConsole(() =>
      manager.raise(...raiseArgs({ path: 'bilge.high' }))
    )
    const refusedAt = new Date().toISOString()
    expect(manager.status().degraded).to.equal(true)

    outside.exec('DROP TRIGGER refuse_writes')
    timers.advanceTime(STORE_RETRY_INTERVAL_MS)
    await waitFor(() => !manager.status().degraded)

    const stored = outside
      .prepare('SELECT id FROM alerts')
      .all()
      .map((row) => row.id)
    expect(stored, 'the retry wrote the refused alert').to.deep.equal([
      refused.id
    ])
    const { entries } = await store.queryHistory({ alertId: refused.id })
    expect(
      entries.map((entry) => entry.eventType),
      'the held raise is in the audit trail'
    ).to.deep.equal(['raise'])
    expect(
      entries[0].timestamp <= refusedAt,
      'the held entry keeps the time it happened'
    ).to.equal(true)
  })

  it('keeps retrying while the store still refuses writes', async () => {
    const store = await openStore()
    const timers = new FakeTimerFunctions()
    const manager = openManager(store, undefined, timers)
    const failures: StoreFailureEvent[] = []
    manager.on('storeError', (event: StoreFailureEvent) => failures.push(event))
    const outside = openOutsider()
    refuseWrites(outside)

    const { result: refused } = await captureConsole(async () => {
      const raised = await manager.raise(...raiseArgs({ path: 'bilge.high' }))
      timers.advanceTime(STORE_RETRY_INTERVAL_MS)
      await waitFor(() => failures.length === 2)
      return raised
    })
    expect(failures.map((failure) => failure.operation)).to.deep.equal([
      'commit',
      'resync'
    ])
    expect(manager.status().degraded).to.equal(true)

    outside.exec('DROP TRIGGER refuse_writes')
    timers.advanceTime(STORE_RETRY_INTERVAL_MS)
    await waitFor(() => !manager.status().degraded)

    const { entries } = await store.queryHistory({ alertId: refused.id })
    expect(
      entries.map((entry) => entry.eventType),
      'a failed retry holds the entries for the next one'
    ).to.deep.equal(['raise'])
  })

  it('cancels a pending retry on stop and still drains on close', async () => {
    const store = await openStore()
    const timers = new FakeTimerFunctions()
    const manager = openManager(store, undefined, timers)
    const failures: StoreFailureEvent[] = []
    manager.on('storeError', (event: StoreFailureEvent) => failures.push(event))
    const outside = openOutsider()
    refuseWrites(outside)

    await captureConsole(() =>
      manager.raise(...raiseArgs({ path: 'bilge.high' }))
    )
    outside.exec('DROP TRIGGER refuse_writes')
    const lock = outside
    lock.exec('BEGIN IMMEDIATE')
    const queued = manager.raise(...raiseArgs({ path: 'engine.hot' }))

    manager.stop()
    expect(timers.getPendingCount(), 'no timer outlives the stop').to.equal(0)
    timers.advanceTime(STORE_RETRY_INTERVAL_MS)

    const release = sleep(LOCK_HELD_MS).then(() => lock.exec('COMMIT'))
    await store.close()
    await release
    await queued

    const stored = lock
      .prepare('SELECT path FROM alerts')
      .all()
      .map((row) => row.path)
    expect(stored, 'the write queued before stop landed').to.deep.equal([
      'engine.hot'
    ])
    expect(failures.map((failure) => failure.operation)).to.deep.equal([
      'commit'
    ])
  })

  it('lands every queued write before close resolves', async () => {
    const store = await openStore()
    const manager = openManager(store)
    const lock = openOutsider()
    lock.exec('BEGIN IMMEDIATE')

    const raising = QUEUED_PATHS.map((alertPath) =>
      manager.raise(...raiseArgs({ path: alertPath }))
    )
    const release = sleep(LOCK_HELD_MS).then(() => lock.exec('COMMIT'))
    manager.stop()
    await store.close()
    await release
    await Promise.all(raising)

    const count = lock.prepare('SELECT count(*) AS n FROM alerts').get() as {
      n: number
    }
    expect(count.n).to.equal(QUEUED_PATHS.length)
  })

  it('fails pending and later requests when the worker dies', async () => {
    const store = await openStore()
    const lock = openOutsider()
    lock.exec('BEGIN IMMEDIATE')

    // The first commit holds the worker on the lock, so the second is
    // still pending in its queue when the worker goes.
    const blocked = store.commit(newAlertTransition())
    const pending = store.commit(newAlertTransition())
    const dying = workerOf(store).terminate()
    const release = sleep(LOCK_HELD_MS).then(() => lock.exec('COMMIT'))

    const pendingError = await rejectionOf(pending)
    await Promise.allSettled([blocked, dying, release])

    expect(pendingError.message).to.include('exited')
    const laterError = await rejectionOf(store.commit(newAlertTransition()))
    expect(laterError.message).to.include('not open')
  })

  it('rejects a history cursor it did not issue with the alerts error code', async () => {
    const store = await openStore()

    const error = await rejectionOf(
      store.queryHistory({ before: 'not a cursor' })
    )

    expect(isAlertsError(error, 'INVALID_HISTORY_CURSOR')).to.equal(true)
  })

  it('stops waiting for queued writes once the close timeout runs out', async () => {
    const store = await openStore({ closeTimeoutMs: SHORT_CLOSE_TIMEOUT_MS })
    const lock = openOutsider()
    lock.exec('BEGIN IMMEDIATE')
    const queued = store.commit(newAlertTransition())
    const release = sleep(LOCK_HELD_MS).then(() => lock.exec('COMMIT'))

    const closeStart = Date.now()
    const { errors } = await captureConsole(() => store.close())
    const closeMs = Date.now() - closeStart
    await Promise.allSettled([queued, release])

    expect(
      closeMs,
      'close returns once the worker can stop, not after the write'
    ).to.be.below(LOCK_HELD_MS + TIMER_SLACK_MS)
    expect(errors.map((args) => String(args[0]))).to.satisfy(
      (messages: string[]) =>
        messages.some((message) =>
          message.includes('stopped with them pending')
        )
    )
  })

  it('persists an acknowledgment made while the raise is announced after the raise', async () => {
    const first = await openStore()
    const manager = openManager(first)
    let acknowledging: Promise<unknown> | undefined
    manager.on('alert', (event: AlertEvent) => {
      if (event.type === 'raised') {
        acknowledging = manager.acknowledge(event.alert.id, {}, operator())
      }
    })

    const raised = await manager.raise(...raiseArgs())
    await acknowledging
    manager.stop()
    await first.close()

    const second = await openStore()
    const restarted = openManager(second)
    await restarted.loadFromStore()

    expect(restarted.get(raised.id)?.state).to.equal('acknowledged')
    const { entries } = await second.queryHistory({ alertId: raised.id })
    expect(
      entries.map((entry) => entry.eventType).reverse(),
      'the audit trail lists the raise before the acknowledgment'
    ).to.deep.equal(['raise', 'acknowledge'])
  })
})
