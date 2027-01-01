import assert from 'node:assert/strict'
import { mock } from 'node:test'
import * as Bacon from 'baconjs'
import type {
  Context,
  Delta,
  Path,
  SourceRef,
  Timestamp
} from '@signalk/server-api'
import type { SignalKServer } from '../src/types'
import { StreamBundle } from '../src/streambundle'
import DeltaCache from '../src/deltacache'
import SubscriptionManager from '../src/subscriptionmanager'
import { getToPreferredDelta } from '../src/deltaPriority'

describe('Fixed-period subscriptions (#1310)', () => {
  const self = 'vessels.self-id' as Context
  const wind = 'environment.wind.speedTrue' as Path
  const timestamp = '2026-01-01T00:00:00.000Z' as Timestamp
  let bundle: StreamBundle
  let cache: DeltaCache
  let manager: SubscriptionManager
  let unsubscribes: Array<() => void>
  let received: Delta[]
  let canRead: boolean

  function dispatch(
    value: number,
    context = self,
    source = 'sensor.1',
    path = wind
  ) {
    const delta: Delta = {
      context,
      updates: [
        {
          source: undefined,
          $source: source as SourceRef,
          timestamp,
          values: [{ path, value }]
        }
      ]
    }
    cache.ingestDelta(delta)
    bundle.pushUnfilteredDelta(delta)
    bundle.pushDelta(delta)
    return delta
  }

  function subscribe(
    context: Context = self,
    sourcePolicy: 'preferred' | 'all' = 'preferred',
    callback = (delta: Delta): unknown => received.push(delta)
  ) {
    manager.subscribe(
      { context, subscribe: [{ path: wind, policy: 'fixed', period: 1000 }] },
      unsubscribes,
      (error) => {
        throw error
      },
      callback,
      undefined,
      sourcePolicy
    )
  }

  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    bundle = new StreamBundle('self-id')
    canRead = true
    const app = {
      selfContext: self,
      streambundle: bundle,
      config: {},
      signalk: { root: {} },
      securityStrategy: { filterReadDelta: () => canRead },
      buildSubscriptionEngine: (refs: string[]) =>
        getToPreferredDelta({
          excludeIdentities: new Set(refs),
          overrides: {
            [wind]: [
              { sourceRef: 'sensor.1' as SourceRef, timeout: 0 },
              { sourceRef: 'sensor.2' as SourceRef, timeout: 500 }
            ]
          }
        }),
      emit: () => undefined
    }
    cache = new DeltaCache(app as unknown as SignalKServer, bundle)
    manager = new SubscriptionManager({ ...app, deltaCache: cache })
    unsubscribes = []
    received = []
  })

  afterEach(() => {
    unsubscribes.forEach((unsubscribe) => unsubscribe())
    mock.timers.reset()
  })

  it('matches contexts once per fixed tick for paths subscribed together', () => {
    const direction = 'environment.wind.directionTrue' as Path
    const a = dispatch(4)
    const b = dispatch(5, self, 'sensor.1', direction)
    const match = mock.method(cache, 'getMatchingContexts')
    manager.subscribe(
      {
        context: '*' as Context,
        subscribe: [
          { path: 'environment.wind.*' as Path, policy: 'fixed', period: 400 }
        ]
      },
      unsubscribes,
      (error) => {
        throw error
      },
      (delta) => received.push(delta)
    )
    assert.equal(match.mock.callCount(), 1)
    assert.deepEqual(received, [a, b])
    received.length = 0
    mock.timers.tick(200)
    const c = dispatch(6, 'vessels.other' as Context)
    const late = dispatch(
      7,
      self,
      'sensor.1',
      'environment.wind.speedApparent' as Path
    )
    assert.deepEqual(received, [])
    mock.timers.tick(200)
    assert.equal(match.mock.callCount(), 2)
    assert.deepEqual(received, [a, c, b])
    mock.timers.tick(200)
    assert.deepEqual(received, [a, c, b, late])
    assert.equal(match.mock.callCount(), 3)
    manager.unsubscribe(
      { context: '*', unsubscribe: [{ path: '*' }] },
      unsubscribes
    )
    mock.timers.tick(2000)
    assert.equal(match.mock.callCount(), 3)
    assert.equal(received.length, 4)
  })

  it('resends an unchanged reading with its original timestamp', () => {
    subscribe()
    const delta = dispatch(4)
    mock.timers.tick(1000)
    assert.deepEqual(received, [delta])
    mock.timers.tick(1000)
    assert.deepEqual(received, [delta, delta])
    mock.timers.tick(1000)
    assert.deepEqual(received, [delta, delta, delta])
  })

  it('continues sending a reading cached before subscribing', () => {
    const delta = dispatch(4)
    subscribe()
    assert.deepEqual(received, [delta])
    mock.timers.tick(1000)
    assert.deepEqual(received, [delta, delta])
  })

  it('uses the newest reading and honours context and source selection', () => {
    subscribe()
    dispatch(4)
    const latest = dispatch(5, self, 'sensor.2')
    dispatch(99, 'vessels.other' as Context)
    mock.timers.tick(1000)
    assert.deepEqual(received, [latest])
    mock.timers.tick(1000)
    assert.deepEqual(received, [latest, latest])
  })

  it('retains each source and vessel when all sources are requested', () => {
    subscribe('*' as Context, 'all')
    const a = dispatch(4)
    const b = dispatch(5, self, 'sensor.2')
    const c = dispatch(6, 'vessels.other' as Context)
    mock.timers.tick(1000)
    assert.deepEqual(new Set(received), new Set([a, b, c]))
    received.length = 0
    mock.timers.tick(1000)
    assert.deepEqual(new Set(received), new Set([a, b, c]))
  })

  it('does not send before receiving data or after unsubscribe', () => {
    subscribe()
    mock.timers.tick(1000)
    assert.equal(received.length, 0)
    dispatch(4)
    mock.timers.tick(1000)
    assert.equal(received.length, 1)
    manager.unsubscribe(
      { context: '*', unsubscribe: [{ path: '*' }] },
      unsubscribes
    )
    mock.timers.tick(1000)
    dispatch(5)
    mock.timers.tick(1000)
    assert.equal(received.length, 1)
  })

  it('does not repeat a child cache branch as a parent reading', () => {
    const path = 'environment.wind' as Path
    manager.subscribe(
      { context: self, subscribe: [{ path, policy: 'fixed', period: 1000 }] },
      unsubscribes,
      (error) => {
        throw error
      },
      (delta) => received.push(delta),
      undefined,
      'all',
      undefined,
      true
    )
    bundle.pushDelta({
      context: self,
      updates: [
        {
          source: undefined,
          $source: undefined,
          timestamp,
          meta: [{ path, value: { description: 'Wind' } }]
        }
      ]
    })
    dispatch(4)
    mock.timers.tick(1000)
    assert.deepEqual(received, [])
    const reading = dispatch(3, self, 'sensor.2', path)
    mock.timers.tick(1000)
    assert.deepEqual(received, [reading])
  })

  it('stops when a subscriber returns Bacon.noMore', () => {
    const match = mock.method(cache, 'getMatchingContexts')
    subscribe(self, 'preferred', (delta) => {
      received.push(delta)
      return Bacon.noMore
    })
    dispatch(4)
    const before = match.mock.callCount()
    mock.timers.tick(1000)
    assert.equal(match.mock.callCount(), before + 1)
    mock.timers.tick(1000)
    assert.equal(match.mock.callCount(), before + 1)
    assert.equal(received.length, 1)
  })

  it('rechecks read permission before repeating a cached value', () => {
    subscribe()
    dispatch(4)
    mock.timers.tick(1000)
    assert.equal(received.length, 1)
    canRead = false
    mock.timers.tick(1000)
    assert.equal(received.length, 1)
  })

  it('preserves the timed-out state when repeating an unavailable reading', () => {
    subscribe()
    const delta: Delta = {
      context: self,
      updates: [
        {
          source: undefined,
          $source: 'sensor.1' as SourceRef,
          timestamp,
          values: [{ path: wind, value: null, state: { timedOut: true } }]
        }
      ]
    }
    cache.ingestDelta(delta)
    bundle.pushDelta(delta)
    mock.timers.tick(1000)
    mock.timers.tick(1000)
    assert.deepEqual(received, [delta, delta])
  })

  it('preserves the existing batching for exclusion-filtered subscriptions', () => {
    manager.subscribe(
      {
        context: self,
        subscribe: [{ path: wind, policy: 'fixed', period: 1000 }]
      },
      unsubscribes,
      (error) => {
        throw error
      },
      (delta) => received.push(delta),
      undefined,
      'preferred',
      ['my-plugin' as SourceRef]
    )
    const allowed = dispatch(4)
    dispatch(99, self, 'my-plugin')
    mock.timers.tick(1000)
    mock.timers.tick(1000)
    assert.deepEqual(received, [allowed])
  })

  it('allows a fresh backup source after the preferred source falls silent', () => {
    manager.subscribe(
      {
        context: self,
        subscribe: [{ path: wind, policy: 'fixed', period: 1000 }]
      },
      unsubscribes,
      (error) => {
        throw error
      },
      (delta) => received.push(delta),
      undefined,
      'preferred',
      ['my-plugin' as SourceRef]
    )
    dispatch(4)
    mock.timers.tick(1000)
    received.length = 0
    const backup = dispatch(5, self, 'sensor.2')
    mock.timers.tick(1000)
    assert.deepEqual(received, [backup])
  })

  it('retains trusted plugin access when a new path starts publishing', () => {
    canRead = false
    manager.subscribe(
      {
        context: self,
        subscribe: [{ path: wind, policy: 'fixed', period: 1000 }]
      },
      unsubscribes,
      (error) => {
        throw error
      },
      (delta) => received.push(delta),
      undefined,
      'preferred',
      undefined,
      true
    )
    const delta = dispatch(4)
    mock.timers.tick(1000)
    mock.timers.tick(1000)
    assert.deepEqual(received, [delta, delta])
  })

  it('sends metadata once, immediately, without repeating it on the timer', () => {
    subscribe()
    const meta: Delta = {
      context: self,
      updates: [
        {
          source: undefined,
          $source: undefined,
          timestamp,
          meta: [{ path: wind, value: { units: 'm/s' } }]
        }
      ]
    }
    bundle.pushDelta(meta)
    assert.deepEqual(received, [meta])
    const value = dispatch(4)
    mock.timers.tick(1000)
    mock.timers.tick(1000)
    assert.deepEqual(received, [meta, value, value])
  })
})
