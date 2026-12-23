import assert from 'node:assert/strict'
import { mock } from 'node:test'
import type {
  Context,
  Delta,
  Path,
  SourceRef,
  Timestamp,
  SubscribeMessage,
  SubscriptionOptions
} from '@signalk/server-api'
import type { ContextMatcher, SignalKServer } from '../src/types'
import { StreamBundle } from '../src/streambundle'
import DeltaCache from '../src/deltacache'
import SubscriptionManager from '../src/subscriptionmanager'

describe('Subscription bootstrap by context', () => {
  let bundle: StreamBundle
  let cache: DeltaCache
  let manager: SubscriptionManager
  let comparisons: number
  let unsubscribes: Array<() => void>
  let readableByUser: (delta: Delta) => boolean
  const selfContext = 'vessels.self-id' as Context
  const skPath = 'navigation.speedOverGround' as Path

  const dispatch = (context: Context, value: number, path = skPath) => {
    const delta: Delta = {
      context,
      updates: [
        {
          $source: 'test' as SourceRef,
          timestamp: new Date().toISOString() as Timestamp,
          values: [{ path, value }]
        }
      ]
    }
    cache.ingestDelta(delta)
    bundle.pushDelta(delta)
  }
  const subscribe = (
    context: SubscribeMessage['context'],
    row: SubscriptionOptions = { path: skPath }
  ) => {
    const received: Delta[] = []
    manager.subscribe(
      { context, subscribe: [row] },
      unsubscribes,
      (error) => {
        throw error
      },
      (delta) => received.push(delta)
    )
    return received
  }

  beforeEach(() => {
    readableByUser = () => true
    bundle = new StreamBundle('self-id')
    const app = {
      selfContext,
      streambundle: bundle,
      config: {},
      signalk: { root: {} },
      securityStrategy: {
        filterReadDelta: (_user: unknown, delta: Delta) => readableByUser(delta)
      },
      emit: () => undefined
    }
    mock.timers.enable({ apis: ['setInterval'] })
    try {
      cache = new DeltaCache(app as unknown as SignalKServer, bundle)
    } finally {
      mock.timers.reset()
    }
    manager = new SubscriptionManager({ ...app, deltaCache: cache })
    const original = cache.getMatchingContexts.bind(cache)
    cache.getMatchingContexts = (filter: ContextMatcher) =>
      original(
        Object.assign((delta: Parameters<ContextMatcher>[0]) => {
          comparisons++
          return filter(delta)
        }, filter)
      )
    unsubscribes = []
    for (let i = 0; i < 1000; i++) dispatch(`vessels.target-${i}` as Context, i)
    dispatch(selfContext, 123)
    comparisons = 0
  })
  afterEach(() => unsubscribes.forEach((unsubscribe) => unsubscribe()))

  it('finds a literal target without comparing unrelated cached vessels', () => {
    const received = subscribe('vessels.target-999' as Context)
    assert.deepEqual(
      received.map((d) => d.context),
      ['vessels.target-999']
    )
    assert.equal(comparisons, 0)
    dispatch('vessels.target-1' as Context, 5)
    dispatch('vessels.target-999' as Context, 6)
    assert.equal(received.length, 2)
  })
  it('returns no cached data for missing and prototype-named targets', () => {
    for (const context of [
      'vessels.absent',
      'vessels.constructor',
      '__proto__.target'
    ])
      assert.equal(subscribe(context as Context).length, 0)
  })
  it('still handles wildcard, self and unconstrained subscriptions', () => {
    assert.equal(subscribe('vessels.target-99*' as Context).length, 11)
    assert.deepEqual(
      subscribe('self' as Context).map((d) => d.context),
      [selfContext]
    )
    assert.deepEqual(
      subscribe('vessels.self' as Context).map((d) => d.context),
      [selfContext]
    )
    assert.equal(subscribe('*' as Context).length, 1001)
  })
  it('finds a target added after a subscription was created', () => {
    const received = subscribe('vessels.new-target' as Context)
    assert.equal(received.length, 0)
    dispatch('vessels.new-target' as Context, 1)
    assert.equal(received.length, 1)
    assert.equal(subscribe('vessels.new-target' as Context).length, 1)
  })

  describe('for contexts with more than two parts', () => {
    const station = (mmsi: string) =>
      `shore.basestations.urn:mrn:imo:mmsi:${mmsi}` as Context
    const first = station('003669999')
    const second = station('003660001')
    const contextsOf = (deltas: Delta[]) => deltas.map((d) => d.context).sort()

    beforeEach(() => {
      dispatch(first, 1)
      dispatch(second, 2)
    })

    it('delivers cached values to a wildcard subscription at once', () => {
      const received = subscribe('shore.basestations.*' as Context, {
        path: '*' as Path,
        period: 60000
      })
      assert.deepEqual(contextsOf(received), [second, first])
    })
    it('delivers cached values to a literal subscription', () => {
      comparisons = 0
      assert.deepEqual(contextsOf(subscribe(first)), [first])
      assert.equal(comparisons, 0)
    })
    it('includes them in an unconstrained subscription', () => {
      assert.equal(subscribe('*' as Context).length, 1003)
    })
    it('leaves them out of subscriptions to other contexts', () => {
      assert.equal(subscribe('vessels.*' as Context).length, 1001)
      assert.equal(subscribe('atons.*' as Context).length, 0)
      assert.equal(subscribe('shore.basestations' as Context).length, 0)
    })
    it('omits those the user may not read', () => {
      readableByUser = (delta) => delta.context !== second
      assert.deepEqual(
        contextsOf(subscribe('shore.basestations.*' as Context)),
        [first]
      )
    })
    it('omits pruned ones', () => {
      cache.pruneContexts(-1)
      assert.equal(subscribe('shore.basestations.*' as Context).length, 0)
      assert.equal(subscribe(first).length, 0)
    })
    it('does not bring back values from before the pruning', () => {
      const newPath = 'navigation.courseOverGroundTrue' as Path
      cache.pruneContexts(-1)
      dispatch(first, 3, newPath)
      const received = subscribe('shore.basestations.*' as Context, {
        path: '*' as Path
      })
      assert.deepEqual(
        received.flatMap((d) =>
          d.updates.flatMap((u) => ('values' in u ? u.values : []))
        ),
        [{ path: newPath, value: 3 }]
      )
    })
    it('keeps the others when one is deleted', () => {
      cache.deleteContext(first)
      assert.deepEqual(
        contextsOf(subscribe('shore.basestations.*' as Context)),
        [second]
      )
    })
  })
  it('prunes a context that has only received metadata', () => {
    const context = 'atons.meta-only' as Context
    cache.ingestDelta({
      context,
      updates: [{ meta: [{ path: skPath, value: { units: 'm/s' } }] }]
    })
    assert.ok(context in cache.lastModifieds)
    cache.pruneContexts(-1)
    assert.ok(!(context in cache.lastModifieds))
    assert.equal(subscribe('*' as Context).length, 0)
  })
})
