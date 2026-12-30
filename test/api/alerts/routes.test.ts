import { expect } from 'chai'
import {
  AlertLimitReachedError,
  AlertNotFoundError,
  AlertOccurrenceMismatchError,
  InvalidEscalationError,
  InvalidHistoryCursorError,
  type Alert,
  type AlertActor,
  type Context,
  type SourceRef
} from '@signalk/server-api'
import { initAlertsRoutes } from '../../../src/api/alerts'
import {
  ALERTS_API_SOURCE,
  AlertsApiRegistry
} from '../../../src/api/alerts/registry'
import {
  callRoute,
  FakeRouter,
  type CallOptions,
  type Reply
} from './helpers/fakeRouter'
import {
  alertFixture,
  fakeProvider,
  type FakeProvider
} from './helpers/fakeProvider'

const API = '/signalk/v2/api/alerts'
const SELF = 'vessels.urn:mrn:signalk:uuid:test-self' as Context
const PROVIDER_ID = 'alerts-provider'
/** Long enough never to expire within a test. */
const GRACE_MS = 60_000

const REST_ACTOR: AlertActor = { $source: ALERTS_API_SOURCE as SourceRef }
const SKIPPER_ACTOR: AlertActor = {
  $source: ALERTS_API_SOURCE as SourceRef,
  userId: 'skipper'
}

const RAISE = {
  path: 'propulsion.port.oilPressureLow',
  priority: 'alarm',
  message: 'Oil pressure low'
}

const EVERY_ROUTE_BUT_STATUS: Array<[string, CallOptions]> = [
  [`GET ${API}`, {}],
  [`POST ${API}`, { body: RAISE }],
  [`GET ${API}/history`, {}],
  [`POST ${API}/silence-all`, {}],
  [`GET ${API}/:id`, { params: { id: 'alert-1' } }],
  [`POST ${API}/:id/acknowledge`, { params: { id: 'alert-1' } }],
  [`POST ${API}/:id/silence`, { params: { id: 'alert-1' } }],
  [
    `POST ${API}/:id/escalate`,
    { params: { id: 'alert-1' }, body: { priority: 'emergency' } }
  ],
  [
    `PUT ${API}/:id/condition`,
    { params: { id: 'alert-1' }, body: { active: false } }
  ]
]

describe('alerts REST routes', () => {
  let router: FakeRouter
  let registry: AlertsApiRegistry
  let provider: FakeProvider

  const call = (route: string, options: CallOptions = {}): Promise<Reply> =>
    callRoute(router, route, options)

  /** Register `overrides` over a recording fake as the provider. */
  function useProvider(overrides: Partial<FakeProvider> = {}): void {
    provider = Object.assign(fakeProvider({ degraded: false }), overrides)
    registry.register(PROVIDER_ID, provider)
  }

  async function expectRejected(
    route: string,
    options: CallOptions,
    status: number
  ): Promise<Reply> {
    const reply = await call(route, options)
    expect(reply.status, JSON.stringify(options)).to.equal(status)
    expect(reply.body.state).to.equal('FAILED')
    expect(reply.body.statusCode).to.equal(status)
    return reply
  }

  beforeEach(() => {
    router = new FakeRouter()
    registry = new AlertsApiRegistry(
      { selfContext: SELF, handleMessage: () => {}, emit: () => true },
      GRACE_MS
    )
    initAlertsRoutes(router.asRouter(), registry)
  })

  afterEach(() => {
    registry.stop()
  })

  it('registers every route of the alerts surface', () => {
    expect(Array.from(router.routes.keys()).sort()).to.deep.equal(
      [
        `GET ${API}`,
        `GET ${API}/history`,
        `GET ${API}/status`,
        `GET ${API}/:id`,
        `POST ${API}`,
        `POST ${API}/silence-all`,
        `POST ${API}/:id/acknowledge`,
        `POST ${API}/:id/escalate`,
        `POST ${API}/:id/silence`,
        `PUT ${API}/:id/condition`
      ].sort()
    )
  })

  describe('without a provider', () => {
    it('answers 503 naming the missing provider on every route but status', async () => {
      for (const [route, options] of EVERY_ROUTE_BUT_STATUS) {
        const reply = await call(route, options)
        expect(reply.status, route).to.equal(503)
        expect(reply.body.message, route).to.include('alerts provider')
      }
    })

    it('still reports status, with no provider', async () => {
      registry.countDroppedWhileUnavailable()

      const reply = await call(`GET ${API}/status`)

      expect(reply.status).to.equal(200)
      expect(reply.body).to.deep.equal({
        provider: null,
        droppedWhileUnavailable: 1
      })
    })

    it('answers 503 again once the provider leaves', async () => {
      useProvider()
      expect((await call(`GET ${API}`)).status).to.equal(200)

      registry.unregister(PROVIDER_ID)

      expect((await call(`GET ${API}`)).status).to.equal(503)
    })
  })

  describe('status', () => {
    it('names the provider and its store health', async () => {
      useProvider()

      const reply = await call(`GET ${API}/status`)

      expect(reply.body).to.deep.equal({
        provider: PROVIDER_ID,
        store: { degraded: false },
        droppedWhileUnavailable: 0
      })
    })
  })

  describe('raise', () => {
    beforeEach(() => useProvider())

    it("answers 201 with the provider's alert", async () => {
      const reply = await call(`POST ${API}`, { body: RAISE })

      expect(reply.status).to.equal(201)
      expect(reply.body).to.deep.equal(alertFixture())
    })

    it('hands the provider a normalized request and the REST actor', async () => {
      await call(`POST ${API}`, {
        body: { ...RAISE, context: 'vessels.self' },
        skPrincipal: { identifier: 'skipper' }
      })

      expect(provider.callsTo('raise')[0].args).to.deep.equal([
        { ...RAISE, context: SELF },
        SKIPPER_ACTOR
      ])
    })

    it('names no user for an unauthenticated request', async () => {
      await call(`POST ${API}`, { body: RAISE })

      expect(provider.callsTo('raise')[0].args[1]).to.deep.equal(REST_ACTOR)
    })

    it('rejects a body that is missing or misuses a field, before the provider', async () => {
      const bad: Array<Record<string, unknown>> = [
        { path: undefined },
        { path: '' },
        { path: 42 },
        { path: 'a..b' },
        { path: 'a.__proto__.b' },
        { path: 'a'.repeat(300) },
        { priority: undefined },
        { priority: 'urgent' },
        { message: undefined },
        { message: '' },
        { message: 'x'.repeat(1001) },
        { group: 'g'.repeat(101) },
        { context: 'c'.repeat(256) },
        { references: 'not-an-array' },
        { references: [42] },
        { references: Array.from({ length: 51 }, () => 'a.b') },
        { latching: 'yes' },
        { data: { blob: 'x'.repeat(4097) } }
      ]

      for (const fields of bad) {
        await expectRejected(
          `POST ${API}`,
          { body: { ...RAISE, ...fields } },
          400
        )
      }
      expect(provider.callsTo('raise')).to.have.lengthOf(0)
    })

    it('names the offending field', async () => {
      const reply = await call(`POST ${API}`, {
        body: { ...RAISE, priority: 'urgent' }
      })

      expect(reply.body.message).to.include('/priority')
    })

    it('rejects a request with no body', async () => {
      await expectRejected(`POST ${API}`, {}, 400)
    })
  })

  describe('list', () => {
    it('returns the alerts in the order an operator reads them', async () => {
      const at = (second: number) =>
        `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`
      useProvider({
        list: () => [
          alertFixture({
            id: 'older',
            priority: 'alarm',
            stateChangedAt: at(1)
          }),
          alertFixture({
            id: 'acked',
            priority: 'alarm',
            state: 'acknowledged',
            stateChangedAt: at(5)
          }),
          alertFixture({
            id: 'warning',
            priority: 'warning',
            stateChangedAt: at(9)
          }),
          alertFixture({
            id: 'newer',
            priority: 'alarm',
            stateChangedAt: at(3)
          }),
          alertFixture({
            id: 'emergency',
            priority: 'emergency',
            state: 'acknowledged',
            stateChangedAt: at(0)
          })
        ]
      })

      const reply = await call(`GET ${API}`)

      expect((reply.body as Alert[]).map((a) => a.id)).to.deep.equal([
        'emergency',
        'newer',
        'older',
        'warning',
        'acked'
      ])
    })

    it('turns query strings into the filter the provider expects', async () => {
      useProvider()

      await call(`GET ${API}`, {
        query: { state: 'acknowledged', stale: 'true', group: 'engine' }
      })
      await call(`GET ${API}`, {
        query: { priority: ['alarm', 'warning'], stale: 'false' }
      })

      expect(provider.callsTo('list').map((c) => c.args[0])).to.deep.equal([
        { state: 'acknowledged', group: 'engine', stale: true },
        { priority: ['alarm', 'warning'], stale: false }
      ])
    })

    it('rejects a filter value it does not know, or a repeated group', async () => {
      useProvider()

      for (const query of [
        { state: 'asleep' },
        { priority: ['alarm', 'urgent'] },
        { stale: 'maybe' },
        { group: ['engine', 'tanks'] }
      ]) {
        await expectRejected(`GET ${API}`, { query }, 400)
      }
      expect(provider.callsTo('list')).to.have.lengthOf(0)
    })
  })

  describe('single alert', () => {
    it('returns the alert', async () => {
      useProvider()

      const reply = await call(`GET ${API}/:id`, { params: { id: 'alert-1' } })

      expect(reply.status).to.equal(200)
      expect(reply.body.id).to.equal('alert-1')
    })

    it('404s an id the provider does not hold', async () => {
      useProvider({ get: () => null })

      await expectRejected(`GET ${API}/:id`, { params: { id: 'nope' } }, 404)
    })
  })

  describe('acknowledge', () => {
    beforeEach(() => useProvider())

    it('passes the expected occurrence and the actor through', async () => {
      const reply = await call(`POST ${API}/:id/acknowledge`, {
        params: { id: 'alert-1' },
        body: { occurrence: 2 },
        skPrincipal: { identifier: 'skipper' }
      })

      expect(reply.status).to.equal(200)
      expect(provider.callsTo('acknowledge')[0].args).to.deep.equal([
        'alert-1',
        { occurrence: 2 },
        SKIPPER_ACTOR
      ])
    })

    it('acknowledges the current occurrence when the body names none', async () => {
      await call(`POST ${API}/:id/acknowledge`, { params: { id: 'alert-1' } })

      expect(provider.callsTo('acknowledge')[0].args[1]).to.deep.equal({})
    })

    it('rejects an occurrence that is not a positive integer', async () => {
      for (const occurrence of ['2', 0, 1.5]) {
        await expectRejected(
          `POST ${API}/:id/acknowledge`,
          { params: { id: 'alert-1' }, body: { occurrence } },
          400
        )
      }
    })

    it('answers 409 when the alert moved on to a newer occurrence', async () => {
      useProvider({
        acknowledge: async () => {
          throw new AlertOccurrenceMismatchError('alert-1', 1, 2)
        }
      })

      const reply = await expectRejected(
        `POST ${API}/:id/acknowledge`,
        { params: { id: 'alert-1' }, body: { occurrence: 1 } },
        409
      )
      expect(reply.body.message).to.include('occurrence 2')
    })
  })

  describe('silence', () => {
    beforeEach(() => useProvider())

    it('passes the duration in seconds, or none', async () => {
      await call(`POST ${API}/:id/silence`, {
        params: { id: 'alert-1' },
        body: { duration: 30 }
      })
      await call(`POST ${API}/:id/silence`, { params: { id: 'alert-1' } })

      expect(provider.callsTo('silence').map((c) => c.args)).to.deep.equal([
        ['alert-1', 30, REST_ACTOR],
        ['alert-1', undefined, REST_ACTOR]
      ])
    })

    it('rejects a duration that is not a positive number', async () => {
      for (const duration of [-1, 0, '30']) {
        await expectRejected(
          `POST ${API}/:id/silence`,
          { params: { id: 'alert-1' }, body: { duration } },
          400
        )
      }
    })
  })

  describe('silence-all', () => {
    it('silences through the provider as the REST actor', async () => {
      useProvider()

      const reply = await call(`POST ${API}/silence-all`)

      expect(reply.status).to.equal(200)
      expect(provider.callsTo('silenceAll')[0].args).to.deep.equal([REST_ACTOR])
    })
  })

  describe('escalate', () => {
    it('passes the priority and the actor', async () => {
      useProvider()

      await call(`POST ${API}/:id/escalate`, {
        params: { id: 'alert-1' },
        body: { priority: 'emergency' }
      })

      expect(provider.callsTo('escalate')[0].args).to.deep.equal([
        'alert-1',
        'emergency',
        REST_ACTOR
      ])
    })

    it('rejects an unknown priority with the schema error', async () => {
      useProvider()

      const reply = await expectRejected(
        `POST ${API}/:id/escalate`,
        { params: { id: 'alert-1' }, body: { priority: 'urgent' } },
        400
      )
      expect(reply.body.message).to.include('/priority')
    })

    it('answers 400 for a priority that is not higher', async () => {
      useProvider({
        escalate: async () => {
          throw new InvalidEscalationError('alarm', 'warning')
        }
      })

      await expectRejected(
        `POST ${API}/:id/escalate`,
        { params: { id: 'alert-1' }, body: { priority: 'warning' } },
        400
      )
    })
  })

  describe('condition', () => {
    beforeEach(() => useProvider())

    it('clears the condition as the REST actor', async () => {
      const reply = await call(`PUT ${API}/:id/condition`, {
        params: { id: 'alert-1' },
        body: { active: false }
      })

      expect(reply.status).to.equal(200)
      expect(provider.callsTo('clearCondition')[0].args).to.deep.equal([
        'alert-1',
        REST_ACTOR
      ])
    })

    it('reports the current state for an active condition', async () => {
      const reply = await call(`PUT ${API}/:id/condition`, {
        params: { id: 'alert-1' },
        body: { active: true }
      })

      expect(reply.body).to.deep.equal({
        alert: alertFixture(),
        cleared: false,
        previousState: 'unacknowledged'
      })
      expect(provider.callsTo('clearCondition')).to.have.lengthOf(0)
    })

    it('404s an active condition on an alert the provider does not hold', async () => {
      useProvider({ get: () => null })

      await expectRejected(
        `PUT ${API}/:id/condition`,
        { params: { id: 'nope' }, body: { active: true } },
        404
      )
    })

    it('rejects a body that is not a boolean', async () => {
      await expectRejected(
        `PUT ${API}/:id/condition`,
        { params: { id: 'alert-1' }, body: { active: 'no' } },
        400
      )
    })
  })

  describe('history', () => {
    beforeEach(() => useProvider())

    it('turns query strings into the query the provider expects', async () => {
      await call(`GET ${API}/history`, {
        query: {
          limit: '10',
          from: '2026-02-28T00:00:00+02:00',
          eventType: ['raise', 'clear'],
          context: 'vessels.self',
          before: 'cursor'
        }
      })

      expect(provider.callsTo('history')[0].args[0]).to.deep.equal({
        limit: 10,
        from: '2026-02-27T22:00:00Z',
        eventType: ['raise', 'clear'],
        context: SELF,
        before: 'cursor'
      })
    })

    it('rejects paging and date parameters it cannot use', async () => {
      for (const query of [
        { limit: 'ten' },
        { limit: '-1' },
        { before: ['one', 'two'] },
        { from: 'yesterday' },
        { from: '2026-02-30T00:00:00Z' },
        { to: '2026-02-28' },
        { eventType: 'exploded' },
        { context: 'c'.repeat(256) }
      ]) {
        await expectRejected(`GET ${API}/history`, { query }, 400)
      }
      expect(provider.callsTo('history')).to.have.lengthOf(0)
    })

    it('answers 400 for a cursor the provider did not issue', async () => {
      useProvider({
        history: async () => {
          throw new InvalidHistoryCursorError()
        }
      })

      await expectRejected(
        `GET ${API}/history`,
        { query: { before: 'not a cursor' } },
        400
      )
    })
  })

  describe('error mapping', () => {
    it('maps a full active set to 409', async () => {
      useProvider({
        raise: async () => {
          throw new AlertLimitReachedError(1000)
        }
      })

      const reply = await expectRejected(`POST ${API}`, { body: RAISE }, 409)
      expect(reply.body.message).to.include('limit')
    })

    it('maps a missing alert to 404 on every lifecycle route', async () => {
      const notFound = async (id: string): Promise<never> => {
        throw new AlertNotFoundError(id)
      }
      useProvider({
        acknowledge: notFound,
        silence: notFound,
        escalate: notFound,
        clearCondition: notFound
      })

      for (const [route, options] of EVERY_ROUTE_BUT_STATUS.filter(([r]) =>
        r.includes('/:id/')
      )) {
        await expectRejected(route, options, 404)
      }
    })

    it('maps an error from another copy of server-api by its code', async () => {
      useProvider({
        acknowledge: async () => {
          throw { code: 'ALERT_NOT_FOUND', message: 'Alert not found: x' }
        }
      })

      await expectRejected(
        `POST ${API}/:id/acknowledge`,
        { params: { id: 'x' } },
        404
      )
    })

    it('answers 500 without detail for an unexpected error, and logs it', async () => {
      useProvider({
        silenceAll: async () => {
          throw new Error('database exploded')
        }
      })
      const logged: unknown[][] = []
      const original = console.error
      console.error = (...args: unknown[]) => {
        logged.push(args)
      }
      let reply: Reply
      try {
        reply = await call(`POST ${API}/silence-all`)
      } finally {
        console.error = original
      }

      expect(reply.status).to.equal(500)
      expect(reply.body.message).to.not.include('exploded')
      expect(String(logged[0]?.[1])).to.include('exploded')
    })
  })
})
