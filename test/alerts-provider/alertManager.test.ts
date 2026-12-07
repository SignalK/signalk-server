import { expect } from 'chai'
import {
  AlertManager,
  MAX_HELD_HISTORY,
  STORE_RETRY_INTERVAL_MS,
  type AlertEvent,
  type StoreFailureEvent
} from '../../packages/alerts-provider-plugin/src/alertManager'
import {
  parseConfig,
  type AlertManagerConfig
} from '../../packages/alerts-provider-plugin/src/config'
import {
  AlertLimitReachedError,
  AlertOccurrenceMismatchError,
  AlertNotFoundError,
  InvalidEscalationError,
  InvalidSilenceDurationError,
  isAlertsProvider,
  type Alert,
  type AlertActor
} from '@signalk/server-api'
import type { AlertTransition } from '../../packages/alerts-provider-plugin/src/types'
import { FakeTimerFunctions } from './helpers/fakeTimerFunctions'
import {
  asContext,
  asPath,
  captureConsole,
  FailingAlertStore,
  ignorePublish,
  MockAlertStore,
  operator,
  OPERATOR_SOURCE,
  presentAlert,
  raiseArgs,
  sourceActor,
  storedAlert
} from './helpers/fixtures'

/**
 * Every raise arms its alert's liveness timer, so a pending count is the timers
 * under test plus one for each alert whose condition is active.
 */
const LIVENESS_TIMER = 1

/** A failed store write arms one timer to retry the resync. */
const STORE_RETRY_TIMER = 1

/**
 * Assert that a promise rejects with an error whose message contains `message`.
 */
async function expectRejection(promise: Promise<unknown>, message: string) {
  try {
    await promise
  } catch (err) {
    expect((err as Error).message).to.include(message)
    return
  }
  expect.fail(`expected rejection containing "${message}"`)
}

/** The error a promise rejected with, for assertions about its type. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (err) {
    return err as Error
  }
  return expect.fail('expected a rejection, got a resolved promise')
}

/**
 * Persistence whose commits fail on a schedule the test writes.
 *
 * Attempts are numbered from 1 in the order the manager makes them, and a
 * resync's re-commits are attempts like any other, so a test can fail the
 * recovery itself rather than only the write that triggered it.
 */
class ScriptedAlertStore extends MockAlertStore {
  failAttempt: (attempt: number) => boolean = () => false
  private attempts = 0

  commit(transition: AlertTransition): Promise<void> {
    this.attempts += 1
    if (this.failAttempt(this.attempts)) {
      return Promise.reject(new Error('SQLite disk I/O error'))
    }
    return super.commit(transition)
  }
}

/**
 * Persistence that lets a test run a lifecycle write while the resync sweep is
 * suspended mid-way, which is the only way to reach the sweep's own race.
 */
class RacingAlertStore extends MockAlertStore {
  failWhen: (transition: AlertTransition) => boolean = () => false
  duringSweep?: () => Promise<void>
  private raced = false

  async commit(transition: AlertTransition): Promise<void> {
    if (this.failWhen(transition)) {
      return Promise.reject(new Error('SQLite disk I/O error'))
    }
    await super.commit(transition)
    // A sweep re-commit carries no audit entries; a lifecycle write does.
    if (transition.history.length === 0 && !this.raced && this.duringSweep) {
      this.raced = true
      await this.duringSweep()
    }
  }
}

/**
 * Persistence whose commits wait for the test to release them, in the order
 * they arrive, so a test can decide which of two writes in flight lands first.
 */
class GatedAlertStore extends MockAlertStore {
  private gates: Array<Promise<Error | undefined>> = []

  /** Gate the next commit to arrive; release it with an error to fail it. */
  hold(): (error?: Error) => void {
    let release: (error?: Error) => void = () => undefined
    this.gates.push(
      new Promise((resolve) => {
        release = resolve
      })
    )
    return release
  }

  async commit(transition: AlertTransition): Promise<void> {
    const gate = this.gates.shift()
    const error = gate ? await gate : undefined
    if (error) {
      throw error
    }
    return super.commit(transition)
  }
}

const SILENCE_DURATION_ERROR =
  'Silence duration must be a positive number of seconds'

describe('AlertManager', () => {
  let manager: AlertManager
  let fakeTimers: FakeTimerFunctions
  let events: AlertEvent[]
  let defaultConfig: AlertManagerConfig

  beforeEach(() => {
    fakeTimers = new FakeTimerFunctions()
    events = []
    defaultConfig = parseConfig({})
    manager = new AlertManager(defaultConfig, ignorePublish, fakeTimers)
    manager.on('alert', (event: AlertEvent) => events.push(event))
  })

  afterEach(() => {
    manager.stop()
  })

  describe('typed errors', () => {
    it('rejects an unknown alert id with AlertNotFoundError everywhere', async () => {
      const mutators: Array<() => Promise<unknown>> = [
        () => manager.acknowledge('missing', {}, operator()),
        () => manager.escalate('missing', 'alarm', operator()),
        () => manager.silence('missing', undefined, operator()),
        () => manager.clearCondition('missing', sourceActor())
      ]

      for (const mutate of mutators) {
        const error = await rejectionOf(mutate())
        expect(error).to.be.instanceOf(AlertNotFoundError)
        expect((error as AlertNotFoundError).code).to.equal('ALERT_NOT_FOUND')
        // The id belongs in the message: a REST layer selects on the code, an
        // operator reading a log needs to know which alert.
        expect(error.message).to.include('missing')
      }
    })

    it('rejects a de-escalation with InvalidEscalationError', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'alarm' }))

      const error = await rejectionOf(
        manager.escalate(alert.id, 'warning', operator())
      )

      expect(error).to.be.instanceOf(InvalidEscalationError)
      expect((error as InvalidEscalationError).code).to.equal(
        'INVALID_ESCALATION'
      )
    })

    it('rejects a silence duration that is not positive with InvalidSilenceDurationError', async () => {
      const alert = await manager.raise(...raiseArgs())

      const error = await rejectionOf(manager.silence(alert.id, 0, operator()))

      expect(error).to.be.instanceOf(InvalidSilenceDurationError)
      expect((error as InvalidSilenceDurationError).code).to.equal(
        'INVALID_SILENCE_DURATION'
      )
    })
  })

  describe('as an alerts provider', () => {
    const PLUGIN_X: AlertActor = operator('plugin-x')

    let store: MockAlertStore
    let published: Alert[]

    beforeEach(() => {
      manager.stop()
      store = new MockAlertStore()
      published = []
      manager = new AlertManager(
        defaultConfig,
        (alert) => published.push(alert),
        fakeTimers,
        store
      )
    })

    it('implements the AlertsProvider interface', () => {
      expect(isAlertsProvider(manager)).to.equal(true)
    })

    it('records the actor of every operation in the audit trail, not the source of the alert', async () => {
      // A warning, so escalating to alarm is a real escalation.
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', $source: 'device-a' })
      )
      await manager.silence(alert.id, undefined, PLUGIN_X)
      await manager.escalate(alert.id, 'alarm', PLUGIN_X)
      await manager.silenceAll(PLUGIN_X)
      await manager.acknowledge(alert.id, {}, PLUGIN_X)
      await manager.clearCondition(alert.id, PLUGIN_X)

      const actions = store.history.slice(1)
      expect(actions.map((entry) => entry.eventType)).to.deep.equal([
        'silence',
        'escalate',
        'silence',
        'acknowledge',
        'clear'
      ])
      for (const entry of actions) {
        expect(entry.$source).to.equal(OPERATOR_SOURCE)
        expect(entry.userId).to.equal('plugin-x')
      }
      expect(store.history[0].$source).to.equal('device-a')
    })

    it('records the actor of a raise as the alert source and the user', async () => {
      const [request] = raiseArgs()
      const alert = await manager.raise(request, PLUGIN_X)

      expect(alert.$source).to.equal(OPERATOR_SOURCE)
      expect(store.history[0].$source).to.equal(OPERATOR_SOURCE)
      expect(store.history[0].userId).to.equal('plugin-x')
    })

    it('names the acknowledging user on the alert', async () => {
      const alert = await manager.raise(...raiseArgs())

      const result = await manager.acknowledge(alert.id, {}, PLUGIN_X)

      expect(result.alert?.acknowledgedBy).to.equal('plugin-x')
    })

    it('accepts an acknowledgment naming the current occurrence', async () => {
      const alert = await manager.raise(...raiseArgs())

      const result = await manager.acknowledge(
        alert.id,
        { occurrence: alert.occurrence },
        PLUGIN_X
      )

      expect(result.alert?.state).to.equal('acknowledged')
    })

    it('publishes every change, in the order it happened', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.acknowledge(alert.id, {}, PLUGIN_X)

      expect(published.map((value) => value.state)).to.deep.equal([
        'unacknowledged',
        'acknowledged'
      ])
      expect(published[1]).to.deep.equal(manager.get(alert.id))
    })

    it('publishes the terminal value of an alert that leaves the active set', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'caution' }))
      published.length = 0

      await manager.clearCondition(alert.id, sourceActor())

      expect(published).to.have.lengthOf(1)
      expect(published[0].id).to.equal(alert.id)
      expect(published[0].state).to.equal('normal')
      expect(published[0].clearReason).to.equal('condition')
      expect(manager.get(alert.id)).to.equal(null)
    })

    it('does not publish an identical repeat', async () => {
      await manager.raise(...raiseArgs())
      published.length = 0

      await manager.raise(...raiseArgs())

      expect(published).to.have.lengthOf(0)
    })

    it('publishes nothing once stopped', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))
      published.length = 0
      manager.stop()

      await manager.acknowledge(alert.id, {}, PLUGIN_X)
      fakeTimers.advanceTime(defaultConfig.escalation.timeoutSeconds * 1000)

      expect(published).to.have.lengthOf(0)
    })

    it('serves the audit trail from its store', async () => {
      const alert = await manager.raise(...raiseArgs())

      const page = await manager.history({ alertId: alert.id })

      expect(page.entries.map((entry) => entry.eventType)).to.deep.equal([
        'raise'
      ])
    })

    it('serves an empty audit trail without a store', async () => {
      const storeless = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers
      )
      await storeless.raise(...raiseArgs())

      expect(await storeless.history({})).to.deep.equal({ entries: [] })
      storeless.stop()
    })

    it('reports the store as healthy in its status', () => {
      expect(manager.status()).to.deep.equal({ degraded: false })
    })

    it('silences for the requested number of seconds', async () => {
      const alert = await manager.raise(...raiseArgs())
      const before = Date.now()

      const silenced = await manager.silence(alert.id, 30, PLUGIN_X)

      const until = Date.parse(silenced.silencedUntil ?? '')
      expect(until - before).to.be.within(30 * 1000, 31 * 1000)
    })
  })

  describe('active alert cap', () => {
    beforeEach(() => {
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, maxActiveAlerts: 2 },
        ignorePublish,
        fakeTimers
      )
    })

    async function raisePath(path: string) {
      return manager.raise(...raiseArgs({ path }))
    }

    it('refuses a new alert past the cap and keeps the ones it has', async () => {
      await raisePath('one')
      await raisePath('two')

      const { result: error } = await captureConsole(() =>
        rejectionOf(raisePath('three'))
      )

      expect(error).to.be.instanceOf(AlertLimitReachedError)
      expect((error as AlertLimitReachedError).code).to.equal(
        'ALERT_LIMIT_REACHED'
      )
      expect(manager.list()).to.have.lengthOf(2)
    })

    it('still updates an alert that already exists at the cap', async () => {
      await raisePath('one')
      const two = await raisePath('two')

      const updated = await manager.raise(
        ...raiseArgs({ path: 'two', message: 'louder' })
      )

      expect(updated.id).to.equal(two.id)
      expect(updated.message).to.equal('louder')
    })

    it('accepts a new alert again once one resolves', async () => {
      const one = await raisePath('one')
      await raisePath('two')
      await manager.clearCondition(one.id, sourceActor())
      await manager.acknowledge(one.id, {}, operator())

      const three = await raisePath('three')

      expect(three.path).to.equal('three')
    })

    it('logs the cap once, not once per refusal', async () => {
      await raisePath('one')
      await raisePath('two')

      const { errors, warnings } = await captureConsole(async () => {
        await rejectionOf(raisePath('three'))
        await rejectionOf(raisePath('four'))
      })

      expect([...errors, ...warnings]).to.have.lengthOf(1)
    })

    it('lets a more urgent alert displace the least urgent one', async () => {
      await manager.raise(...raiseArgs({ path: 'one', priority: 'caution' }))
      await manager.raise(...raiseArgs({ path: 'two', priority: 'caution' }))
      events = []

      const emergency = await captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'flooding', priority: 'emergency' }))
      )

      expect(emergency.result.priority).to.equal('emergency')
      const active = manager.list().map((alert) => alert.path)
      expect(active).to.include('flooding')
      // Among equals the stalest gives way: the one whose state changed
      // longest ago.
      expect(active).to.deep.equal(['two', 'flooding'])
    })

    it('announces and records a displacement', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, maxActiveAlerts: 2 },
        ignorePublish,
        fakeTimers,
        store
      )
      const seen: AlertEvent[] = []
      manager.on('alert', (event: AlertEvent) => seen.push(event))
      await manager.raise(...raiseArgs({ path: 'one', priority: 'caution' }))
      await manager.raise(...raiseArgs({ path: 'two', priority: 'caution' }))
      store.resetHistory()

      await captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'flooding', priority: 'alarm' }))
      )

      // The mirror has to learn the displaced alert is gone, and that its
      // condition did not end: a consumer must not report it as recovered.
      const cleared = seen.filter((e) => e.type === 'cleared')
      expect(cleared).to.have.lengthOf(1)
      expect(cleared[0].alert.path).to.equal('one')
      expect(cleared[0].alert.clearReason).to.equal('displaced')
      const displaced = store.history.find(
        (entry) => entry.details?.reason === 'displaced'
      )
      expect(displaced?.eventType).to.equal('clear')
    })

    it('still refuses an alert no less urgent than everything active', async () => {
      await manager.raise(...raiseArgs({ path: 'one', priority: 'alarm' }))
      await manager.raise(...raiseArgs({ path: 'two', priority: 'alarm' }))

      const { result: error } = await captureConsole(() =>
        rejectionOf(
          manager.raise(...raiseArgs({ path: 'three', priority: 'alarm' }))
        )
      )

      expect(error).to.be.instanceOf(AlertLimitReachedError)
      expect(manager.list()).to.have.lengthOf(2)
    })

    it('reports the cap again after a later episode', async () => {
      const one = await raisePath('one')
      await raisePath('two')
      await captureConsole(() => rejectionOf(raisePath('three')))
      await manager.clearCondition(one.id, sourceActor())
      await manager.acknowledge(one.id, {}, operator())
      await raisePath('four')

      const { errors } = await captureConsole(() =>
        rejectionOf(raisePath('five'))
      )

      expect(errors).to.have.lengthOf(1)
    })

    it('restores every persisted alert even past the cap', async () => {
      const store = new MockAlertStore()
      store.prePopulate([
        storedAlert({ id: 'a', path: 'one' }),
        storedAlert({ id: 'b', path: 'two' }),
        storedAlert({ id: 'c', path: 'three' })
      ])
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, maxActiveAlerts: 2 },
        ignorePublish,
        fakeTimers,
        store
      )

      await manager.loadFromStore()

      expect(manager.list()).to.have.lengthOf(3)
    })

    it('brings a set restored past the cap back within it for a more urgent alert', async () => {
      const store = new MockAlertStore()
      store.prePopulate([
        storedAlert({ id: 'a', path: 'one', priority: 'caution' }),
        storedAlert({ id: 'b', path: 'two', priority: 'warning' }),
        storedAlert({ id: 'c', path: 'three', priority: 'emergency' })
      ])
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, maxActiveAlerts: 2 },
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.loadFromStore()

      await captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'flooding', priority: 'alarm' }))
      )

      expect(manager.list().map((alert) => alert.path)).to.have.members([
        'three',
        'flooding'
      ])
    })

    it('displaces nothing when it cannot make room for all of an incoming alert', async () => {
      const store = new MockAlertStore()
      store.prePopulate([
        storedAlert({ id: 'a', path: 'one', priority: 'caution' }),
        storedAlert({ id: 'b', path: 'two', priority: 'alarm' }),
        storedAlert({ id: 'c', path: 'three', priority: 'alarm' })
      ])
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, maxActiveAlerts: 2 },
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.loadFromStore()

      const { result: error } = await captureConsole(() =>
        rejectionOf(
          manager.raise(...raiseArgs({ path: 'flooding', priority: 'alarm' }))
        )
      )

      expect(error).to.be.instanceOf(AlertLimitReachedError)
      expect(manager.list()).to.have.lengthOf(3)
    })

    it('keeps one alert per path when two raises race at the cap', async () => {
      const { errors } = await captureConsole(async () => {
        await raisePath('one')
        await raisePath('two')

        // The second raise must join the alert the first one created rather
        // than mint a second one nothing can reach.
        await Promise.all([
          manager.raise(...raiseArgs({ path: 'three', priority: 'emergency' })),
          manager.raise(...raiseArgs({ path: 'three', priority: 'emergency' }))
        ])
      })

      const onThree = manager
        .list()
        .filter((alert) => alert.path === asPath('three'))
      expect(onThree).to.have.lengthOf(1)
      expect(manager.list()).to.have.lengthOf(2)
      expect(manager.getByPath(asPath('three'))?.id).to.equal(onThree[0].id)
      expect(errors).to.have.lengthOf(1)
    })

    it('stays within the cap when raises on two paths race', async () => {
      await captureConsole(async () => {
        await raisePath('one')
        await raisePath('two')

        // Each displaces an alert of its own; neither can take the other's.
        await Promise.all([
          manager.raise(...raiseArgs({ path: 'three', priority: 'emergency' })),
          manager.raise(...raiseArgs({ path: 'four', priority: 'emergency' }))
        ])
      })

      expect(manager.list()).to.have.lengthOf(2)
      expect(manager.getByPath(asPath('three'))).to.not.be.null
      expect(manager.getByPath(asPath('four'))).to.not.be.null
    })

    it('does not let a newcomer take a slot freed for a more urgent one', async () => {
      await manager.raise(...raiseArgs({ path: 'one', priority: 'caution' }))
      await manager.raise(...raiseArgs({ path: 'two', priority: 'caution' }))
      events = []
      manager.on('alert', (event: AlertEvent) => events.push(event))

      // Both arrive in the same tick. The caution must meet a full set of
      // alerts at least as urgent as itself, never the slot the emergency
      // freed, or the emergency goes on to displace an older equal of it.
      const { result } = await captureConsole(() =>
        Promise.allSettled([
          manager.raise(
            ...raiseArgs({ path: 'flooding', priority: 'emergency' })
          ),
          manager.raise(...raiseArgs({ path: 'three', priority: 'caution' }))
        ])
      )

      expect(result[0].status).to.equal('fulfilled')
      expect(result[1].status).to.equal('rejected')
      const reason: unknown =
        result[1].status === 'rejected' ? result[1].reason : undefined
      expect(reason).to.be.instanceOf(AlertLimitReachedError)
      expect(manager.list().map((alert) => alert.path)).to.have.members([
        'two',
        'flooding'
      ])
      expect(
        events
          .filter((event) => event.type === 'cleared')
          .map((event) => event.alert.path)
      ).to.deep.equal(['one'])
    })
  })

  describe('raiseAlert', () => {
    it('should create a new alert with correct initial state', async () => {
      const alert = await manager.raise(...raiseArgs())

      expect(alert.id).to.not.be.undefined
      expect(alert.$source).to.equal('test-source')
      expect(alert.priority).to.equal('alarm')
      expect(alert.state).to.equal('unacknowledged')
      expect(alert.condition).to.equal(true)
      expect(alert.message).to.equal('Test alert')
      expect(alert.sourceOnline).to.equal(true)
      expect(alert.stale).to.equal(false)
    })

    it('should emit alert-raised event', async () => {
      await manager.raise(...raiseArgs())

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('raised')
      expect(events[0].alert.message).to.equal('Test alert')
    })

    it('should store alert in internal collection', async () => {
      const alert = await manager.raise(...raiseArgs())

      const retrieved = manager.get(alert.id)
      expect(retrieved).to.deep.equal(alert)
    })

    it('should start escalation timer for warning priority', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      // Advance time to trigger escalation
      fakeTimers.advanceTime(300 * 1000)

      const updated = manager.get(alert.id)
      expect(updated?.priority).to.equal('alarm')
    })

    it('should not start escalation timer for alarm priority', async () => {
      await manager.raise(...raiseArgs({ message: 'Test alarm' }))

      expect(fakeTimers.getPendingCount()).to.equal(LIVENESS_TIMER)
    })

    it('should support optional group and data', async () => {
      const alert = await manager.raise(
        ...raiseArgs({
          message: 'Engine alert',
          group: 'engine',
          data: { temperature: 95, threshold: 90 }
        })
      )

      expect(alert.group).to.equal('engine')
      expect(alert.data).to.deep.equal({ temperature: 95, threshold: 90 })
    })

    it('should support latching alerts', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ message: 'Latching alert', latching: true })
      )

      expect(alert.latching).to.equal(true)
    })
  })

  describe('acknowledgeAlert', () => {
    it('should transition unacknowledged to acknowledged', async () => {
      const alert = await manager.raise(...raiseArgs())

      const result = await manager.acknowledge(alert.id, {}, operator('user-1'))

      expect(result.alert?.state).to.equal('acknowledged')
      expect(result.alert?.acknowledgedBy).to.equal('user-1')
      expect(result.alert?.acknowledgedAt).to.not.be.undefined
    })

    it('should emit alert-acknowledged event', async () => {
      const alert = await manager.raise(...raiseArgs())
      events = [] // Clear raise event

      await manager.acknowledge(alert.id, {}, operator())

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('acknowledged')
    })

    it('should cancel escalation timer on acknowledge', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      await manager.acknowledge(alert.id, {}, operator())

      expect(fakeTimers.getPendingCount()).to.equal(LIVENESS_TIMER)
    })

    it('should clear RTN-unacknowledged alert on acknowledge', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.clearCondition(alert.id, sourceActor())
      const clearedAt = manager.get(alert.id)?.clearedAt
      events = []

      const result = await manager.acknowledge(alert.id, {}, operator())

      expect(result.cleared).to.equal(true)
      expect(manager.get(alert.id)).to.be.null

      // The alert is announced with its terminal value, not the state it held
      // before resolution.
      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('cleared')
      expect(events[0].alert.state).to.equal('normal')
      expect(events[0].alert.condition).to.equal(false)
      expect(events[0].alert.clearedAt).to.equal(clearedAt)
      expect(events[0].alert.clearReason).to.equal('acknowledged')
      expect(Date.parse(events[0].alert.stateChangedAt)).to.be.at.least(
        Date.parse(alert.stateChangedAt)
      )
    })

    it('leaves an acknowledged alert untouched when acknowledged again', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      const alert = await manager.raise(...raiseArgs())
      await manager.acknowledge(alert.id, {}, operator('user-1'))
      await manager.silence(alert.id, 30, operator())
      const before = manager.get(alert.id)
      const historyLength = store.history.length
      const commitCount = store.commitCount
      events = []

      const result = await manager.acknowledge(alert.id, {}, operator('user-2'))

      expect(result.alert).to.deep.equal(before)
      expect(manager.get(alert.id)).to.deep.equal(before)
      expect(store.history).to.have.lengthOf(historyLength)
      expect(store.commitCount).to.equal(commitCount)
      expect(events).to.have.lengthOf(0)
    })

    it('should throw for non-existent alert', async () => {
      await expectRejection(
        manager.acknowledge('non-existent', {}, operator()),
        'Alert not found'
      )
    })
  })

  describe('silenceAlert', () => {
    it('should set silenced flag and silencedUntil', async () => {
      const alert = await manager.raise(...raiseArgs())

      const silenced = await manager.silence(alert.id, 30, operator())

      expect(silenced.silenced).to.equal(true)
      expect(silenced.silencedUntil).to.not.be.undefined
    })

    it('should emit alert-silenced event', async () => {
      const alert = await manager.raise(...raiseArgs())
      events = []

      await manager.silence(alert.id, undefined, operator())

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('silenced')
    })

    it('should use default duration from config for alarm', async () => {
      const alert = await manager.raise(...raiseArgs())

      const silenced = await manager.silence(alert.id, undefined, operator())

      // Default is 120 seconds for alarm
      if (silenced.silencedUntil === undefined) {
        throw new Error('Expected silencedUntil to be defined')
      }
      const silencedUntil = new Date(silenced.silencedUntil).getTime()
      const now = Date.now()
      expect(silencedUntil - now).to.be.at.most(120000)
      expect(silencedUntil - now).to.be.greaterThan(119000)
    })

    it('should use shorter duration for emergency', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'emergency', message: 'Test emergency' })
      )

      const silenced = await manager.silence(alert.id, undefined, operator())

      // Default is 30 seconds for emergency
      if (silenced.silencedUntil === undefined) {
        throw new Error('Expected silencedUntil to be defined')
      }
      const silencedUntil = new Date(silenced.silencedUntil).getTime()
      const now = Date.now()
      expect(silencedUntil - now).to.be.at.most(30000)
      expect(silencedUntil - now).to.be.greaterThan(29000)
    })

    it('should clamp a duration longer than the configured maximum', async () => {
      const alert = await manager.raise(...raiseArgs())

      const silenced = await manager.silence(alert.id, 10 * 60, operator())

      if (silenced.silencedUntil === undefined) {
        throw new Error('Expected silencedUntil to be defined')
      }
      const silencedUntil = new Date(silenced.silencedUntil).getTime()
      const now = Date.now()
      expect(silencedUntil - now).to.be.at.most(120000)
      expect(silencedUntil - now).to.be.greaterThan(119000)

      // The expiration timer obeys the same cap.
      fakeTimers.advanceTime(119000)
      expect(manager.get(alert.id)?.silenced).to.equal(true)
      fakeTimers.advanceTime(2000)
      expect(manager.get(alert.id)?.silenced).to.equal(false)
    })

    it('should reject a zero, negative or NaN duration', async () => {
      const alert = await manager.raise(...raiseArgs())

      await expectRejection(
        manager.silence(alert.id, 0, operator()),
        SILENCE_DURATION_ERROR
      )
      await expectRejection(
        manager.silence(alert.id, -1, operator()),
        SILENCE_DURATION_ERROR
      )
      await expectRejection(
        manager.silence(alert.id, Number.NaN, operator()),
        SILENCE_DURATION_ERROR
      )

      expect(manager.get(alert.id)?.silenced).to.equal(false)
    })

    it('should throw for non-existent alert', async () => {
      await expectRejection(
        manager.silence('non-existent', undefined, operator()),
        'Alert not found'
      )
    })
  })

  describe('clearCondition', () => {
    it('should transition acknowledged alert to cleared', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.acknowledge(alert.id, {}, operator())
      const result = await manager.clearCondition(alert.id, sourceActor())

      expect(result.cleared).to.equal(true)
      expect(manager.get(alert.id)).to.be.null
    })

    it('should transition unacknowledged to rtn-unacknowledged', async () => {
      const alert = await manager.raise(...raiseArgs())

      const result = await manager.clearCondition(alert.id, sourceActor())

      expect(result.cleared).to.equal(false)
      expect(result.alert?.state).to.equal('rtn-unacknowledged')
    })

    it('should auto-clear caution alerts', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'caution', message: 'Test caution' })
      )

      const result = await manager.clearCondition(alert.id, sourceActor())

      expect(result.cleared).to.equal(true)
      expect(manager.get(alert.id)).to.be.null
    })

    it('returns the live alert it stores when a stale alert is cleared', async () => {
      const alert = await manager.raise(...raiseArgs())
      fakeTimers.advanceTime(defaultConfig.sourceTimeoutSeconds * 1000)
      expect(manager.get(alert.id)?.stale).to.equal(true)

      const result = await manager.clearCondition(alert.id, sourceActor())

      expect(result.cleared).to.equal(false)
      expect(result.alert?.stale).to.equal(false)
      expect(result.alert).to.deep.equal(manager.get(alert.id))
    })

    it('should emit alert-cleared event when removed', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.acknowledge(alert.id, {}, operator())
      events = []

      await manager.clearCondition(alert.id, sourceActor())

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('cleared')

      // The event carries the terminal value of the resolved alert.
      const cleared = events[0].alert
      expect(cleared.id).to.equal(alert.id)
      expect(cleared.state).to.equal('normal')
      expect(cleared.condition).to.equal(false)
      expect(cleared.clearedAt).to.equal(cleared.stateChangedAt)
      expect(cleared.clearReason).to.equal('condition')
      expect(Date.parse(cleared.stateChangedAt)).to.be.at.least(
        Date.parse(alert.stateChangedAt)
      )
    })

    it('should not re-announce a repeat clear of an already-cleared condition', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))

      const alert = await manager.raise(...raiseArgs())
      await manager.clearCondition(alert.id, sourceActor())
      const commitsAfterFirstClear = store.commitCount
      store.resetHistory()
      events = []

      const result = await manager.clearCondition(alert.id, sourceActor())

      expect(result.cleared).to.equal(false)
      expect(result.alert?.state).to.equal('rtn-unacknowledged')
      expect(events).to.have.lengthOf(0)
      expect(store.history).to.have.lengthOf(0)
      expect(store.commitCount).to.equal(commitsAfterFirstClear)
    })

    it('should cancel escalation timer when clearing warning', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      await manager.clearCondition(alert.id, sourceActor())

      expect(fakeTimers.getPendingCount()).to.equal(0)
    })

    it('should throw for non-existent alert', async () => {
      await expectRejection(
        manager.clearCondition('non-existent', sourceActor()),
        'Alert not found'
      )
    })
  })

  describe('repeated raise', () => {
    it('refreshes the descriptive fields without re-alerting', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ group: 'engine', data: { rpm: 1000 } })
      )
      await manager.acknowledge(alert.id, {}, operator('operator'))
      events.length = 0

      const updated = await manager.raise(
        ...raiseArgs({
          data: { rpm: 1200 },
          references: ['propulsion.port.revolutions']
        })
      )

      expect(updated.data).to.deep.equal({ rpm: 1200 })
      expect(updated.references).to.deep.equal([
        asPath('propulsion.port.revolutions')
      ])
      expect(updated.state).to.equal('acknowledged')
      expect(updated.group).to.equal('engine')
      expect(events.map((event) => event.type)).to.deep.equal(['updated'])
    })

    it('leaves a silenced alert silenced', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.silence(alert.id, 60, operator())

      const repeated = await manager.raise(...raiseArgs())

      expect(repeated.silenced).to.equal(true)
    })

    it('keeps an escalated priority when the source repeats a lower one', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))
      await manager.escalate(alert.id, 'alarm', operator())
      await manager.acknowledge(alert.id, {}, operator('operator'))

      const repeated = await manager.raise(
        ...raiseArgs({ priority: 'warning' })
      )

      expect(repeated.priority).to.equal('alarm')
      expect(repeated.state).to.equal('acknowledged')
    })

    it('updates a changed message without re-alerting', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.acknowledge(alert.id, {}, operator('operator'))
      await manager.silence(alert.id, 60, operator())
      events.length = 0

      const changed = await manager.raise(
        ...raiseArgs({ message: 'Something else' })
      )

      expect(changed.state).to.equal('acknowledged')
      expect(changed.silenced).to.equal(true)
      expect(changed.message).to.equal('Something else')
      expect(manager.get(alert.id)?.message).to.equal('Something else')
      expect(events.map((event) => event.type)).to.deep.equal(['updated'])
    })

    it('reports a returning condition when the condition had ended', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.clearCondition(alert.id, sourceActor())
      expect(manager.get(alert.id)?.state).to.equal('rtn-unacknowledged')

      const back = await manager.raise(...raiseArgs())

      expect(back.state).to.equal('unacknowledged')
      expect(back.condition).to.equal(true)
    })

    it('does nothing at all when the description is unchanged', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      const alert = await manager.raise(
        ...raiseArgs({ group: 'engine', data: { rpm: 1000 } })
      )
      const commitsAfterRaise = store.commitCount
      events.length = 0

      const same = await manager.raise(
        ...raiseArgs({ group: 'engine', data: { rpm: 1000 } })
      )

      // A source repeating an identical alert is the common case. It must
      // cost neither a delta to every subscriber nor a durable write.
      expect(same).to.deep.equal({
        ...alert,
        lastSourceUpdate: same.lastSourceUpdate
      })
      expect(events).to.have.lengthOf(0)
      expect(store.commitCount).to.equal(commitsAfterRaise)
    })

    it('stores a changed message without a history entry', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      const alert = await manager.raise(...raiseArgs())
      const commitsAfterRaise = store.commitCount
      store.resetHistory()

      await manager.raise(...raiseArgs({ message: 'Reading now 11.2 V' }))

      expect(store.commitCount).to.equal(commitsAfterRaise + 1)
      expect(store.history).to.have.lengthOf(0)
      expect(manager.get(alert.id)?.message).to.equal('Reading now 11.2 V')
    })

    it('records nothing in the audit trail', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      const alert = await manager.raise(...raiseArgs())
      store.resetHistory()

      await manager.raise(...raiseArgs({ data: { rpm: 1200 } }))

      expect(store.eventTypes()).to.deep.equal([])
      expect(store.getStoredAlert(alert.id)?.data).to.deep.equal({ rpm: 1200 })
    })

    // A repeat changes nothing in the alert's lifecycle, whichever source
    // sends it; the stored alert names the source heard last.
    it('stores a new report from another source without an audit entry', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      const alert = await manager.raise(...raiseArgs({ $source: 'source-a' }))
      store.resetHistory()

      await manager.raise(
        ...raiseArgs({ $source: 'source-b', message: 'Reported by B' })
      )

      expect(store.eventTypes()).to.deep.equal([])
      expect(store.getStoredAlert(alert.id)?.$source).to.equal('source-b')
      expect(store.getStoredAlert(alert.id)?.message).to.equal('Reported by B')
    })

    it('audits nothing for a reading heard through two gateways', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.raise(
        ...raiseArgs({ $source: 'gateway-A', message: 'Oil 0 bar' })
      )
      store.resetHistory()

      for (let reading = 1; reading <= 5; reading++) {
        const first = reading % 2 === 0 ? 'gateway-A' : 'gateway-B'
        const second = first === 'gateway-A' ? 'gateway-B' : 'gateway-A'
        for (const $source of [first, second]) {
          await manager.raise(
            ...raiseArgs({ $source, message: `Oil ${reading} bar` })
          )
        }
      }

      expect(store.eventTypes()).to.deep.equal([])
    })

    it('follows a source repeating the same report without recording it', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      const alert = await manager.raise(...raiseArgs({ $source: 'source-a' }))
      store.resetHistory()

      await manager.raise(...raiseArgs({ $source: 'source-b' }))

      expect(store.eventTypes()).to.deep.equal([])
      expect(manager.get(alert.id)?.$source).to.equal('source-b')
    })
  })

  describe('escalation', () => {
    it('does not report a silent source as live when an operator escalates', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      const reportedAt = alert.lastSourceUpdate

      await new Promise((resolve) => setTimeout(resolve, 2))
      const escalated = await manager.escalate(alert.id, 'alarm', operator())

      // lastSourceUpdate answers "when did the source last speak". The
      // operator escalating is not the source speaking.
      expect(escalated.lastSourceUpdate).to.equal(reportedAt)
      expect(escalated.stateChangedAt).to.not.equal(alert.stateChangedAt)
    })

    it('announces a source re-raise at a higher priority as escalated', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      events.length = 0

      const raised = await manager.raise(
        ...raiseArgs({ priority: 'emergency', message: 'Test warning' })
      )

      // The audit trail records this as an escalation, and a listener driving
      // renewed annunciation reads the event stream, so the two must agree.
      expect(raised.id).to.equal(alert.id)
      expect(raised.priority).to.equal('emergency')
      expect(events.map((event) => event.type)).to.deep.equal(['escalated'])
      expect(events[0].previousState).to.equal('unacknowledged')
    })

    it('moves an escalated alert to the front of its new priority group', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      await new Promise((resolve) => setTimeout(resolve, 2))
      const escalated = await manager.raise(
        ...raiseArgs({ priority: 'alarm', message: 'Test warning' })
      )

      // Escalation is a state change, and display order reads stateChangedAt
      // within a priority group. The timer and operator routes both bump it,
      // so a source-driven escalation has to as well.
      expect(escalated.priority).to.equal('alarm')
      expect(escalated.stateChangedAt).to.not.equal(alert.stateChangedAt)
    })

    it('announces nothing for an unchanged repeat', async () => {
      await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      events.length = 0

      await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      expect(events).to.deep.equal([])
    })

    it('should escalate warning to alarm after timeout', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      events = []

      fakeTimers.advanceTime(300 * 1000)

      const updated = manager.get(alert.id)
      expect(updated?.priority).to.equal('alarm')
      // The source never repeated the alert, so it also went stale.
      expect(events.map((event) => event.type)).to.deep.equal([
        'updated',
        'escalated'
      ])
    })

    it('advances stateChangedAt when the escalation timer fires', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      const before = alert.stateChangedAt
      // Guarantee the wall clock advances past the raise timestamp.
      await new Promise<void>((resolve) => setTimeout(resolve, 5))

      fakeTimers.advanceTime(300 * 1000)

      const updated = manager.get(alert.id)
      expect(updated?.priority).to.equal('alarm')
      expect((updated?.stateChangedAt ?? '') > before).to.equal(true)
    })

    it('should unsilence a warning the timer escalates', async () => {
      // A silence that outlasts the escalation window is the only way to reach
      // this: the timer fires precisely because nobody attended to the warning,
      // so the alarm it produces must be audible.
      manager.stop()
      manager = new AlertManager(
        {
          ...defaultConfig,
          silencing: {
            defaultMaxSilenceSeconds: 600,
            emergencyMaxSilenceSeconds: 30
          }
        },
        ignorePublish,
        fakeTimers
      )
      events = []
      manager.on('alert', (event: AlertEvent) => events.push(event))

      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      await manager.silence(alert.id, undefined, operator())
      expect(manager.get(alert.id)?.silenced).to.equal(true)
      events = []

      fakeTimers.advanceTime(300 * 1000)

      const escalated = manager.get(alert.id)
      expect(escalated?.priority).to.equal('alarm')
      expect(escalated?.silenced).to.equal(false)
      expect(escalated?.silencedUntil).to.be.undefined
      const escalations = () => events.filter((e) => e.type === 'escalated')
      expect(escalations()).to.have.lengthOf(1)
      expect(escalations()[0].alert.silenced).to.equal(false)
      const eventsAtEscalation = events.length

      // The pending unsilence timer went with it, so nothing fires later.
      fakeTimers.advanceTime(600 * 1000)
      expect(events).to.have.lengthOf(eventsAtEscalation)
    })

    it('should not escalate if acknowledged before timeout', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      await manager.acknowledge(alert.id, {}, operator())
      fakeTimers.advanceTime(300 * 1000)

      const updated = manager.get(alert.id)
      expect(updated?.priority).to.equal('warning')
    })

    it('should not escalate a latching warning', async () => {
      const alert = await manager.raise(
        ...raiseArgs({
          priority: 'warning',
          message: 'Test warning',
          latching: true
        })
      )

      // A momentary event has no condition left: the alert waits for
      // acknowledgment, not for urgency.
      expect(fakeTimers.getPendingCount()).to.equal(0)
      fakeTimers.advanceTime(600 * 1000)
      expect(manager.get(alert.id)?.priority).to.equal('warning')
    })

    it('should not escalate if disabled in config', async () => {
      manager.stop()
      manager = new AlertManager(
        {
          ...defaultConfig,
          escalation: { enabled: false, timeoutSeconds: 300 }
        },
        ignorePublish,
        fakeTimers
      )

      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      fakeTimers.advanceTime(300 * 1000)

      const updated = manager.get(alert.id)
      expect(updated?.priority).to.equal('warning')
    })
  })

  describe('source liveness', () => {
    it('keeps an alert fresh while its source keeps repeating it', async () => {
      const alert = await manager.raise(...raiseArgs())

      for (let i = 0; i < 4; i++) {
        fakeTimers.advanceTime(30 * 1000)
        await manager.raise(...raiseArgs())
      }
      fakeTimers.advanceTime(30 * 1000)

      expect(manager.get(alert.id)?.stale).to.equal(false)
    })

    it('marks an alert stale when its source stops repeating it', async () => {
      const alert = await manager.raise(...raiseArgs())
      events = []

      fakeTimers.advanceTime(61 * 1000)
      await Promise.resolve()

      const stale = manager.get(alert.id)
      expect(stale?.stale).to.equal(true)
      expect(stale?.sourceOnline).to.equal(false)
      // The mirror has to learn about it, so the transition is announced.
      expect(events.map((e) => e.type)).to.deep.equal(['updated'])
    })

    it('clears staleness when the source repeats again', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      const alert = await manager.raise(...raiseArgs())
      fakeTimers.advanceTime(61 * 1000)
      await Promise.resolve()
      expect(manager.get(alert.id)?.stale).to.equal(true)
      events.length = 0

      // The description has not moved, but the source coming back is the
      // whole point of the repeat: staying stale would misreport a live
      // source for as long as it keeps saying the same thing.
      const recovered = await manager.raise(...raiseArgs())

      expect(recovered.stale).to.equal(false)
      expect(recovered.sourceOnline).to.equal(true)
      expect(events.map((event) => event.type)).to.deep.equal(['updated'])
      expect(store.getStoredAlert(alert.id)?.stale).to.equal(false)
    })

    it('restarts the liveness window when a repeat is applied, not when its write lands', async () => {
      const store = new GatedAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      const timeoutMs = defaultConfig.sourceTimeoutSeconds * 1000
      const alert = await manager.raise(...raiseArgs())

      fakeTimers.advanceTime(timeoutMs - 1)
      const release = store.hold()
      const repeated = manager.raise(...raiseArgs({ message: 'Moved on' }))
      try {
        // The first window ends while the repeat's write is still in flight.
        fakeTimers.advanceTime(1)
        await Promise.resolve()
        expect(manager.get(alert.id)?.stale).to.equal(false)
      } finally {
        release()
      }
      await repeated

      expect(manager.get(alert.id)?.stale).to.equal(false)
    })

    it('reports the last heartbeat, not the last change, when it goes stale', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      const alert = await manager.raise(...raiseArgs())
      events.length = 0
      const commitsAtStart = store.commitCount

      // Identical repeats at 10 s and 50 s. The fake timers do not move the
      // clock the timestamps come from, so each repeat waits for it to tick.
      fakeTimers.advanceTime(10 * 1000)
      await new Promise((resolve) => setTimeout(resolve, 2))
      await manager.raise(...raiseArgs())
      fakeTimers.advanceTime(40 * 1000)
      await new Promise((resolve) => setTimeout(resolve, 2))
      const lastHeartbeat = new Date().toISOString()
      await manager.raise(...raiseArgs())
      const heartbeatCommits = store.commitCount - commitsAtStart
      // A heartbeat is not news: nothing is published or written for it.
      expect(events).to.deep.equal([])

      fakeTimers.advanceTime(defaultConfig.sourceTimeoutSeconds * 1000)
      await Promise.resolve()

      const stale = manager.get(alert.id)
      expect(stale?.stale).to.equal(true)
      expect((stale?.lastSourceUpdate ?? '') >= lastHeartbeat).to.equal(true)
      expect(heartbeatCommits).to.equal(0)
      expect(store.getStoredAlert(alert.id)?.lastSourceUpdate).to.equal(
        stale?.lastSourceUpdate
      )
    })

    it('follows the source that owns the alert now', async () => {
      const alert = await manager.raise(...raiseArgs({ $source: 'source-a' }))

      for (let i = 0; i < 3; i++) {
        fakeTimers.advanceTime(30 * 1000)
        await manager.raise(...raiseArgs({ $source: 'source-b' }))
      }
      await Promise.resolve()

      const current = manager.get(alert.id)
      expect(current?.$source).to.equal('source-b')
      expect(current?.stale).to.equal(false)
    })

    it('does not touch lifecycle state, silencing or the condition', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.silence(alert.id, 300, operator())
      const before = manager.get(alert.id)

      fakeTimers.advanceTime(61 * 1000)
      await Promise.resolve()

      const after = manager.get(alert.id)
      expect(after?.state).to.equal(before?.state)
      expect(after?.silenced).to.equal(true)
      expect(after?.condition).to.equal(true)
      expect(after?.stale).to.equal(true)
    })

    it('stops timing an alert once its condition has ended', async () => {
      // Held for acknowledgment, the alert has no condition left for its
      // source to vouch for, so the source stops repeating it.
      const alert = await manager.raise(...raiseArgs())
      await manager.clearCondition(alert.id, sourceActor())

      fakeTimers.advanceTime(600 * 1000)
      await Promise.resolve()

      expect(manager.get(alert.id)?.stale).to.equal(false)
    })

    it('is no longer stale once the source reports the condition ended', async () => {
      const alert = await manager.raise(...raiseArgs())
      fakeTimers.advanceTime(61 * 1000)
      await Promise.resolve()
      expect(manager.get(alert.id)?.stale).to.equal(true)

      await manager.clearCondition(alert.id, sourceActor())

      const held = manager.get(alert.id)
      expect(held?.stale).to.equal(false)
      expect(held?.sourceOnline).to.equal(true)
    })

    it('times a restored alert whose condition is active', async () => {
      const store = new MockAlertStore()
      store.prePopulate([storedAlert({ condition: true })])
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.loadFromStore()
      const [restored] = manager.list()

      fakeTimers.advanceTime(61 * 1000)
      await Promise.resolve()

      expect(manager.get(restored.id)?.stale).to.equal(true)
    })

    it('does not time a restored alert whose condition has ended', async () => {
      const store = new MockAlertStore()
      store.prePopulate([
        storedAlert({ condition: false, state: 'rtn-unacknowledged' })
      ])
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.loadFromStore()
      const [restored] = manager.list()

      fakeTimers.advanceTime(600 * 1000)
      await Promise.resolve()

      expect(manager.get(restored.id)?.stale).to.equal(false)
    })
  })

  describe('latching (momentary events)', () => {
    it('raises the alert with its condition already ended', async () => {
      const alert = await manager.raise(...raiseArgs({ latching: true }))

      expect(alert.state).to.equal('unacknowledged')
      expect(alert.condition).to.equal(false)
      expect(alert.clearedAt).to.be.a('string')
      expect(events.map((e) => e.type)).to.deep.equal(['raised'])
    })

    it('holds a latching caution until it is acknowledged', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'caution', latching: true })
      )
      await manager.clearCondition(alert.id, sourceActor())
      expect(manager.get(alert.id)?.state).to.equal('unacknowledged')

      await manager.acknowledge(alert.id, {}, operator('operator'))

      expect(manager.get(alert.id)).to.equal(null)
    })

    it('resolves when acknowledged', async () => {
      const alert = await manager.raise(...raiseArgs({ latching: true }))

      await manager.acknowledge(alert.id, {}, operator('operator'))

      expect(manager.get(alert.id)).to.equal(null)
    })

    it('is not timed, so it never goes stale', async () => {
      const alert = await manager.raise(...raiseArgs({ latching: true }))

      fakeTimers.advanceTime(600 * 1000)
      await Promise.resolve()

      expect(manager.get(alert.id)?.stale).to.equal(false)
    })

    it('ignores a report that the condition ended', async () => {
      const alert = await manager.raise(...raiseArgs({ latching: true }))
      events.length = 0

      await manager.clearCondition(alert.id, sourceActor())

      expect(manager.get(alert.id)?.state).to.equal('unacknowledged')
      expect(events).to.deep.equal([])
    })

    it('announces a resend while held as a new occurrence', async () => {
      const alert = await manager.raise(...raiseArgs({ latching: true }))
      await manager.silence(alert.id, 60, operator())
      await new Promise((resolve) => setTimeout(resolve, 2))
      events.length = 0

      const again = await manager.raise(...raiseArgs({ latching: true }))

      expect(again.id).to.equal(alert.id)
      expect(again.state).to.equal('unacknowledged')
      expect(again.condition).to.equal(false)
      expect(again.silenced).to.equal(false)
      expect(again.stateChangedAt > alert.stateChangedAt).to.equal(true)
      expect(events.map((e) => e.type)).to.deep.equal(['raised'])
    })

    it('records each occurrence in the audit trail', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.raise(...raiseArgs({ latching: true }))
      store.resetHistory()

      await manager.raise(...raiseArgs({ latching: true }))

      expect(store.eventTypes()).to.deep.equal(['raise'])
    })

    it('raises a new alert for a resend after acknowledgment', async () => {
      const alert = await manager.raise(...raiseArgs({ latching: true }))
      await manager.acknowledge(alert.id, {}, operator('operator'))

      const again = await manager.raise(...raiseArgs({ latching: true }))

      expect(again.id).to.not.equal(alert.id)
      expect(again.state).to.equal('unacknowledged')
    })

    it('treats a raise that omits latching as ongoing, whoever latched before', async () => {
      const heartbeatMs = (defaultConfig.sourceTimeoutSeconds * 1000) / 2
      const escalationMs = defaultConfig.escalation.timeoutSeconds * 1000
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', latching: true, $source: 'a' })
      )
      events.length = 0

      for (let elapsed = 0; elapsed < escalationMs; elapsed += heartbeatMs) {
        await manager.raise(...raiseArgs({ priority: 'warning', $source: 'b' }))
        fakeTimers.advanceTime(heartbeatMs)
      }
      await Promise.resolve()

      const current = manager.get(alert.id)
      expect(current?.condition).to.equal(true)
      expect(current?.latching).to.equal(false)
      expect(current?.stale).to.equal(false)
      // Only the condition arriving and the timer escalating it are news; the
      // repeats in between are heartbeats.
      expect(events.map((e) => e.type)).to.deep.equal(['raised', 'escalated'])
      expect(current?.priority).to.equal('alarm')
    })

    it('turns an ongoing alert into an occurrence rather than a repeat', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.acknowledge(alert.id, {}, operator('operator'))

      const occurrence = await manager.raise(...raiseArgs({ latching: true }))

      expect(occurrence.state).to.equal('unacknowledged')
      expect(occurrence.condition).to.equal(false)
      expect(occurrence.latching).to.equal(true)
      fakeTimers.advanceTime(600 * 1000)
      await Promise.resolve()
      expect(manager.get(alert.id)?.stale).to.equal(false)
    })
  })

  describe('occurrences', () => {
    let store: MockAlertStore

    beforeEach(() => {
      manager.stop()
      store = new MockAlertStore()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
    })

    it('counts each latching occurrence on the alert it replaces', async () => {
      const first = await manager.raise(...raiseArgs({ latching: true }))
      const second = await manager.raise(...raiseArgs({ latching: true }))

      expect(first.occurrence).to.equal(1)
      expect(second.id).to.equal(first.id)
      expect(second.occurrence).to.equal(2)
      expect(store.getStoredAlert(first.id)?.occurrence).to.equal(2)
    })

    it('refuses an acknowledgment of an occurrence the alert has moved past', async () => {
      const first = await manager.raise(...raiseArgs({ latching: true }))
      await manager.raise(...raiseArgs({ latching: true }))
      const before = manager.get(first.id)
      events.length = 0
      store.resetHistory()

      const error = await rejectionOf(
        manager.acknowledge(first.id, { occurrence: 1 }, operator())
      )

      expect(error).to.be.instanceOf(AlertOccurrenceMismatchError)
      expect(manager.get(first.id)).to.deep.equal(before)
      expect(events).to.deep.equal([])
      expect(store.history).to.deep.equal([])
    })

    it('acknowledges the current occurrence when none is named', async () => {
      const first = await manager.raise(...raiseArgs({ latching: true }))
      await manager.raise(...raiseArgs({ latching: true }))

      await manager.acknowledge(first.id, {}, operator())

      expect(manager.get(first.id)).to.equal(null)
    })

    it('acknowledges an occurrence named as the current one', async () => {
      const first = await manager.raise(...raiseArgs({ latching: true }))
      await manager.raise(...raiseArgs({ latching: true }))

      await manager.acknowledge(first.id, { occurrence: 2 }, operator())

      expect(manager.get(first.id)).to.equal(null)
    })

    it('counts a condition that returns before the alert was acknowledged', async () => {
      // The operator who saw it end would otherwise acknowledge it as active.
      const alert = await manager.raise(...raiseArgs())
      await manager.clearCondition(alert.id, sourceActor())

      const returned = await manager.raise(...raiseArgs())

      expect(returned.id).to.equal(alert.id)
      expect(returned.condition).to.equal(true)
      expect(returned.occurrence).to.equal(2)
      const error = await rejectionOf(
        manager.acknowledge(alert.id, { occurrence: 1 }, operator())
      )
      expect(error).to.be.instanceOf(AlertOccurrenceMismatchError)
    })

    it('does not count a repeat, an update or an escalation', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))
      await manager.raise(...raiseArgs({ priority: 'warning' }))
      await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'reading 12' })
      )
      await manager.raise(...raiseArgs({ priority: 'alarm' }))
      await manager.escalate(alert.id, 'emergency', operator())

      expect(manager.get(alert.id)?.occurrence).to.equal(1)
    })

    it('starts a new alert at the first occurrence after resolution', async () => {
      const first = await manager.raise(...raiseArgs({ latching: true }))
      await manager.raise(...raiseArgs({ latching: true }))
      await manager.acknowledge(first.id, {}, operator())

      const next = await manager.raise(...raiseArgs({ latching: true }))

      expect(next.id).to.not.equal(first.id)
      expect(next.occurrence).to.equal(1)
    })
  })

  describe('getAlerts', () => {
    it('should return all active alerts', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          priority: 'warning',
          message: 'Alert 2'
        })
      )

      const alerts = manager.list()

      expect(alerts).to.have.lengthOf(2)
    })

    it('should filter by state', async () => {
      const alert1 = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2'
        })
      )

      await manager.acknowledge(alert1.id, {}, operator())

      const unacked = manager.list({ state: 'unacknowledged' })
      const acked = manager.list({ state: 'acknowledged' })

      expect(unacked).to.have.lengthOf(1)
      expect(acked).to.have.lengthOf(1)
    })

    it('should filter by priority', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          priority: 'warning',
          message: 'Alert 2'
        })
      )

      const alarms = manager.list({ priority: 'alarm' })

      expect(alarms).to.have.lengthOf(1)
      expect(alarms[0].priority).to.equal('alarm')
    })

    it('should filter by group', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1',
          group: 'engine'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2',
          group: 'navigation'
        })
      )

      const engineAlerts = manager.list({ group: 'engine' })

      expect(engineAlerts).to.have.lengthOf(1)
      expect(engineAlerts[0].group).to.equal('engine')
    })

    it('should filter by stale', async () => {
      const alert1 = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )
      const alert2 = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2'
        })
      )

      // Only alert2's source keeps repeating, so only alert1 goes stale.
      fakeTimers.advanceTime(40 * 1000)
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2'
        })
      )
      fakeTimers.advanceTime(21 * 1000)
      await Promise.resolve()

      expect(manager.list({ stale: true }).map((a) => a.id)).to.deep.equal([
        alert1.id
      ])
      expect(manager.list({ stale: false }).map((a) => a.id)).to.deep.equal([
        alert2.id
      ])
    })
  })

  describe('getAlertByPath', () => {
    it('should resolve the active alert on a path', async () => {
      const alert = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          message: 'Oil pressure low'
        })
      )

      expect(
        manager.getByPath(asPath('propulsion.port.oilPressureLow'))?.id
      ).to.equal(alert.id)
    })

    it('should return null for a path with no active alert', () => {
      expect(manager.getByPath(asPath('propulsion.port.oilPressureLow'))).to.be
        .null
    })

    it('should scope the lookup by context', async () => {
      const context = 'vessels.urn:mrn:signalk:uuid:test'
      const alert = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          message: 'Oil pressure low',
          context
        })
      )

      expect(manager.getByPath(asPath('propulsion.port.oilPressureLow'))).to.be
        .null
      expect(
        manager.getByPath(
          asPath('propulsion.port.oilPressureLow'),
          asContext(context)
        )?.id
      ).to.equal(alert.id)
    })

    it('should not let a path containing a separator collide with a context-scoped key', async () => {
      const scoped = await manager.raise(
        ...raiseArgs({
          path: 'oilPressureLow',
          context: 'vessels.self',
          message: 'Scoped'
        })
      )
      const literal = await manager.raise(
        ...raiseArgs({
          path: 'vessels.self::oilPressureLow',
          message: 'Literal'
        })
      )

      expect(literal.id).to.not.equal(scoped.id)
      expect(manager.list()).to.have.lengthOf(2)
      expect(
        manager.getByPath(asPath('vessels.self::oilPressureLow'))?.id
      ).to.equal(literal.id)
      expect(
        manager.getByPath(asPath('oilPressureLow'), asContext('vessels.self'))
          ?.id
      ).to.equal(scoped.id)
    })

    it('should return null once the alert is cleared', async () => {
      const alert = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          priority: 'caution',
          message: 'Oil pressure low'
        })
      )

      await manager.clearCondition(alert.id, sourceActor())

      expect(manager.getByPath(asPath('propulsion.port.oilPressureLow'))).to.be
        .null
    })

    it('should resolve alerts restored from the store', async () => {
      const store = new MockAlertStore()
      store.prePopulate([
        storedAlert({
          id: 'restored-1',
          path: 'propulsion.port.oilPressureLow',
          message: 'Oil pressure low'
        })
      ])

      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      await manager.loadFromStore()

      expect(
        manager.getByPath(asPath('propulsion.port.oilPressureLow'))?.id
      ).to.equal('restored-1')
    })
  })

  describe('duplicate handling', () => {
    it('should update existing alert with same path', async () => {
      const alert1 = await manager.raise(
        ...raiseArgs({ priority: 'warning', data: { value: 1 } })
      )

      const alert2 = await manager.raise(
        ...raiseArgs({ priority: 'warning', data: { value: 2 } })
      )

      // Same alert ID - updated, not duplicated
      expect(alert2.id).to.equal(alert1.id)
      expect(alert2.data).to.deep.equal({ value: 2 })
      expect(manager.list()).to.have.lengthOf(1)
    })

    it('should create separate alerts for different paths', async () => {
      await manager.raise(
        ...raiseArgs({ path: 'test.alert.msg1', message: 'Alert 1' })
      )

      await manager.raise(
        ...raiseArgs({ path: 'test.alert.msg2', message: 'Alert 2' })
      )

      expect(manager.list()).to.have.lengthOf(2)
    })

    it('should emit nothing for an identical duplicate', async () => {
      await manager.raise(...raiseArgs({ priority: 'warning' }))
      events = []

      await manager.raise(...raiseArgs({ priority: 'warning' }))

      expect(events).to.have.lengthOf(0)
    })

    it('should dedup by path regardless of message', async () => {
      const alert1 = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.main.coolantTemperature',
          priority: 'warning',
          message: 'Coolant temp high'
        })
      )

      const alert2 = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.main.coolantTemperature',
          priority: 'warning',
          message: 'Coolant temp very high'
        })
      )

      expect(alert2.id).to.equal(alert1.id)
      expect(alert2.message).to.equal('Coolant temp very high')
      expect(manager.list()).to.have.lengthOf(1)
    })

    it('should dedup by path across different sources', async () => {
      const alert1 = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.main.coolantTemperature',
          $source: 'source-A',
          priority: 'warning',
          message: 'From source A'
        })
      )

      const alert2 = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.main.coolantTemperature',
          $source: 'source-B',
          message: 'From source B'
        })
      )

      expect(alert2.id).to.equal(alert1.id)
      expect(manager.list()).to.have.lengthOf(1)
    })

    it('should update message on re-raise', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'engine.overheating',
          priority: 'warning',
          message: 'Temperature 85°C'
        })
      )

      const updated = await manager.raise(
        ...raiseArgs({
          path: 'engine.overheating',
          priority: 'warning',
          message: 'Temperature 92°C'
        })
      )

      expect(updated.message).to.equal('Temperature 92°C')
      expect(manager.get(updated.id)?.message).to.equal('Temperature 92°C')
    })

    it('should update group on re-raise', async () => {
      const first = await manager.raise(...raiseArgs({ group: 'engine' }))

      const updated = await manager.raise(...raiseArgs({ group: 'navigation' }))

      expect(updated.id).to.equal(first.id)
      expect(updated.group).to.equal('navigation')
      expect(manager.get(first.id)?.group).to.equal('navigation')
    })

    it('should update latching on re-raise', async () => {
      const first = await manager.raise(...raiseArgs({ latching: false }))

      const updated = await manager.raise(...raiseArgs({ latching: true }))

      expect(updated.id).to.equal(first.id)
      expect(updated.latching).to.equal(true)
      expect(manager.get(first.id)?.latching).to.equal(true)
    })

    it('should keep data when a re-raise omits it', async () => {
      const first = await manager.raise(
        ...raiseArgs({ data: { temperature: 95 } })
      )

      const updated = await manager.raise(...raiseArgs())

      expect(updated.id).to.equal(first.id)
      expect(updated.data).to.deep.equal({ temperature: 95 })
    })
  })

  describe('references', () => {
    it('should store every reference given at raise', async () => {
      const alert = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          references: [
            'propulsion.port.oilPressure',
            'propulsion.port.revolutions'
          ],
          message: 'Oil pressure low'
        })
      )

      expect(alert.references).to.deep.equal([
        'propulsion.port.oilPressure',
        'propulsion.port.revolutions'
      ])
    })

    it('should leave references absent when none are given', async () => {
      const alert = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          message: 'Oil pressure low'
        })
      )

      expect(alert.references).to.be.undefined
    })

    it('should not use references for dedup', async () => {
      const first = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          references: ['propulsion.port.oilPressure'],
          message: 'Oil pressure low'
        })
      )

      const second = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          references: ['propulsion.port.oilPressure.secondary'],
          message: 'Oil pressure low'
        })
      )

      expect(second.id).to.equal(first.id)
      expect(manager.list()).to.have.lengthOf(1)
      expect(second.references).to.deep.equal([
        'propulsion.port.oilPressure.secondary'
      ])
    })

    it('should keep alerts on distinct paths that share a reference separate', async () => {
      const low = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          references: ['propulsion.port.oilPressure'],
          priority: 'warning',
          message: 'Oil pressure low'
        })
      )

      const critical = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureCritical',
          references: ['propulsion.port.oilPressure'],
          message: 'Oil pressure critical'
        })
      )

      expect(critical.id).to.not.equal(low.id)
      expect(manager.list()).to.have.lengthOf(2)
    })

    it('should keep references when a re-raise omits them', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          references: ['propulsion.port.oilPressure'],
          message: 'Oil pressure low'
        })
      )

      const reraised = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          message: 'Oil pressure low'
        })
      )

      expect(reraised.references).to.deep.equal(['propulsion.port.oilPressure'])
    })

    it('should clear references when a re-raise sends an empty list', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          references: ['propulsion.port.oilPressure'],
          message: 'Oil pressure low'
        })
      )

      const reraised = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          references: [],
          message: 'Oil pressure low'
        })
      )

      expect(reraised.references).to.deep.equal([])
    })
  })

  describe('multiple sources on one path', () => {
    it('should keep one alert and hand ownership to the later source', async () => {
      const first = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-A',
          message: 'From A'
        })
      )

      const second = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-B',
          message: 'From B'
        })
      )

      expect(second.id).to.equal(first.id)
      expect(manager.list()).to.have.lengthOf(1)
      expect(second.$source).to.equal('source-B')
    })

    it('should store the new owner of an active alert', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))

      const alert = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-A',
          message: 'From A'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-B',
          message: 'From B'
        })
      )

      expect(store.entriesOfType('raise')).to.have.lengthOf(1)
      expect(store.getStoredAlert(alert.id)?.$source).to.equal('source-B')
      expect(store.getStoredAlert(alert.id)?.message).to.equal('From B')
    })

    it('should not record history when the same source re-raises', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))

      await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-A',
          message: 'From A'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-A',
          message: 'From A again'
        })
      )

      expect(store.entriesOfType('raise')).to.have.lengthOf(1)
    })

    // One device seen through two gateways repeats one alert under two
    // $source values. Neither repeat says anything new.
    // Delta ingress hands a clear over without waiting for the raise before
    // it to be written, so the raise has to be in the registry by then.
    it('applies a clear that arrives while its raise is being written', async () => {
      const store = new GatedAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      // The worker store writes in the order transitions queue their writes.
      const releaseRaise = store.hold()
      const releaseClear = store.hold()

      const raised = manager.raise(...raiseArgs({ priority: 'alarm' }))
      const [existing] = manager.list()
      expect(existing, 'the raise is in the registry before its write').to.exist
      const cleared = manager.clearCondition(existing!.id, sourceActor())
      releaseRaise()
      releaseClear()
      await Promise.all([raised, cleared])

      expect(manager.get(existing!.id)?.condition).to.equal(false)
      expect(store.getStoredAlert(existing!.id)?.condition).to.equal(false)
    })

    it('treats an identical repeat from another source as a heartbeat', async () => {
      const store = new MockAlertStore()
      const published: Alert[] = []
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        (alert: Alert) => published.push(alert),
        fakeTimers,
        store
      )

      const first = await manager.raise(
        ...raiseArgs({ $source: 'gateway-A', message: 'Oil pressure low' })
      )
      const commits = store.commitCount
      for (let i = 0; i < 10; i++) {
        await manager.raise(
          ...raiseArgs({
            $source: i % 2 === 0 ? 'gateway-B' : 'gateway-A',
            message: 'Oil pressure low'
          })
        )
      }

      expect(store.commitCount).to.equal(commits)
      expect(store.entriesOfType('raise')).to.have.lengthOf(1)
      expect(published).to.have.lengthOf(1)
      expect(manager.get(first.id)?.$source).to.equal('gateway-A')
      expect(store.getStoredAlert(first.id)?.$source).to.equal('gateway-A')
    })
  })

  describe('persistence', () => {
    let store: MockAlertStore

    beforeEach(() => {
      store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
    })

    it('should save alert to store on raise', async () => {
      const alert = await manager.raise(...raiseArgs())

      expect(store.getStoredAlert(alert.id)).to.not.be.undefined
      expect(store.getStoredAlert(alert.id)?.message).to.equal('Test alert')
    })

    it('should update store on acknowledge', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.acknowledge(alert.id, {}, operator())

      expect(store.getStoredAlert(alert.id)?.state).to.equal('acknowledged')
    })

    it('should delete from store when alert is cleared', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.acknowledge(alert.id, {}, operator())
      await manager.clearCondition(alert.id, sourceActor())

      expect(store.getStoredAlert(alert.id)).to.be.undefined
    })

    it('should not report a degraded store before a write fails', async () => {
      await manager.raise(...raiseArgs())

      expect(manager.status().degraded).to.equal(false)
    })

    it('should raise, announce and escalate even when the store write fails', async () => {
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        new FailingAlertStore()
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      events = []

      const { result: alert, errors } = await captureConsole(() =>
        manager.raise(
          ...raiseArgs({ priority: 'warning', message: 'Test warning' })
        )
      )

      expect(alert.message).to.equal('Test warning')
      expect(manager.get(alert.id)?.message).to.equal('Test warning')
      expect(events.filter((e) => e.type === 'raised')).to.have.lengthOf(1)
      expect(fakeTimers.getPendingCount()).to.equal(
        1 + LIVENESS_TIMER + STORE_RETRY_TIMER
      )
      expect(manager.status().degraded).to.equal(true)
      expect(errors).to.have.lengthOf(1)

      events = []
      await captureConsole(async () => {
        fakeTimers.advanceTime(defaultConfig.escalation.timeoutSeconds * 1000)
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(manager.get(alert.id)?.priority).to.equal('alarm')
      expect(events.filter((e) => e.type === 'escalated')).to.have.lengthOf(1)
    })

    it('should emit storeError describing the failed write', async () => {
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        new FailingAlertStore()
      )
      const failures: StoreFailureEvent[] = []
      manager.on('storeError', (event: StoreFailureEvent) =>
        failures.push(event)
      )

      const { result: alert } = await captureConsole(() =>
        manager.raise(...raiseArgs())
      )

      expect(failures).to.have.lengthOf(1)
      expect(failures[0].operation).to.equal('commit')
      expect(failures[0].alertId).to.equal(alert.id)
      expect(failures[0].error.message).to.equal('SQLite disk I/O error')
    })

    it('should work without store (in-memory only)', async () => {
      manager.stop()
      manager = new AlertManager(defaultConfig, ignorePublish, fakeTimers) // No store
      manager.on('alert', (event: AlertEvent) => events.push(event))

      const alert = await manager.raise(...raiseArgs())

      const kept = manager.get(alert.id)
      expect(kept).to.not.be.null
      expect(kept?.message).to.equal('Test alert')
    })
  })

  describe('store recovery', () => {
    let store: ScriptedAlertStore
    let failures: StoreFailureEvent[]

    beforeEach(() => {
      store = new ScriptedAlertStore()
      failures = []
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      manager.on('storeError', (event: StoreFailureEvent) =>
        failures.push(event)
      )
    })

    it('should re-commit the active set once a write succeeds again', async () => {
      // The first write fails, so its alert lives only in memory. The next
      // write that lands has to carry it into the store with it.
      store.failAttempt = (attempt) => attempt === 1

      const { result: lost } = await captureConsole(() =>
        manager.raise(
          ...raiseArgs({ path: 'test.alert.1', message: 'Lost write' })
        )
      )

      expect(manager.status().degraded).to.equal(true)
      expect(store.getStoredAlert(lost.id)).to.be.undefined
      expect(failures.map((f) => f.operation)).to.deep.equal(['commit'])

      const written = await manager.raise(
        ...raiseArgs({ path: 'test.alert.2', message: 'Good write' })
      )

      expect(store.getStoredAlertCount()).to.equal(2)
      expect(store.getStoredAlert(lost.id)).to.deep.equal(manager.get(lost.id))
      expect(store.getStoredAlert(written.id)).to.deep.equal(
        manager.get(written.id)
      )
      expect(manager.status().degraded).to.equal(false)
    })

    it('should re-commit a removal the store rejected', async () => {
      const removed = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          priority: 'caution',
          message: 'Goes away'
        })
      )
      const kept = await manager.raise(
        ...raiseArgs({ path: 'test.alert.2', message: 'Stays' })
      )
      expect(store.getStoredAlertCount()).to.equal(2)

      // Only the removal fails. Its alert leaves the registry, so no later
      // transition names it again and the row outlives the alert unless the
      // resync repeats the removal.
      store.failAttempt = (attempt) => attempt === 3
      const { result } = await captureConsole(() =>
        manager.clearCondition(removed.id, sourceActor())
      )

      expect(result.cleared).to.equal(true)
      expect(manager.get(removed.id)).to.be.null
      expect(store.getStoredAlert(removed.id)?.message).to.equal('Goes away')
      expect(manager.status().degraded).to.equal(true)

      await manager.acknowledge(kept.id, {}, operator())

      expect(store.getStoredAlert(removed.id)).to.be.undefined
      expect(store.getStoredAlertCount()).to.equal(1)
      expect(store.getStoredAlert(kept.id)?.state).to.equal('acknowledged')
      expect(manager.status().degraded).to.equal(false)
    })

    it('stays degraded when a write fails while the resync sweep runs', async () => {
      const racing = new RacingAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        racing
      )

      // Only the raise's own write: the next write carries its held entry.
      racing.failWhen = (transition) =>
        transition.history.at(-1)?.message === 'Lost write'
      const lost = await captureConsole(() =>
        manager.raise(
          ...raiseArgs({ path: 'test.alert.1', message: 'Lost write' })
        )
      )
      expect(manager.status().degraded).to.equal(true)

      // The sweep is about to succeed. A lifecycle write fails while it is in
      // flight, so the sweep must not report the store healthy on the strength
      // of its own writes alone.
      racing.failWhen = (transition) =>
        transition.history.some((entry) => entry.eventType === 'acknowledge')
      racing.duringSweep = async () => {
        await captureConsole(() =>
          manager.acknowledge(lost.result.id, {}, operator('operator'))
        )
      }

      await manager.raise(
        ...raiseArgs({ path: 'test.alert.2', message: 'Good write' })
      )
      // The sweep is detached, so let it run to its end before asking.
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(manager.status().degraded).to.equal(true)
    })

    it('retries on its own after a sweep the retry timer fired into', async () => {
      const racing = new RacingAlertStore()
      manager.stop()
      // Long enough that no liveness write comes along to trigger a resync.
      manager = new AlertManager(
        { ...defaultConfig, sourceTimeoutSeconds: 3600 },
        ignorePublish,
        fakeTimers,
        racing
      )

      racing.failWhen = (transition) =>
        transition.history.at(-1)?.message === 'Lost write'
      const lost = await captureConsole(() =>
        manager.raise(
          ...raiseArgs({ path: 'test.alert.1', message: 'Lost write' })
        )
      )

      // A lifecycle write fails while the sweep is in flight, and the retry
      // the first failure armed fires before the sweep ends.
      racing.failWhen = (transition) =>
        transition.history.some((entry) => entry.eventType === 'acknowledge')
      racing.duringSweep = async () => {
        await captureConsole(() =>
          manager.acknowledge(lost.result.id, {}, operator('operator'))
        )
        fakeTimers.advanceTime(STORE_RETRY_INTERVAL_MS)
      }
      await manager.raise(
        ...raiseArgs({ path: 'test.alert.2', message: 'Good write' })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(manager.status().degraded).to.equal(true)

      // The store recovers and nothing else is written.
      racing.failWhen = () => false
      fakeTimers.advanceTime(STORE_RETRY_INTERVAL_MS)
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(manager.status().degraded).to.equal(false)
      expect(racing.getStoredAlert(lost.result.id)?.state).to.equal(
        'acknowledged'
      )
    })

    it('abandons the resync sweep when the manager stops under it', async () => {
      const racing = new RacingAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        racing
      )
      const stopped: StoreFailureEvent[] = []
      manager.on('storeError', (event: StoreFailureEvent) =>
        stopped.push(event)
      )

      // Only the raise's own write: the next write carries its held entry.
      racing.failWhen = (transition) =>
        transition.history.at(-1)?.message === 'Lost write'
      await captureConsole(() =>
        manager.raise(
          ...raiseArgs({ path: 'test.alert.1', message: 'Lost write' })
        )
      )
      expect(manager.status().degraded).to.equal(true)

      // A stop closes the store under the detached sweep, so every write it
      // makes afterwards fails. Standing in for that: the store rejects
      // everything from the moment the manager stops.
      racing.duringSweep = () => {
        manager.stop()
        racing.failWhen = () => true
        return Promise.resolve()
      }
      stopped.length = 0

      await manager.raise(
        ...raiseArgs({ path: 'test.alert.2', message: 'Good write' })
      )
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(stopped.map((f) => f.operation)).to.deep.equal([])
      expect(manager.status().degraded).to.equal(true)
    })

    it('should report a failed resync and stay degraded', async () => {
      // The write that triggers the resync lands; the resync's own re-commit
      // does not.
      store.failAttempt = (attempt) => attempt === 1 || attempt >= 3

      const { result: lost } = await captureConsole(() =>
        manager.raise(
          ...raiseArgs({ path: 'test.alert.1', message: 'Lost write' })
        )
      )
      const { result: written } = await captureConsole(() =>
        manager.raise(
          ...raiseArgs({ path: 'test.alert.2', message: 'Good write' })
        )
      )

      expect(store.getStoredAlert(written.id)?.message).to.equal('Good write')
      expect(store.getStoredAlert(lost.id)).to.be.undefined
      expect(manager.status().degraded).to.equal(true)

      expect(failures.map((f) => f.operation)).to.deep.equal([
        'commit',
        'resync'
      ])
      expect(failures[1].alertId).to.be.null
      expect(failures[1].error.message).to.equal('SQLite disk I/O error')
    })

    it('writes the audit entries of a failed write with the next write that lands', async () => {
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, maxActiveAlerts: 2 },
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.raise(...raiseArgs({ path: 'one', priority: 'caution' }))
      await manager.raise(...raiseArgs({ path: 'two', priority: 'caution' }))

      // The displacement's removal fails. The raise it made room for was
      // queued alongside it, before the failure was known, so the entry waits
      // for the write after that.
      store.failAttempt = (attempt) => attempt === 3
      const { result: flooding } = await captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'flooding', priority: 'alarm' }))
      )
      await new Promise((resolve) => setTimeout(resolve, 0))
      await manager.silence(flooding.id, undefined, operator())
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(manager.status().degraded).to.equal(false)
      expect(
        store.history.map((entry) => `${entry.eventType} ${entry.path}`)
      ).to.deep.equal([
        'raise one',
        'raise two',
        'raise flooding',
        'clear one',
        'silence flooding'
      ])
      expect(store.history[3].details).to.deep.equal({
        reason: 'displaced',
        by: 'alarm'
      })
    })

    it('stays degraded while held audit entries fail to write', async () => {
      store.failAttempt = (attempt) => attempt <= 2

      await captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'test.alert.1' }))
      )
      await captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'test.alert.2' }))
      )

      expect(manager.status().degraded).to.equal(true)
      expect(store.history).to.deep.equal([])

      await manager.raise(...raiseArgs({ path: 'test.alert.3' }))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(store.history.map((entry) => entry.path)).to.deep.equal([
        'test.alert.1',
        'test.alert.2',
        'test.alert.3'
      ])
      expect(manager.status().degraded).to.equal(false)
    })

    it('writes the held entries in the resync when the write carrying them fails', async () => {
      const gated = new GatedAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        gated
      )

      const releaseFirst = gated.hold()
      const first = captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'test.alert.1' }))
      )
      releaseFirst(new Error('SQLite disk I/O error'))
      await first

      // The second raise carries the held entry and fails; the third was
      // already in flight and lands after it, so its resync starts with no
      // failure of its own to see.
      const releaseCarrier = gated.hold()
      const releaseLater = gated.hold()
      const carrying = captureConsole(() =>
        manager.raise(...raiseArgs({ path: 'test.alert.2' }))
      )
      const later = manager.raise(...raiseArgs({ path: 'test.alert.3' }))
      releaseCarrier(new Error('SQLite disk I/O error'))
      await carrying
      releaseLater()
      await later
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(manager.status().degraded).to.equal(false)
      expect(
        gated.history.map((entry) => `${entry.eventType} ${entry.path}`),
        'the resync writes the held entries after the write that landed'
      ).to.deep.equal([
        'raise test.alert.3',
        'raise test.alert.1',
        'raise test.alert.2'
      ])
    })

    it('keeps the order of entries from writes that failed while both were in flight', async () => {
      const gated = new GatedAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        gated
      )

      // Both raises are queued before either fails, so neither carries the
      // other's entry, and the store reports the failures in queue order.
      const releaseFirst = gated.hold()
      const releaseSecond = gated.hold()
      const raised = captureConsole(() =>
        Promise.all([
          manager.raise(...raiseArgs({ path: 'test.alert.1' })),
          manager.raise(...raiseArgs({ path: 'test.alert.2' }))
        ])
      )
      releaseFirst(new Error('SQLite disk I/O error'))
      await Promise.resolve()
      releaseSecond(new Error('SQLite disk I/O error'))
      await raised

      await manager.raise(...raiseArgs({ path: 'test.alert.3' }))

      expect(gated.history.map((entry) => entry.path)).to.deep.equal([
        'test.alert.1',
        'test.alert.2',
        'test.alert.3'
      ])
    })

    it('counts the audit entries it cannot hold and records them as a gap', async () => {
      const overflow = 3
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, maxActiveAlerts: MAX_HELD_HISTORY + overflow + 1 },
        ignorePublish,
        fakeTimers,
        store
      )
      store.failAttempt = () => true
      await captureConsole(async () => {
        for (let i = 0; i < MAX_HELD_HISTORY + overflow; i++) {
          await manager.raise(...raiseArgs({ path: `test.alert.${i}` }))
        }
      })
      store.failAttempt = () => false

      await manager.raise(...raiseArgs({ path: 'test.alert.last' }))
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(store.history).to.have.lengthOf(MAX_HELD_HISTORY + 2)
      expect(store.history[MAX_HELD_HISTORY - 1].path).to.equal(
        `test.alert.${MAX_HELD_HISTORY - 1}`
      )
      const gap = store.history[MAX_HELD_HISTORY]
      expect(gap.eventType).to.equal('gap')
      expect(gap.path).to.equal(`test.alert.${MAX_HELD_HISTORY}`)
      expect(gap.details).to.deep.equal({ lost: overflow })
      expect(store.history[MAX_HELD_HISTORY + 1].path).to.equal(
        'test.alert.last'
      )
      expect(manager.status().degraded).to.equal(false)
    })
  })

  describe('transition commits', () => {
    let store: MockAlertStore

    beforeEach(() => {
      store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
    })

    it('should commit a raise as one transition holding the alert and its raise entry', async () => {
      const alert = await manager.raise(...raiseArgs())

      expect(store.commitCount).to.equal(1)
      expect(store.getStoredAlert(alert.id)).to.deep.equal(alert)
      expect(store.history).to.have.lengthOf(1)
      expect(store.history[0].eventType).to.equal('raise')
      expect(store.history[0].alertId).to.equal(alert.id)
      expect(store.history[0].newState).to.equal('unacknowledged')
    })

    it('should commit a clear as one transition that drops the alert and holds its clear entry', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'caution' }))
      store.resetHistory()
      const commitsAfterRaise = store.commitCount

      const result = await manager.clearCondition(alert.id, sourceActor())

      expect(result.cleared).to.equal(true)
      expect(store.commitCount).to.equal(commitsAfterRaise + 1)
      // The mock only drops a row for a transition whose alert is null.
      expect(store.getStoredAlert(alert.id)).to.be.undefined
      expect(store.getStoredAlertCount()).to.equal(0)
      expect(store.history).to.have.lengthOf(1)
      expect(store.history[0].eventType).to.equal('clear')
      expect(store.history[0].newState).to.equal('normal')
    })

    it('should commit an escalating owner change as one transition carrying both entries', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-A',
          priority: 'warning',
          message: 'From A'
        })
      )
      store.resetHistory()
      const commitsAfterRaise = store.commitCount

      const updated = await manager.raise(
        ...raiseArgs({
          path: 'propulsion.port.oilPressureLow',
          $source: 'source-B',
          priority: 'alarm',
          message: 'From B'
        })
      )

      expect(store.commitCount).to.equal(commitsAfterRaise + 1)
      expect(store.eventTypes()).to.deep.equal(['escalate', 'raise'])
      expect(store.history[0].previousPriority).to.equal('warning')
      expect(store.history[0].newPriority).to.equal('alarm')
      expect(store.history[1].$source).to.equal('source-B')
      expect(store.history[1].details).to.deep.equal({
        previousSource: 'source-A'
      })
      expect(store.getStoredAlert(updated.id)).to.deep.equal(updated)
    })

    it('should commit a stale mark as a transition with no audit entries', async () => {
      const alert = await manager.raise(...raiseArgs())
      store.resetHistory()
      const commitsAfterRaise = store.commitCount

      fakeTimers.advanceTime(61 * 1000)
      await Promise.resolve()

      expect(store.commitCount).to.equal(commitsAfterRaise + 1)
      // Staleness is a fact about the source, not a lifecycle event.
      expect(store.history).to.have.lengthOf(0)
      expect(store.getStoredAlert(alert.id)?.stale).to.equal(true)
    })
  })

  describe('stop', () => {
    it('should cancel all escalation timers on stop', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          priority: 'warning',
          message: 'Warning 1'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          priority: 'warning',
          message: 'Warning 2'
        })
      )

      expect(fakeTimers.getPendingCount()).to.equal(2 + 2 * LIVENESS_TIMER)

      manager.stop()

      expect(fakeTimers.getPendingCount()).to.equal(0)
    })

    it('should cancel silence expiration timers on stop', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.silence(alert.id, 5, operator())

      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      manager.stop()

      expect(fakeTimers.getPendingCount()).to.equal(0)
    })

    it('should not emit events after stop', async () => {
      await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      events = []

      manager.stop()
      fakeTimers.advanceTime(300 * 1000)

      expect(events).to.have.lengthOf(0)
    })
  })

  describe('silenceAll', () => {
    it('should skip an alert a listener acknowledged during an earlier silence', async () => {
      // silenceAll snapshots its candidates, and the announcement of one
      // silence runs listeners synchronously. An acknowledge one of them makes
      // must not be overwritten by the stale snapshot.
      const first = await manager.raise(
        ...raiseArgs({ path: 'test.alert.1', message: 'Alert 1' })
      )
      const second = await manager.raise(
        ...raiseArgs({ path: 'test.alert.2', message: 'Alert 2' })
      )
      events = []
      manager.on('alert', (event: AlertEvent) => {
        if (event.type === 'silenced' && event.alert.id === first.id) {
          void manager.acknowledge(second.id, {}, operator('operator'))
        }
      })

      await manager.silenceAll(operator())

      expect(manager.get(first.id)?.silenced).to.equal(true)
      const secondAfter = manager.get(second.id)
      expect(secondAfter?.state).to.equal('acknowledged')
      expect(secondAfter?.acknowledgedBy).to.equal('operator')
      expect(secondAfter?.silenced).to.equal(false)
      expect(
        events.filter((e) => e.type === 'silenced').map((e) => e.alert.id)
      ).to.deep.equal([first.id])
    })

    it('silences every alert without waiting for the earlier writes', async () => {
      const store = new GatedAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      const first = await manager.raise(
        ...raiseArgs({ path: 'test.alert.1', message: 'Alert 1' })
      )
      const second = await manager.raise(
        ...raiseArgs({ path: 'test.alert.2', message: 'Alert 2' })
      )

      const release = store.hold()
      const silenced = manager.silenceAll(operator())
      await Promise.resolve()

      expect(manager.get(first.id)?.silenced).to.equal(true)
      expect(manager.get(second.id)?.silenced).to.equal(true)

      release()
      await silenced
    })

    it('should silence all unacknowledged alerts', async () => {
      const alert1 = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )
      const alert2 = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2'
        })
      )

      await manager.silenceAll(operator())

      expect(manager.get(alert1.id)?.silenced).to.equal(true)
      expect(manager.get(alert2.id)?.silenced).to.equal(true)
    })

    it('should emit silenced events for each alert', async () => {
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2'
        })
      )
      events = []

      await manager.silenceAll(operator())

      const silencedEvents = events.filter((e) => e.type === 'silenced')
      expect(silencedEvents).to.have.lengthOf(2)
    })

    it('should not silence acknowledged alerts', async () => {
      const acknowledged = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )
      const unacknowledged = await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2'
        })
      )
      await manager.acknowledge(acknowledged.id, {}, operator())
      events = []

      await manager.silenceAll(operator())

      expect(manager.get(acknowledged.id)?.silenced).to.equal(false)
      expect(manager.get(unacknowledged.id)?.silenced).to.equal(true)
      expect(events.filter((e) => e.type === 'silenced')).to.have.lengthOf(1)
    })

    it('should not silence already silenced alerts', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.silence(alert.id, undefined, operator())
      events = []

      await manager.silenceAll(operator())

      expect(events.filter((e) => e.type === 'silenced')).to.have.lengthOf(0)
    })
  })

  describe('getActiveAlertCount', () => {
    it('should return count of active alerts', async () => {
      expect(manager.list().length).to.equal(0)

      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.1',
          $source: 'source-1',
          message: 'Alert 1'
        })
      )

      expect(manager.list().length).to.equal(1)

      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          $source: 'source-2',
          message: 'Alert 2'
        })
      )

      expect(manager.list().length).to.equal(2)
    })
  })

  describe('silence expiration', () => {
    it('should automatically unsilence alert after duration', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.silence(alert.id, 5, operator()) // 5 second silence
      expect(manager.get(alert.id)?.silenced).to.equal(true)

      fakeTimers.advanceTime(5000)

      expect(manager.get(alert.id)?.silenced).to.equal(false)
    })

    it('should emit unsilenced event on expiration', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.silence(alert.id, 5, operator())
      events = []

      fakeTimers.advanceTime(5000)

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('unsilenced')
    })

    it('should cancel expiration timer when alert is cleared', async () => {
      // Caution auto-clears, so the condition going away removes the alert
      // outright. An acknowledge first would unsilence it and the removal
      // would never have a silence timer left to cancel.
      const alert = await manager.raise(...raiseArgs({ priority: 'caution' }))

      await manager.silence(alert.id, 5, operator())
      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      const result = await manager.clearCondition(alert.id, sourceActor())

      expect(result.cleared).to.equal(true)
      expect(manager.get(alert.id)).to.be.null
      expect(fakeTimers.getPendingCount()).to.equal(0)
    })

    it('should cancel silence timer and clear flags on acknowledge', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.silence(alert.id, 5, operator())
      expect(manager.get(alert.id)?.silenced).to.equal(true)

      await manager.acknowledge(alert.id, {}, operator())

      // Silence flags should be cleared immediately on acknowledge
      const acknowledged = manager.get(alert.id)
      expect(acknowledged?.silenced).to.equal(false)
      expect(acknowledged?.silencedUntil).to.be.undefined

      // Advancing past silence duration should not emit unsilenced event
      events = []
      fakeTimers.advanceTime(5000)
      expect(events.filter((e) => e.type === 'unsilenced')).to.have.lengthOf(0)
    })

    it('should clear silenced rtn-unacknowledged alert without emitting unsilenced event', async () => {
      const alert = await manager.raise(...raiseArgs())

      // Silence, then clear condition -> rtn-unacknowledged (still silenced)
      await manager.silence(alert.id, 10, operator())
      await manager.clearCondition(alert.id, sourceActor())
      expect(manager.get(alert.id)?.state).to.equal('rtn-unacknowledged')
      expect(manager.get(alert.id)?.silenced).to.equal(true)
      const clearedAt = manager.get(alert.id)?.clearedAt

      // Acknowledge clears the alert entirely (rtn-unacknowledged -> cleared)
      events = []
      await manager.acknowledge(alert.id, {}, operator())

      // Should emit 'cleared' but NOT 'unsilenced'
      const clearedEvents = events.filter((e) => e.type === 'cleared')
      expect(clearedEvents).to.have.lengthOf(1)
      expect(clearedEvents[0].alert.state).to.equal('normal')
      expect(clearedEvents[0].alert.condition).to.equal(false)
      expect(clearedEvents[0].alert.clearedAt).to.equal(clearedAt)
      expect(events.filter((e) => e.type === 'unsilenced')).to.have.lengthOf(0)
      expect(manager.get(alert.id)).to.be.null

      // Silence timer should not fire
      fakeTimers.advanceTime(10000)
      expect(events.filter((e) => e.type === 'unsilenced')).to.have.lengthOf(0)
    })
  })

  describe('priority escalation on update', () => {
    it('should allow source to escalate priority', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))

      const updated = await manager.raise(...raiseArgs())

      expect(updated.id).to.equal(alert.id)
      expect(updated.priority).to.equal('alarm')
    })

    it('should not allow priority reduction', async () => {
      const alert = await manager.raise(...raiseArgs())

      const updated = await manager.raise(...raiseArgs({ priority: 'warning' }))

      expect(updated.id).to.equal(alert.id)
      expect(updated.priority).to.equal('alarm') // Stays at alarm
    })

    it('should cancel escalation timer when priority is escalated by source', async () => {
      await manager.raise(...raiseArgs({ priority: 'warning' }))

      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      await manager.raise(...raiseArgs())

      // Escalation timer should be cancelled since priority was manually escalated
      expect(fakeTimers.getPendingCount()).to.equal(LIVENESS_TIMER)
    })

    it('should start escalation timer when a re-raise promotes caution to warning', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'caution' }))

      // Caution does not escalate
      expect(fakeTimers.getPendingCount()).to.equal(LIVENESS_TIMER)

      const updated = await manager.raise(...raiseArgs({ priority: 'warning' }))

      expect(updated.id).to.equal(alert.id)
      expect(updated.priority).to.equal('warning')
      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      fakeTimers.advanceTime(300 * 1000)
      expect(manager.get(alert.id)?.priority).to.equal('alarm')
    })
  })

  describe('explicit escalateAlert', () => {
    it('should escalate from warning to alarm', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))

      const updated = await manager.escalate(alert.id, 'alarm', operator())
      expect(updated.id).to.equal(alert.id)
      expect(updated.priority).to.equal('alarm')
    })

    it('should reject escalation to same priority', async () => {
      const alert = await manager.raise(...raiseArgs())

      await expectRejection(
        manager.escalate(alert.id, 'alarm', operator()),
        'Cannot escalate'
      )
    })

    it('should reject de-escalation', async () => {
      const alert = await manager.raise(...raiseArgs())

      await expectRejection(
        manager.escalate(alert.id, 'warning', operator()),
        'Cannot escalate'
      )
    })

    it('should throw for non-existent alert', async () => {
      await expectRejection(
        manager.escalate('non-existent', 'alarm', operator()),
        'Alert not found'
      )
    })

    it('should cancel escalation timer on explicit escalation', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))

      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      await manager.escalate(alert.id, 'alarm', operator())

      expect(fakeTimers.getPendingCount()).to.equal(LIVENESS_TIMER)
    })

    it('should emit escalated event', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))
      events = []

      await manager.escalate(alert.id, 'alarm', operator())

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('escalated')
      expect(events[0].alert.priority).to.equal('alarm')
    })

    it('should reactivate acknowledged alert on escalation', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))

      await manager.acknowledge(alert.id, {}, operator())
      const acked = manager.get(alert.id)
      expect(acked?.state).to.equal('acknowledged')

      const updated = await manager.escalate(alert.id, 'alarm', operator())
      expect(updated.state).to.equal('unacknowledged')
      expect(updated.priority).to.equal('alarm')
    })

    it('should clear silence when escalating a silenced alert', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'warning' }))

      await manager.silence(alert.id, undefined, operator())
      const silenced = manager.get(alert.id)
      expect(silenced?.silenced).to.equal(true)

      const updated = await manager.escalate(alert.id, 'alarm', operator())
      expect(updated.silenced).to.equal(false)
      expect(updated.silencedUntil).to.be.undefined
      expect(updated.priority).to.equal('alarm')
    })

    it('advances stateChangedAt when escalating an unacknowledged alert', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      const before = alert.stateChangedAt
      // Guarantee the wall clock advances past the raise timestamp.
      await new Promise<void>((resolve) => setTimeout(resolve, 5))

      const updated = await manager.escalate(alert.id, 'alarm', operator())

      expect(updated.state).to.equal('unacknowledged')
      expect(updated.priority).to.equal('alarm')
      expect(updated.stateChangedAt > before).to.equal(true)
    })

    it('should start escalation timer when escalating caution to warning', async () => {
      const alert = await manager.raise(...raiseArgs({ priority: 'caution' }))

      // Caution does not start an escalation timer
      expect(fakeTimers.getPendingCount()).to.equal(LIVENESS_TIMER)

      await manager.escalate(alert.id, 'warning', operator())

      // Warning should start an escalation timer
      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      // Advance time to trigger escalation to alarm
      fakeTimers.advanceTime(300 * 1000)
      expect(manager.get(alert.id)?.priority).to.equal('alarm')
    })
  })

  describe('escalation persistence', () => {
    let store: MockAlertStore

    beforeEach(() => {
      store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
    })

    it('should persist escalation to store', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      fakeTimers.advanceTime(300 * 1000)

      // The escalation commit is fire-and-forget; let it settle.
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(store.getStoredAlert(alert.id)?.priority).to.equal('alarm')
    })
  })

  describe('edge cases', () => {
    it('should not raise alerts after stop', async () => {
      manager.stop()

      const alert = await manager.raise(...raiseArgs())

      // Alert is still created in memory but no events are emitted
      expect(alert).to.not.be.undefined
      expect(events.filter((e) => e.type === 'raised')).to.have.lengthOf(0)
    })

    it('should handle silencing an already silenced alert', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.silence(alert.id, 10, operator())
      const firstSilencedUntil = manager.get(alert.id)?.silencedUntil

      await manager.silence(alert.id, 20, operator())
      const secondSilencedUntil = manager.get(alert.id)?.silencedUntil

      // Second silence should update the silencedUntil
      expect(secondSilencedUntil).to.not.equal(firstSilencedUntil)
    })
  })

  describe('loadFromStore', () => {
    const TIMEOUT_MS = 300 * 1000
    // A load that succeeds arms the daily retention prune, so every pending
    // count below is the timers under test plus that one.
    const RETENTION_TIMERS = 1
    let store: MockAlertStore

    beforeEach(() => {
      store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
    })

    it('should load alerts from store into memory', async () => {
      store.prePopulate([
        storedAlert({
          id: 'stored-1',
          path: 'stored.alert.1',
          message: 'Alert 1'
        }),
        storedAlert({
          id: 'stored-2',
          path: 'stored.alert.2',
          message: 'Alert 2'
        })
      ])

      await manager.loadFromStore()

      expect(manager.list().length).to.equal(2)
      expect(manager.get('stored-1')?.message).to.equal('Alert 1')
      expect(manager.get('stored-2')?.message).to.equal('Alert 2')
    })

    it('should rebuild alert index for duplicate detection', async () => {
      store.prePopulate([
        storedAlert({
          id: 'stored-1',
          $source: 'test-source',
          message: 'Test message'
        })
      ])

      await manager.loadFromStore()

      // Raising an alert with the same path should update the existing one
      const updated = await manager.raise(
        ...raiseArgs({ path: 'stored.alert', message: 'Test message' })
      )

      // Should be the same alert, not a new one
      expect(updated.id).to.equal('stored-1')
      expect(manager.list().length).to.equal(1)
    })

    it('should restart escalation timers for unacknowledged warnings', async () => {
      store.prePopulate([
        storedAlert({
          id: 'warning-1',
          priority: 'warning',
          state: 'unacknowledged'
        })
      ])

      await manager.loadFromStore()

      // Should have started an escalation timer
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + 1 + LIVENESS_TIMER
      )

      // Advance time to trigger escalation
      fakeTimers.advanceTime(TIMEOUT_MS)

      // Should have escalated to alarm
      expect(manager.get('warning-1')?.priority).to.equal('alarm')
    })

    it('should account for elapsed time when restarting escalation timers', async () => {
      // A warning that last changed state 250 seconds ago (50 seconds
      // remaining)
      const pastTimestamp = new Date(Date.now() - 250 * 1000).toISOString()
      store.prePopulate([
        storedAlert({
          id: 'old-warning',
          priority: 'warning',
          state: 'unacknowledged',
          raisedAt: pastTimestamp,
          stateChangedAt: pastTimestamp
        })
      ])

      await manager.loadFromStore()

      // Timer should be set for remaining ~50 seconds, not full 300 seconds
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + 1 + LIVENESS_TIMER
      )

      // Should NOT escalate after 40 seconds (still 10 seconds remaining)
      fakeTimers.advanceTime(40 * 1000)
      expect(manager.get('old-warning')?.priority).to.equal('warning')

      // Should escalate after another 20 seconds (total 60 seconds, past remaining 50)
      fakeTimers.advanceTime(20 * 1000)
      expect(manager.get('old-warning')?.priority).to.equal('alarm')
    })

    it('should escalate warnings that have exceeded timeout on the next tick', async () => {
      // A warning that last changed state 400 seconds ago (already past
      // the 300s timeout)
      const oldTimestamp = new Date(Date.now() - 400 * 1000).toISOString()
      store.prePopulate([
        storedAlert({
          id: 'very-old-warning',
          priority: 'warning',
          state: 'unacknowledged',
          raisedAt: oldTimestamp,
          stateChangedAt: oldTimestamp
        })
      ])

      await manager.loadFromStore()

      // A spent window escalates through a zero-delay timer, so the restore
      // finishes before the escalation rather than inside it.
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + 1 + LIVENESS_TIMER
      )
      expect(manager.get('very-old-warning')?.priority).to.equal('warning')

      fakeTimers.advanceTime(0)

      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + LIVENESS_TIMER
      )
      expect(manager.get('very-old-warning')?.priority).to.equal('alarm')
    })

    it('should give a full window to a stateChangedAt ahead of the clock', async () => {
      // A Raspberry Pi boots before NTP steps its clock, so a stored timestamp
      // can sit in the future. That must not read as an overdue escalation.
      const futureTimestamp = new Date(Date.now() + 600 * 1000).toISOString()
      store.prePopulate([
        storedAlert({
          id: 'future-warning',
          priority: 'warning',
          state: 'unacknowledged',
          raisedAt: futureTimestamp,
          stateChangedAt: futureTimestamp
        })
      ])

      await manager.loadFromStore()

      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + 1 + LIVENESS_TIMER
      )
      expect(manager.get('future-warning')?.priority).to.equal('warning')

      fakeTimers.advanceTime(TIMEOUT_MS - 2000)
      expect(manager.get('future-warning')?.priority).to.equal('warning')

      fakeTimers.advanceTime(4000)
      expect(manager.get('future-warning')?.priority).to.equal('alarm')
    })

    it('should give a full window to a malformed stateChangedAt', async () => {
      store.prePopulate([
        storedAlert({
          id: 'malformed-warning',
          priority: 'warning',
          state: 'unacknowledged',
          stateChangedAt: 'not-a-timestamp'
        })
      ])

      await manager.loadFromStore()

      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + 1 + LIVENESS_TIMER
      )

      fakeTimers.advanceTime(TIMEOUT_MS - 2000)
      expect(manager.get('malformed-warning')?.priority).to.equal('warning')

      fakeTimers.advanceTime(4000)
      expect(manager.get('malformed-warning')?.priority).to.equal('alarm')
    })

    it('should not start escalation timers for caution priority', async () => {
      store.prePopulate([
        storedAlert({
          id: 'caution-1',
          priority: 'caution',
          state: 'unacknowledged'
        })
      ])

      await manager.loadFromStore()

      // Caution alerts don't escalate
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + LIVENESS_TIMER
      )
    })

    it('should not start escalation timers for rtn-unacknowledged state', async () => {
      store.prePopulate([
        storedAlert({
          id: 'rtn-warning',
          priority: 'warning',
          state: 'rtn-unacknowledged'
        })
      ])

      await manager.loadFromStore()

      // RTN alerts have cleared condition, no need to escalate
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + LIVENESS_TIMER
      )
    })

    it('should not start escalation timers for acknowledged alerts', async () => {
      store.prePopulate([
        storedAlert({
          id: 'warning-1',
          priority: 'warning',
          state: 'acknowledged'
        })
      ])

      await manager.loadFromStore()

      // Should not have started an escalation timer
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + LIVENESS_TIMER
      )
    })

    it('should not start escalation timers for a latched warning whose condition cleared', async () => {
      store.prePopulate([
        storedAlert({
          id: 'latched-warning',
          priority: 'warning',
          state: 'unacknowledged',
          condition: false,
          latching: true,
          clearedAt: new Date().toISOString()
        })
      ])

      await manager.loadFromStore()

      expect(fakeTimers.getPendingCount()).to.equal(RETENTION_TIMERS)

      fakeTimers.advanceTime(TIMEOUT_MS)
      expect(manager.get('latched-warning')?.priority).to.equal('warning')
    })

    it('should escalate a restored warning after its remaining time', async () => {
      const stateChangedAt = new Date(Date.now() - 200_000).toISOString()
      store.prePopulate([
        storedAlert({
          id: 'restored-warning',
          path: 'propulsion.port.oilPressureLow',
          priority: 'warning',
          state: 'unacknowledged',
          raisedAt: stateChangedAt,
          stateChangedAt
        })
      ])

      await manager.loadFromStore()

      fakeTimers.advanceTime(TIMEOUT_MS - 200_000 - 2_000)
      expect(events.filter((e) => e.type === 'escalated')).to.have.lengthOf(0)

      fakeTimers.advanceTime(4_000)
      expect(events.filter((e) => e.type === 'escalated')).to.have.lengthOf(1)
      expect(manager.get('restored-warning')?.priority).to.equal('alarm')
    })

    it('should not escalate a warning that changed state just before the reload', async () => {
      // Raised long ago, reactivated 5 s before the restart: escalation is
      // owed from the reactivation, not from the original raise.
      store.prePopulate([
        storedAlert({
          id: 'restored-warning',
          path: 'propulsion.port.oilPressureLow',
          priority: 'warning',
          state: 'unacknowledged',
          raisedAt: new Date(Date.now() - 10 * TIMEOUT_MS).toISOString(),
          stateChangedAt: new Date(Date.now() - 5_000).toISOString()
        })
      ])

      await manager.loadFromStore()

      expect(events.filter((e) => e.type === 'escalated')).to.have.lengthOf(0)
      expect(manager.get('restored-warning')?.priority).to.equal('warning')

      fakeTimers.advanceTime(TIMEOUT_MS - 5_000 - 2_000)
      expect(events.filter((e) => e.type === 'escalated')).to.have.lengthOf(0)

      fakeTimers.advanceTime(4_000)
      expect(events.filter((e) => e.type === 'escalated')).to.have.lengthOf(1)
    })

    it('should restart silence expiration timers for silenced alerts', async () => {
      const futureTime = new Date(Date.now() + 15000).toISOString() // 15 seconds from now
      store.prePopulate([
        storedAlert({
          id: 'silenced-1',
          silenced: true,
          silencedUntil: futureTime
        })
      ])

      await manager.loadFromStore()

      // Should have started a silence timer
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + 1 + LIVENESS_TIMER
      )

      // Verify it unsilences when time expires
      fakeTimers.advanceTime(16000)
      expect(manager.get('silenced-1')?.silenced).to.equal(false)
    })

    it('should clamp a resumed silence to the configured maximum', async () => {
      // 10 minutes of silence remaining, against a 120 s alarm maximum.
      store.prePopulate([
        storedAlert({
          id: 'over-silenced',
          silenced: true,
          silencedUntil: new Date(Date.now() + 10 * 60 * 1000).toISOString()
        })
      ])

      const loadStartedAt = Date.now()
      await manager.loadFromStore()
      const loadEndedAt = Date.now()

      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + 1 + LIVENESS_TIMER
      )
      // The deadline readers see, and the one a second restart would read
      // back, is the one the timer enforces.
      const resumed = presentAlert(manager.get('over-silenced'))
      const untilMs = Date.parse(resumed.silencedUntil ?? '')
      expect(untilMs).to.be.within(
        loadStartedAt + 120_000,
        loadEndedAt + 120_000
      )
      expect(store.getStoredAlert('over-silenced')?.silencedUntil).to.equal(
        resumed.silencedUntil
      )

      fakeTimers.advanceTime(119_000)
      expect(manager.get('over-silenced')?.silenced).to.equal(true)

      fakeTimers.advanceTime(2_000)
      expect(manager.get('over-silenced')?.silenced).to.equal(false)
    })

    it('should immediately unsilence alerts with expired silence time', async () => {
      const pastTime = new Date(Date.now() - 1000).toISOString() // 1 second ago
      store.prePopulate([
        storedAlert({
          id: 'expired-silenced',
          silenced: true,
          silencedUntil: pastTime
        })
      ])

      await manager.loadFromStore()

      // Should have immediately unsilenced
      expect(manager.get('expired-silenced')?.silenced).to.equal(false)
    })

    it('should immediately unsilence alerts with a malformed silencedUntil', async () => {
      store.prePopulate([
        storedAlert({
          id: 'malformed-silenced',
          silenced: true,
          silencedUntil: 'not-a-timestamp'
        })
      ])

      await manager.loadFromStore()

      const loaded = manager.get('malformed-silenced')
      expect(loaded?.silenced).to.equal(false)
      expect(loaded?.silencedUntil).to.be.undefined
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + LIVENESS_TIMER
      )
    })

    it('should emit unsilenced event for expired silences', async () => {
      const pastTime = new Date(Date.now() - 1000).toISOString()
      store.prePopulate([
        storedAlert({
          id: 'expired-with-event',
          silenced: true,
          silencedUntil: pastTime
        })
      ])

      await manager.loadFromStore()

      // Should have emitted unsilenced event
      const unsilencedEvents = events.filter((e) => e.type === 'unsilenced')
      expect(unsilencedEvents).to.have.lengthOf(1)
      expect(unsilencedEvents[0].alert.id).to.equal('expired-with-event')
    })

    it('should escalate and unsilence an alert that is overdue for both', async () => {
      // The registry is populated first and the timers resumed per alert
      // afterwards, so the unsilence builds on the escalated value instead of
      // reverting it.
      store.prePopulate([
        storedAlert({
          id: 'overdue-both',
          priority: 'warning',
          state: 'unacknowledged',
          condition: true,
          stateChangedAt: new Date(Date.now() - 400 * 1000).toISOString(),
          silenced: true,
          silencedUntil: new Date(Date.now() - 1000).toISOString()
        })
      ])

      await manager.loadFromStore()
      fakeTimers.advanceTime(0)

      const loaded = manager.get('overdue-both')
      expect(loaded?.priority).to.equal('alarm')
      expect(loaded?.silenced).to.equal(false)
      expect(loaded?.silencedUntil).to.be.undefined
      expect(events.filter((e) => e.type === 'escalated')).to.have.lengthOf(1)
    })

    it('should leave silenced alerts without silencedUntil as silenced', async () => {
      store.prePopulate([
        storedAlert({
          id: 'silenced-no-until',
          silenced: true
          // silencedUntil intentionally undefined
        })
      ])

      await manager.loadFromStore()

      // Should remain silenced (no timer started, no unsilencing)
      expect(manager.get('silenced-no-until')?.silenced).to.equal(true)
      expect(fakeTimers.getPendingCount()).to.equal(
        RETENTION_TIMERS + LIVENESS_TIMER
      )
    })

    it('should handle empty store gracefully', async () => {
      await manager.loadFromStore()

      expect(manager.list().length).to.equal(0)
    })

    it('should fail loudly when store.getAll() fails', async () => {
      // Deliberate behavior: an unreadable store must surface as a startup
      // failure rather than silently presenting an empty alert set.
      store.getAll = () => Promise.reject(new Error('SQLite disk I/O error'))

      const { errors } = await captureConsole(() =>
        expectRejection(manager.loadFromStore(), 'SQLite disk I/O error')
      )

      expect(manager.list().length).to.equal(0)
      expect(errors).to.have.lengthOf(1)
    })

    it('should work without store configured', async () => {
      manager.stop()
      manager = new AlertManager(defaultConfig, ignorePublish, fakeTimers) // No store

      // Should not throw
      await manager.loadFromStore()
      expect(manager.list().length).to.equal(0)
    })

    it('should preserve all alert fields when loading', async () => {
      const fullAlert = storedAlert({
        id: 'full-alert',
        $source: 'source-123',
        priority: 'emergency',
        state: 'acknowledged',
        condition: false,
        latching: true,
        silenced: false,
        message: 'Full alert message',
        group: 'engine',
        data: { temperature: 95 },
        acknowledgedAt: new Date().toISOString(),
        acknowledgedBy: 'user-1',
        context: 'vessels.self'
      })
      store.prePopulate([fullAlert])

      await manager.loadFromStore()

      const loaded = manager.get('full-alert')
      expect(loaded).to.deep.equal(fullAlert)
    })

    it('should survive manager restart with persisted alerts', async () => {
      // Create an alert
      const alert = await manager.raise(
        ...raiseArgs({ message: 'Persistent alert' })
      )

      // Stop and create a new manager with the same store
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )

      // Load from store
      await manager.loadFromStore()

      // Alert should be restored
      expect(manager.list().length).to.equal(1)
      expect(manager.get(alert.id)?.message).to.equal('Persistent alert')
    })
  })

  describe('history logging', () => {
    let store: MockAlertStore

    beforeEach(() => {
      store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 90 },
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
    })

    it('should log raise event', async () => {
      const context = 'vessels.urn:mrn:signalk:uuid:test'
      await manager.raise(...raiseArgs({ group: 'engine', context }))

      expect(store.history).to.have.lengthOf(1)
      const entry = store.history[0]
      expect(entry.eventType).to.equal('raise')
      expect(entry.newState).to.equal('unacknowledged')

      // The alert's identity is copied onto the entry as first-class fields.
      expect(entry.path).to.equal('test.alert')
      expect(entry.context).to.equal(context)
      expect(entry.priority).to.equal('alarm')
      expect(entry.message).to.equal('Test alert')
      expect(entry.$source).to.equal('test-source')
      expect(entry.details).to.be.undefined
    })

    it('should log acknowledge event', async () => {
      const alert = await manager.raise(...raiseArgs())
      store.resetHistory()

      await manager.acknowledge(alert.id, {}, operator('user-1'))

      expect(store.history).to.have.lengthOf(1)
      expect(store.history[0].eventType).to.equal('acknowledge')
      expect(store.history[0].userId).to.equal('user-1')
      expect(store.history[0].previousState).to.equal('unacknowledged')
      expect(store.history[0].newState).to.equal('acknowledged')
    })

    it('should log clear event with newState normal when RTN alert is acknowledged', async () => {
      const alert = await manager.raise(...raiseArgs({ group: 'engine' }))
      await manager.clearCondition(alert.id, sourceActor())
      store.resetHistory()

      await manager.acknowledge(alert.id, {}, operator())

      expect(store.history).to.have.lengthOf(1)
      const entry = store.history[0]
      expect(entry.eventType).to.equal('clear')
      expect(entry.newState).to.equal('normal')
      expect(entry.path).to.equal('test.alert')
      expect(entry.priority).to.equal('alarm')
      expect(entry.message).to.equal('Test alert')
      // The operator resolved it, not the source that raised it.
      expect(entry.$source).to.equal(OPERATOR_SOURCE)
      expect(entry.details).to.be.undefined
    })

    it('should log silence event', async () => {
      const alert = await manager.raise(...raiseArgs())
      store.resetHistory()

      await manager.silence(alert.id, 30, operator())

      expect(store.history).to.have.lengthOf(1)
      expect(store.history[0].eventType).to.equal('silence')
      expect(store.history[0].details).to.have.property('silencedUntil')
    })

    it('should log clear event with newState normal on clearCondition (when alert is removed)', async () => {
      const alert = await manager.raise(...raiseArgs({ group: 'engine' }))
      await manager.acknowledge(alert.id, {}, operator())
      store.resetHistory()

      await manager.clearCondition(alert.id, sourceActor())

      expect(store.history).to.have.lengthOf(1)
      const entry = store.history[0]
      expect(entry.eventType).to.equal('clear')
      expect(entry.newState).to.equal('normal')
      expect(entry.path).to.equal('test.alert')
      expect(entry.priority).to.equal('alarm')
      expect(entry.message).to.equal('Test alert')
      expect(entry.$source).to.equal('test-source')
      expect(entry.details).to.be.undefined
    })

    it('should log clear event on clearCondition (RTN transition)', async () => {
      const alert = await manager.raise(...raiseArgs({ group: 'engine' }))
      store.resetHistory()

      await manager.clearCondition(alert.id, sourceActor())

      expect(store.history).to.have.lengthOf(1)
      const entry = store.history[0]
      expect(entry.eventType).to.equal('clear')
      expect(entry.newState).to.equal('rtn-unacknowledged')
      expect(entry.path).to.equal('test.alert')
      expect(entry.priority).to.equal('alarm')
      expect(entry.message).to.equal('Test alert')
      expect(entry.$source).to.equal('test-source')
      expect(entry.details).to.be.undefined
    })

    it('should log escalate event', async () => {
      await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      store.resetHistory()

      fakeTimers.advanceTime(300 * 1000)

      // Give fire-and-forget a chance to resolve
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(store.history).to.have.lengthOf(1)
      expect(store.history[0].eventType).to.equal('escalate')
      expect(store.history[0].previousPriority).to.equal('warning')
      expect(store.history[0].newPriority).to.equal('alarm')
    })

    it('should log the state change an operator escalation causes', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )
      await manager.acknowledge(alert.id, {}, operator())
      store.resetHistory()

      await manager.escalate(alert.id, 'alarm', operator())

      expect(store.history).to.have.lengthOf(1)
      const entry = store.history[0]
      expect(entry.eventType).to.equal('escalate')
      expect(entry.previousState).to.equal('acknowledged')
      expect(entry.newState).to.equal('unacknowledged')
      expect(entry.previousPriority).to.equal('warning')
      expect(entry.newPriority).to.equal('alarm')
    })

    it('should log unsilence event on silence expiration', async () => {
      const alert = await manager.raise(...raiseArgs())
      await manager.silence(alert.id, 5, operator())
      store.resetHistory()

      fakeTimers.advanceTime(5000)

      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(store.history).to.have.lengthOf(1)
      expect(store.history[0].eventType).to.equal('unsilence')
    })

    it('should log silence events for each alert in silenceAll', async () => {
      await manager.raise(
        ...raiseArgs({ path: 'test.alert.1', message: 'Alert 1' })
      )
      await manager.raise(
        ...raiseArgs({
          path: 'test.alert.2',
          priority: 'warning',
          message: 'Alert 2'
        })
      )
      store.resetHistory()

      await manager.silenceAll(operator())

      const silenceEntries = store.entriesOfType('silence')
      expect(silenceEntries).to.have.lengthOf(2)
      expect(silenceEntries.every((e) => e.details?.silencedUntil)).to.equal(
        true
      )
    })

    it('should log escalate event when re-raising with higher priority', async () => {
      await manager.raise(...raiseArgs({ priority: 'warning' }))
      store.resetHistory()

      await manager.raise(...raiseArgs())

      const escalateEntries = store.entriesOfType('escalate')
      expect(escalateEntries).to.have.lengthOf(1)
      expect(escalateEntries[0].previousPriority).to.equal('warning')
      expect(escalateEntries[0].newPriority).to.equal('alarm')
    })

    it('should log unsilence event for expired silence on loadFromStore', async () => {
      // Seed a silenced alert with expired silencedUntil directly into the store
      store.prePopulate([
        storedAlert({
          id: 'expired-silence-1',
          path: 'test.expired.silence',
          $source: 'test-source',
          silenced: true,
          silencedUntil: new Date(Date.now() - 1000).toISOString(),
          raisedAt: new Date(Date.now() - 60000).toISOString(),
          stateChangedAt: new Date(Date.now() - 60000).toISOString()
        })
      ])
      store.resetHistory()

      // Create a new manager and load from store
      const newManager = new AlertManager(
        { ...defaultConfig, retentionDays: 90 },
        ignorePublish,
        fakeTimers,
        store
      )
      await newManager.loadFromStore()

      expect(store.entriesOfType('unsilence')).to.have.lengthOf(1)
      newManager.stop()
    })

    it('should keep the alert when its transition fails to commit', async () => {
      // The audit entries travel with the alert write, so a rejecting store
      // loses both together — the alert itself survives in the registry.
      manager.stop()
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 90 },
        ignorePublish,
        fakeTimers,
        new FailingAlertStore()
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))
      const failures: StoreFailureEvent[] = []
      manager.on('storeError', (event: StoreFailureEvent) =>
        failures.push(event)
      )

      const { result: alert, errors } = await captureConsole(() =>
        manager.raise(...raiseArgs())
      )

      // The alert survives the failed commit, intact.
      const kept = manager.get(alert.id)
      expect(kept).to.not.be.null
      expect(kept?.message).to.equal('Test alert')

      // The failure is recorded rather than swallowed silently.
      expect(manager.status().degraded).to.equal(true)
      expect(failures.map((f) => f.operation)).to.deep.equal(['commit'])
      expect(failures[0].alertId).to.equal(alert.id)
      expect(errors).to.have.lengthOf(1)
    })

    it('should prune history on loadFromStore', async () => {
      await manager.loadFromStore()

      // Give fire-and-forget a chance to resolve
      await new Promise((resolve) => setTimeout(resolve, 0))

      expect(store.pruneCalledWith).to.deep.equal([90])
    })

    it('should work without a store (no errors)', async () => {
      manager.stop()
      manager = new AlertManager(defaultConfig, ignorePublish, fakeTimers)
      manager.on('alert', (event: AlertEvent) => events.push(event))

      const alert = await manager.raise(...raiseArgs())

      const kept = manager.get(alert.id)
      expect(kept).to.not.be.null
      expect(kept?.message).to.equal('Test alert')
    })
  })

  describe('history retention', () => {
    const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000
    const DEFAULT_RETENTION_DAYS = 90
    let store: MockAlertStore

    beforeEach(() => {
      store = new MockAlertStore()
      manager.stop()
    })

    it('should keep pruning every 24 hours after the initial load', async () => {
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 90 },
        ignorePublish,
        fakeTimers,
        store
      )

      await manager.loadFromStore()

      expect(store.pruneCalledWith).to.deep.equal([90])

      fakeTimers.advanceTime(PRUNE_INTERVAL_MS)
      expect(store.pruneCalledWith).to.deep.equal([90, 90])

      fakeTimers.advanceTime(PRUNE_INTERVAL_MS)
      expect(store.pruneCalledWith).to.deep.equal([90, 90, 90])
    })

    it('should stop the repeating prune when the manager stops', async () => {
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 90 },
        ignorePublish,
        fakeTimers,
        store
      )
      await manager.loadFromStore()
      fakeTimers.advanceTime(PRUNE_INTERVAL_MS)
      expect(store.pruneCalledWith).to.deep.equal([90, 90])

      manager.stop()

      fakeTimers.advanceTime(3 * PRUNE_INTERVAL_MS)
      expect(store.pruneCalledWith).to.deep.equal([90, 90])
      expect(fakeTimers.getPendingCount()).to.equal(0)
    })

    it('should apply the default window when none is configured', async () => {
      // Unbounded is the wrong default on a device whose root filesystem is an
      // SD card, so an absent setting means 90 days rather than never.
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )

      await manager.loadFromStore()

      expect(store.pruneCalledWith).to.deep.equal([DEFAULT_RETENTION_DAYS])

      fakeTimers.advanceTime(PRUNE_INTERVAL_MS)
      expect(store.pruneCalledWith).to.deep.equal([
        DEFAULT_RETENTION_DAYS,
        DEFAULT_RETENTION_DAYS
      ])
    })

    it('should prefer a configured window over the default', async () => {
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 7 },
        ignorePublish,
        fakeTimers,
        store
      )

      await manager.loadFromStore()

      expect(store.pruneCalledWith).to.deep.equal([7])

      fakeTimers.advanceTime(PRUNE_INTERVAL_MS)
      expect(store.pruneCalledWith).to.deep.equal([7, 7])
    })

    it('should not prune or schedule when the load fails', async () => {
      // A store this server has decided it cannot use is left alone, and no
      // timer outlives the aborted startup.
      store.getAll = () => Promise.reject(new Error('SQLite disk I/O error'))
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 30 },
        ignorePublish,
        fakeTimers,
        store
      )

      const { errors } = await captureConsole(() =>
        expectRejection(manager.loadFromStore(), 'SQLite disk I/O error')
      )

      expect(store.pruneCalledWith).to.deep.equal([])
      expect(fakeTimers.getPendingCount()).to.equal(0)
      expect(errors).to.have.lengthOf(1)
    })

    it('should keep one prune timer when the store is loaded twice', async () => {
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 30 },
        ignorePublish,
        fakeTimers,
        store
      )

      await manager.loadFromStore()
      await manager.loadFromStore()

      expect(store.pruneCalledWith).to.deep.equal([30, 30])
      expect(fakeTimers.getPendingCount()).to.equal(1)

      fakeTimers.advanceTime(PRUNE_INTERVAL_MS)

      expect(store.pruneCalledWith).to.deep.equal([30, 30, 30])
      expect(fakeTimers.getPendingCount()).to.equal(1)
    })

    it('should report a failed prune without preventing the load', async () => {
      store.pruneHistory = () =>
        Promise.reject(new Error('SQLite disk I/O error'))
      store.prePopulate([storedAlert({ id: 'kept-1', message: 'Kept alert' })])
      manager = new AlertManager(
        { ...defaultConfig, retentionDays: 30 },
        ignorePublish,
        fakeTimers,
        store
      )
      const failures: StoreFailureEvent[] = []
      manager.on('storeError', (event: StoreFailureEvent) =>
        failures.push(event)
      )

      const { errors } = await captureConsole(async () => {
        await manager.loadFromStore()
        // The prune is fire-and-forget; let its rejection settle.
        await new Promise((resolve) => setTimeout(resolve, 0))
      })

      expect(manager.get('kept-1')?.message).to.equal('Kept alert')
      // An unpruned trail is not a durability failure: the store and the
      // registry still agree about every active alert.
      expect(manager.status().degraded).to.equal(false)
      expect(failures).to.have.lengthOf(1)
      expect(failures[0].operation).to.equal('prune')
      expect(failures[0].alertId).to.be.null
      expect(errors).to.have.lengthOf(1)
    })
  })

  describe('re-raise reactivation', () => {
    it('should reactivate acknowledged alert to unacknowledged on a higher priority', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.acknowledge(alert.id, {}, operator('user-1'))
      expect(manager.get(alert.id)?.state).to.equal('acknowledged')

      const reraised = await manager.raise(
        ...raiseArgs({ priority: 'emergency' })
      )

      expect(reraised.id).to.equal(alert.id)
      expect(reraised.state).to.equal('unacknowledged')
      expect(reraised.acknowledgedAt).to.be.undefined
      expect(reraised.acknowledgedBy).to.be.undefined
    })

    it('should reactivate rtn-unacknowledged alert to unacknowledged on re-raise', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.clearCondition(alert.id, sourceActor())
      expect(manager.get(alert.id)?.state).to.equal('rtn-unacknowledged')

      const reraised = await manager.raise(...raiseArgs())

      expect(reraised.id).to.equal(alert.id)
      expect(reraised.state).to.equal('unacknowledged')
      expect(reraised.clearedAt).to.be.undefined
    })

    it('should emit raised event on reactivation (not updated)', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.acknowledge(alert.id, {}, operator())
      events = []

      await manager.raise(...raiseArgs({ priority: 'emergency' }))

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('raised')
      expect(events[0].previousState).to.equal('acknowledged')
    })

    it('should emit updated event for unacknowledged re-raise (no state change)', async () => {
      await manager.raise(...raiseArgs())
      events = []

      await manager.raise(...raiseArgs({ message: 'Test alert updated' }))

      expect(events).to.have.lengthOf(1)
      expect(events[0].type).to.equal('updated')
    })

    it('should restart escalation timer for a warning whose condition returns', async () => {
      const alert = await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      await manager.clearCondition(alert.id, sourceActor())
      expect(fakeTimers.getPendingCount()).to.equal(0)

      await manager.raise(
        ...raiseArgs({ priority: 'warning', message: 'Test warning' })
      )

      // Escalation timer should be restarted
      expect(fakeTimers.getPendingCount()).to.equal(1 + LIVENESS_TIMER)

      // Verify it fires
      fakeTimers.advanceTime(300 * 1000)
      expect(manager.get(alert.id)?.priority).to.equal('alarm')
    })

    it('should un-silence and cancel silence timer on a higher priority', async () => {
      const alert = await manager.raise(...raiseArgs())

      await manager.acknowledge(alert.id, {}, operator())
      // Silence the acknowledged alert
      await manager.silence(alert.id, 30, operator())
      expect(manager.get(alert.id)?.silenced).to.equal(true)

      await manager.raise(...raiseArgs({ priority: 'emergency' }))

      const reactivated = manager.get(alert.id)
      expect(reactivated?.silenced).to.equal(false)
      expect(reactivated?.silencedUntil).to.be.undefined

      // Silence timer should not fire (was cancelled)
      events = []
      fakeTimers.advanceTime(30000)
      expect(events.filter((e) => e.type === 'unsilenced')).to.have.lengthOf(0)
    })

    it('should un-silence an unacknowledged alert on a higher priority', async () => {
      const alert = await manager.raise(...raiseArgs())

      // Silence without acknowledging first
      await manager.silence(alert.id, 30, operator())
      expect(manager.get(alert.id)?.silenced).to.equal(true)
      expect(manager.get(alert.id)?.state).to.equal('unacknowledged')

      await manager.raise(...raiseArgs({ priority: 'emergency' }))

      const reactivated = manager.get(alert.id)
      expect(reactivated?.state).to.equal('unacknowledged')
      expect(reactivated?.silenced).to.equal(false)
      expect(reactivated?.silencedUntil).to.be.undefined

      // Silence timer should not fire (was cancelled)
      events = []
      fakeTimers.advanceTime(30000)
      expect(events.filter((e) => e.type === 'unsilenced')).to.have.lengthOf(0)
    })

    it('should preserve raisedAt on reactivation', async () => {
      const alert = await manager.raise(...raiseArgs())
      const originalRaisedAt = alert.raisedAt

      await manager.acknowledge(alert.id, {}, operator())

      const reraised = await manager.raise(
        ...raiseArgs({ priority: 'emergency' })
      )

      expect(reraised.raisedAt).to.equal(originalRaisedAt)
    })

    it('should log raise history event on reactivation', async () => {
      const store = new MockAlertStore()
      manager.stop()
      manager = new AlertManager(
        defaultConfig,
        ignorePublish,
        fakeTimers,
        store
      )
      manager.on('alert', (event: AlertEvent) => events.push(event))

      const alert = await manager.raise(...raiseArgs())
      await manager.acknowledge(alert.id, {}, operator())
      store.resetHistory()

      await manager.raise(...raiseArgs({ priority: 'emergency' }))

      const raiseEntries = store.entriesOfType('raise')
      expect(raiseEntries).to.have.lengthOf(1)
      expect(raiseEntries[0].previousState).to.equal('acknowledged')
      expect(raiseEntries[0].newState).to.equal('unacknowledged')
    })
  })
})
