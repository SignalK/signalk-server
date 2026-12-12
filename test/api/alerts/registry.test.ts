import { expect } from 'chai'
import {
  isAlertsError,
  type AlertActor,
  type AlertsApi,
  type AlertsProviderEventData,
  type Context,
  type Delta,
  type Path,
  type SourceRef
} from '@signalk/server-api'
import {
  ALERTS_PROVIDER_NOTIFICATION_PATH,
  AlertsApiRegistry,
  type AlertsApplication,
  canonicalContext
} from '../../../src/api/alerts/registry'
import { alertFixture, fakeProvider } from './helpers/fakeProvider'

const SELF =
  'vessels.urn:mrn:signalk:uuid:c0d79334-4e25-4245-8892-54e8ccc8021d' as Context
const OTHER = 'vessels.urn:mrn:imo:mmsi:230099999' as Context
const VESSELS_SELF = 'vessels.self' as Context

/** Short enough to wait out, long enough not to expire mid-test. */
const GRACE_MS = 20
const PAST_GRACE_MS = GRACE_MS * 4

const ACTOR_A: AlertActor = {
  $source: 'plugin-a' as SourceRef,
  userId: 'plugin-a'
}

const RAISE = {
  path: 'propulsion.port.oilPressureLow' as Path,
  priority: 'alarm' as const,
  message: 'Oil pressure low'
}

interface Notification {
  id: string
  path: string
  state: string
  message: string
}

interface ServerEvent {
  type: string
  data: AlertsProviderEventData
}

function fakeApp() {
  const notifications: Notification[] = []
  const serverEvents: ServerEvent[] = []
  const app: AlertsApplication = {
    selfContext: SELF,
    emit: (_event, payload) => serverEvents.push(payload),
    handleMessage: (id: string, delta: Partial<Delta>) => {
      for (const update of delta.updates ?? []) {
        if (!('values' in update)) continue
        for (const { path, value } of update.values) {
          const { state, message } = value as {
            state: string
            message: string
          }
          notifications.push({ id, path, state, message })
        }
      }
    }
  }
  return { app, notifications, serverEvents }
}

const delay = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  return expect.fail('expected a rejection')
}

function thrown(fn: () => unknown): unknown {
  try {
    fn()
  } catch (error) {
    return error
  }
  return expect.fail('expected a throw')
}

describe('canonicalContext', () => {
  it('maps absent, vessels.self and the explicit self context to self', () => {
    expect(canonicalContext(undefined, SELF)).to.equal(SELF)
    expect(canonicalContext('vessels.self', SELF)).to.equal(SELF)
    expect(canonicalContext(SELF, SELF)).to.equal(SELF)
  })

  it('leaves another vessel alone', () => {
    expect(canonicalContext(OTHER, SELF)).to.equal(OTHER)
  })
})

describe('AlertsApiRegistry', () => {
  let registry: AlertsApiRegistry
  let notifications: Notification[]
  let serverEvents: ServerEvent[]
  let api: AlertsApi

  beforeEach(() => {
    const fake = fakeApp()
    notifications = fake.notifications
    serverEvents = fake.serverEvents
    registry = new AlertsApiRegistry(fake.app, GRACE_MS)
    api = registry.api(() => ACTOR_A)
  })

  afterEach(() => {
    registry.stop()
  })

  describe('slot', () => {
    it('hands a raise to the registered provider with the actor and self context', async () => {
      const provider = fakeProvider()
      registry.register('plugin-a', provider)

      await api.raise(RAISE)

      const [call] = provider.callsTo('raise')
      expect(call.args).to.deep.equal([{ ...RAISE, context: SELF }, ACTOR_A])
    })

    it('refuses a second plugin, naming the holder, and keeps serving the first', async () => {
      const first = fakeProvider()
      registry.register('plugin-a', first)

      const error = thrown(() => registry.register('plugin-b', fakeProvider()))

      expect(isAlertsError(error, 'ALERTS_PROVIDER_ALREADY_REGISTERED')).to.be
        .true
      expect((error as Error).message).to.contain('plugin-a')
      await api.raise(RAISE)
      expect(first.callsTo('raise')).to.have.length(1)
      expect(registry.status().provider).to.equal('plugin-a')
    })

    it('replaces the provider when the same plugin registers again', async () => {
      const first = fakeProvider()
      const second = fakeProvider()
      registry.register('plugin-a', first)
      registry.register('plugin-a', second)

      await api.raise(RAISE)

      expect(first.callsTo('raise')).to.have.length(0)
      expect(second.callsTo('raise')).to.have.length(1)
    })

    it('frees the slot on unregister, so mutations reject as unavailable', async () => {
      registry.register('plugin-a', fakeProvider())
      registry.unregister('plugin-a')

      const error = await rejection(api.raise(RAISE))

      expect(isAlertsError(error, 'ALERTS_PROVIDER_UNAVAILABLE')).to.be.true
      expect(registry.status().provider).to.equal(null)
    })

    it('ignores an unregister from a plugin that does not hold the slot', async () => {
      const provider = fakeProvider()
      registry.register('plugin-a', provider)
      registry.unregister('plugin-b')

      await api.raise(RAISE)
      expect(provider.callsTo('raise')).to.have.length(1)
    })

    it('refuses an object that is not an alerts provider', () => {
      const notAProvider = { raise: () => undefined }
      expect(() =>
        registry.register('plugin-a', notAProvider as never)
      ).to.throw('Invalid alerts provider')
      expect(registry.status().provider).to.equal(null)
    })

    it('tells provider-change listeners about register, replace and unregister', () => {
      const changes: (string | null)[] = []
      registry.onProviderChange((pluginId) => {
        changes.push(pluginId)
      })

      registry.register('plugin-a', fakeProvider())
      registry.register('plugin-a', fakeProvider())
      registry.unregister('plugin-a')

      expect(changes).to.deep.equal(['plugin-a', 'plugin-a', null])
    })
  })

  describe('without a provider', () => {
    it('rejects every mutation as unavailable', async () => {
      const mutations: [string, () => Promise<unknown>][] = [
        ['raise', () => api.raise(RAISE)],
        ['acknowledge', () => api.acknowledge('alert-1')],
        ['silence', () => api.silence('alert-1')],
        ['silenceAll', () => api.silenceAll()],
        ['escalate', () => api.escalate('alert-1', 'emergency')],
        ['clearCondition', () => api.clearCondition('alert-1')]
      ]
      for (const [name, call] of mutations) {
        const error = await rejection(call())
        expect(isAlertsError(error, 'ALERTS_PROVIDER_UNAVAILABLE'), name).to.be
          .true
      }
    })

    it('refuses every read as unavailable rather than reporting no alerts', async () => {
      const reads: [string, () => unknown][] = [
        ['list', () => api.list()],
        ['get', () => api.get('alert-1')],
        ['getByPath', () => api.getByPath(RAISE.path)]
      ]
      for (const [name, read] of reads) {
        expect(isAlertsError(thrown(read), 'ALERTS_PROVIDER_UNAVAILABLE'), name)
          .to.be.true
      }
      const error = await rejection(api.history())
      expect(isAlertsError(error, 'ALERTS_PROVIDER_UNAVAILABLE'), 'history').to
        .be.true
    })

    it('reads again once a provider registers', () => {
      registry.register('plugin-a', fakeProvider())

      expect(api.list()).to.have.lengthOf(1)
    })

    it('validates a read before reporting the provider missing', () => {
      const error = thrown(() => api.get(''))
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
    })
  })

  describe('provider availability event', () => {
    const event = (provider: string | null): ServerEvent => ({
      type: 'ALERTSPROVIDER',
      data: { provider }
    })

    it('announces an empty slot when the registry starts', () => {
      expect(serverEvents).to.deep.equal([event(null)])
    })

    const settle = () => new Promise((resolve) => setImmediate(resolve))

    it('announces the plugin that registers and the slot emptying', async () => {
      registry.register('plugin-a', fakeProvider())
      await settle()
      registry.unregister('plugin-a')

      expect(serverEvents).to.deep.equal([
        event(null),
        event('plugin-a'),
        event(null)
      ])
    })

    it('announces again when the holder replaces its provider', async () => {
      registry.register('plugin-a', fakeProvider())
      await settle()
      registry.register('plugin-a', fakeProvider())
      await settle()

      expect(serverEvents.slice(1)).to.deep.equal([
        event('plugin-a'),
        event('plugin-a')
      ])
    })

    it('stays silent when the slot does not change hands', async () => {
      registry.register('plugin-a', fakeProvider())
      expect(() => registry.register('plugin-b', fakeProvider())).to.throw()
      registry.unregister('plugin-b')
      await settle()

      expect(serverEvents.slice(1)).to.deep.equal([event('plugin-a')])
    })

    // A plugin raising from its listener would otherwise reach a provider
    // whose registerAlertsProvider call has not returned, and which so
    // cannot publish yet.
    it('announces a provider only after its registration returns', async () => {
      registry.register('plugin-a', fakeProvider())
      const announcedDuringRegister = serverEvents.length > 1
      await settle()

      expect(announcedDuringRegister).to.equal(false)
      expect(serverEvents.slice(1)).to.deep.equal([event('plugin-a')])
    })

    it('announces a provider once its handover is done', async () => {
      let finish = (): void => {}
      registry.onProviderChange(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve
          })
      )

      registry.register('plugin-a', fakeProvider())
      await settle()
      const announcedEarly = serverEvents.length > 1
      finish()
      await settle()

      expect(announcedEarly).to.equal(false)
      expect(serverEvents.slice(1)).to.deep.equal([event('plugin-a')])
    })

    it('does not announce a provider that left before its handover was done', async () => {
      registry.register('plugin-a', fakeProvider())
      registry.unregister('plugin-a')
      await settle()

      expect(serverEvents).to.deep.equal([event(null), event(null)])
    })
  })

  describe('facade', () => {
    let provider: ReturnType<typeof fakeProvider>

    beforeEach(() => {
      provider = fakeProvider()
      registry.register('plugin-a', provider)
    })

    it('carries the actor on every mutation', async () => {
      await api.acknowledge('alert-1', { occurrence: 2 })
      await api.silence('alert-1', 30)
      await api.silenceAll()
      await api.escalate('alert-1', 'emergency')
      await api.clearCondition('alert-1')

      expect(provider.callsTo('acknowledge')[0].args).to.deep.equal([
        'alert-1',
        { occurrence: 2 },
        ACTOR_A
      ])
      expect(provider.callsTo('silence')[0].args).to.deep.equal([
        'alert-1',
        30,
        ACTOR_A
      ])
      expect(provider.callsTo('silenceAll')[0].args).to.deep.equal([ACTOR_A])
      expect(provider.callsTo('escalate')[0].args).to.deep.equal([
        'alert-1',
        'emergency',
        ACTOR_A
      ])
      expect(provider.callsTo('clearCondition')[0].args).to.deep.equal([
        'alert-1',
        ACTOR_A
      ])
    })

    it('acknowledges with empty options when none are given', async () => {
      await api.acknowledge('alert-1')
      expect(provider.callsTo('acknowledge')[0].args).to.deep.equal([
        'alert-1',
        {},
        ACTOR_A
      ])
    })

    it('silences for the default duration when none is given', async () => {
      await api.silence('alert-1')
      expect(provider.callsTo('silence')[0].args).to.deep.equal([
        'alert-1',
        undefined,
        ACTOR_A
      ])
    })

    it('reads the actor at call time', async () => {
      let pluginId = 'early'
      const lateApi = registry.api(() => ({
        $source: pluginId as SourceRef,
        userId: pluginId
      }))
      pluginId = 'plugin-late'

      await lateApi.silenceAll()

      expect(provider.callsTo('silenceAll')[0].args).to.deep.equal([
        { $source: 'plugin-late', userId: 'plugin-late' }
      ])
    })

    it('looks up by path under the canonical self context however self is named', () => {
      api.getByPath(RAISE.path, VESSELS_SELF)
      api.getByPath(RAISE.path, SELF)
      api.getByPath(RAISE.path)
      api.getByPath(RAISE.path, OTHER)

      expect(
        provider.callsTo('getByPath').map((call) => call.args)
      ).to.deep.equal([
        [RAISE.path, SELF],
        [RAISE.path, SELF],
        [RAISE.path, SELF],
        [RAISE.path, OTHER]
      ])
    })

    it('raises for vessels.self under the canonical self context', async () => {
      await api.raise({ ...RAISE, context: 'vessels.self' })
      await api.raise({ ...RAISE, context: OTHER })

      expect(
        provider.callsTo('raise').map((call) => call.args[0])
      ).to.deep.equal([
        { ...RAISE, context: SELF },
        { ...RAISE, context: OTHER }
      ])
    })

    it('passes list, get and history through', async () => {
      expect(api.list({ state: 'unacknowledged' })).to.have.length(1)
      expect(api.get('alert-1')).to.deep.equal(alertFixture())
      await api.history({ limit: 10 })

      expect(provider.callsTo('list')[0].args).to.deep.equal([
        { state: 'unacknowledged' }
      ])
      expect(provider.callsTo('get')[0].args).to.deep.equal(['alert-1'])
      expect(provider.callsTo('history')[0].args).to.deep.equal([{ limit: 10 }])
    })

    it('normalizes history instants to UTC and its context to self', async () => {
      await api.history({
        from: '2026-02-28T00:00:00+02:00',
        context: 'vessels.self'
      })

      expect(provider.callsTo('history')[0].args).to.deep.equal([
        { from: '2026-02-27T22:00:00Z', context: SELF }
      ])
    })
  })

  describe('validation', () => {
    let provider: ReturnType<typeof fakeProvider>

    beforeEach(() => {
      provider = fakeProvider()
      registry.register('plugin-a', provider)
    })

    async function raiseRefusal(request: unknown): Promise<unknown> {
      return rejection(api.raise(request as typeof RAISE))
    }

    it('refuses a raise that fails the schema, naming the field', async () => {
      const error = await raiseRefusal({ ...RAISE, message: '' })

      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
      expect((error as Error).message).to.contain('/message')
      expect(provider.callsTo('raise')).to.have.length(0)
    })

    it('refuses an unknown priority', async () => {
      const error = await raiseRefusal({ ...RAISE, priority: 'urgent' })
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
    })

    it('refuses a path segment that reaches a prototype', async () => {
      const error = await raiseRefusal({ ...RAISE, path: 'a.__proto__.b' })
      expect(isAlertsError(error, 'INVALID_ALERT_PATH')).to.be.true
      expect(provider.callsTo('raise')).to.have.length(0)
    })

    it('refuses data over the byte bound', async () => {
      const error = await raiseRefusal({
        ...RAISE,
        data: { note: '€'.repeat(4096) }
      })
      expect(isAlertsError(error, 'INVALID_ALERT_DESCRIPTION')).to.be.true
    })

    it('refuses a non-positive silence duration', async () => {
      const error = await rejection(api.silence('alert-1', 0))
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
      expect(provider.callsTo('silence')).to.have.length(0)
    })

    it('refuses an escalation to an unknown priority', async () => {
      const error = await rejection(
        api.escalate('alert-1', 'urgent' as 'alarm')
      )
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
    })

    it('refuses an acknowledgment of a non-integer occurrence', async () => {
      const error = await rejection(
        api.acknowledge('alert-1', { occurrence: 1.5 })
      )
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
    })

    it('refuses an empty alert id', async () => {
      const error = await rejection(api.clearCondition(''))
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
    })

    it('refuses a history instant without an offset', async () => {
      const error = await rejection(api.history({ to: '2026-01-01T00:00:00' }))
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
      expect(provider.callsTo('history')).to.have.length(0)
    })

    it('throws on a malformed read synchronously', () => {
      expect(
        isAlertsError(
          thrown(() => api.list({ state: 'gone' as 'normal' })),
          'INVALID_ALERT_REQUEST'
        )
      ).to.be.true
      expect(
        isAlertsError(
          thrown(() => api.getByPath('not a path' as Path)),
          'INVALID_ALERT_REQUEST'
        )
      ).to.be.true
      expect(
        isAlertsError(
          thrown(() => api.getByPath(RAISE.path, 'c'.repeat(256) as Context)),
          'INVALID_ALERT_REQUEST'
        )
      ).to.be.true
    })

    it('validates before reporting the provider missing', async () => {
      registry.unregister('plugin-a')
      const error = await raiseRefusal({ ...RAISE, message: '' })
      expect(isAlertsError(error, 'INVALID_ALERT_REQUEST')).to.be.true
    })
  })

  describe('provider updates', () => {
    it('forwards updates from the holder to listeners', () => {
      const seen: string[] = []
      registry.onUpdate((alert) => seen.push(alert.id))
      registry.register('plugin-a', fakeProvider())

      registry.providerUpdate('plugin-a', alertFixture({ id: 'x' }))

      expect(seen).to.deep.equal(['x'])
    })

    it('refuses updates from a plugin that is not the provider', () => {
      const seen: string[] = []
      registry.onUpdate((alert) => seen.push(alert.id))
      registry.register('plugin-a', fakeProvider())

      expect(() =>
        registry.providerUpdate('plugin-b', alertFixture())
      ).to.throw('plugin-b is not the registered alerts provider')
      expect(seen).to.deep.equal([])
    })

    it('stops calling a listener once it unsubscribes', () => {
      const seen: string[] = []
      const unsubscribe = registry.onUpdate((alert) => seen.push(alert.id))
      registry.register('plugin-a', fakeProvider())
      unsubscribe()

      registry.providerUpdate('plugin-a', alertFixture())

      expect(seen).to.deep.equal([])
    })
  })

  describe('status', () => {
    it('reports no provider and nothing dropped at first', () => {
      expect(registry.status()).to.deep.equal({
        provider: null,
        droppedWhileUnavailable: 0
      })
    })

    it('reports the provider, its store and the drops', () => {
      registry.register('plugin-a', fakeProvider({ degraded: true }))
      registry.countDroppedWhileUnavailable()
      registry.countDroppedWhileUnavailable()

      expect(registry.status()).to.deep.equal({
        provider: 'plugin-a',
        store: { degraded: true },
        droppedWhileUnavailable: 2
      })
    })
  })

  describe('no-provider notification', () => {
    it('raises a warning once the grace expires with no provider', async () => {
      expect(notifications).to.deep.equal([])
      await delay(PAST_GRACE_MS)

      expect(notifications).to.have.length(1)
      expect(notifications[0]).to.include({
        path: ALERTS_PROVIDER_NOTIFICATION_PATH,
        state: 'warn'
      })
      expect(notifications[0].message).to.contain(
        'No alerts provider is registered'
      )
    })

    it('clears to normal when a provider registers', async () => {
      await delay(PAST_GRACE_MS)
      registry.register('plugin-a', fakeProvider())

      expect(notifications.map((n) => n.state)).to.deep.equal([
        'warn',
        'normal'
      ])
      expect(notifications[1].path).to.equal(ALERTS_PROVIDER_NOTIFICATION_PATH)
    })

    it('stays silent when a provider registers within the grace', async () => {
      registry.register('plugin-a', fakeProvider())
      await delay(PAST_GRACE_MS)

      expect(notifications).to.deep.equal([])
    })

    it('raises again when the provider leaves and the grace expires', async () => {
      registry.register('plugin-a', fakeProvider())
      registry.unregister('plugin-a')
      expect(notifications).to.deep.equal([])

      await delay(PAST_GRACE_MS)

      expect(notifications.map((n) => n.state)).to.deep.equal(['warn'])
    })

    it('stays silent when the provider comes back within the grace', async () => {
      registry.register('plugin-a', fakeProvider())
      registry.unregister('plugin-a')
      registry.register('plugin-a', fakeProvider())
      await delay(PAST_GRACE_MS)

      expect(notifications).to.deep.equal([])
    })

    it('raises nothing after stop', async () => {
      registry.stop()
      await delay(PAST_GRACE_MS)

      expect(notifications).to.deep.equal([])
    })
  })
})
