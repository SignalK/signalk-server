import {
  Delta,
  NormalizedDelta,
  PathValue,
  Timestamp,
  Update
} from '@signalk/server-api'
import { expect } from 'chai'

import DeltaCache from '../src/deltacache'
import { STALENESS_PLUGIN_ID, StalenessEnforcer } from '../src/staleness'

interface CapturedMessage {
  providerId: string
  context: string | undefined
  $source: string | undefined
  path: string
  value: unknown
  state: PathValue['state']
}

interface MockOptions {
  defaultTimeout?: number
  staleCheckIntervalMs?: number
  useDefaultTimeouts?: boolean
  metaByPath?: Record<string, Record<string, unknown>>
  failoverFloorByPath?: Record<string, number>
}

interface MockApp {
  selfContext: string
  config: {
    settings: {
      defaultTimeout?: number
      staleCheckIntervalMs?: number
      useDefaultTimeouts?: boolean
    }
    baseDeltaEditor: {
      getMeta: (context: string, path: string) => unknown
    }
  }
  deltaCache: { cache: Record<string, unknown> }
  getMaxFailoverTimeoutMs?: (path: string) => number
  handleMessage: (providerId: string, delta: Partial<Delta>) => void
  captured: CapturedMessage[]
}

const SELF_ID = 'urn:mrn:imo:mmsi:368204530'
const SELF_CONTEXT = 'vessels.' + SELF_ID

const hasValues = (u: Update): u is Update & { values: PathValue[] } =>
  'values' in u && Array.isArray((u as { values?: unknown }).values)

const makeMockApp = (opts: MockOptions = {}): MockApp => {
  const captured: CapturedMessage[] = []
  const metaByPath = opts.metaByPath ?? {}
  const failoverFloorByPath = opts.failoverFloorByPath ?? {}
  return {
    selfContext: SELF_CONTEXT,
    config: {
      settings: {
        defaultTimeout: opts.defaultTimeout,
        staleCheckIntervalMs: opts.staleCheckIntervalMs,
        useDefaultTimeouts: opts.useDefaultTimeouts
      },
      baseDeltaEditor: {
        getMeta: (_context: string, path: string) => metaByPath[path]
      }
    },
    deltaCache: { cache: {} },
    getMaxFailoverTimeoutMs: (path: string) => failoverFloorByPath[path] ?? 0,
    handleMessage: (providerId: string, delta: Partial<Delta>) => {
      for (const update of delta.updates ?? []) {
        if (!hasValues(update)) continue
        for (const v of update.values) {
          captured.push({
            providerId,
            context: delta.context,
            $source: update.$source,
            path: v.path,
            value: v.value,
            state: v.state
          })
        }
      }
    },
    captured
  }
}

type CacheTree = Record<string, unknown>

const seedLeaf = (
  app: MockApp,
  context: string,
  path: string,
  sourceRef: string,
  timestamp: string,
  value: unknown
): void => {
  const parts = (context + '.' + path).split('.')
  let node = app.deltaCache.cache as CacheTree
  for (let i = 0; i < parts.length; i++) {
    const key = parts[i]
    if (i === parts.length - 1) {
      const group = (node[key] ??= {}) as Record<string, unknown>
      group[sourceRef] = {
        context: context,
        path: path,
        $source: sourceRef,
        timestamp: timestamp as Timestamp,
        value,
        isMeta: false
      }
      return
    }
    node = (node[key] ??= {}) as CacheTree
  }
}

// Time helpers. The enforcer's tick uses Date.now() and Date.parse, so we
// just feed it ISO timestamps an arbitrary distance in the past — no need
// to swap out global clocks.
const isoSecondsAgo = (s: number): string =>
  new Date(Date.now() - s * 1000).toISOString()

// Calls the private `tick` method directly so tests stay deterministic
// without sleeping past the enforcer's interval. The cast is scoped to a
// minimal shape rather than `any` so future refactors don't silently
// break it.
const runTick = (enforcer: StalenessEnforcer): void => {
  ;(enforcer as unknown as { tick: () => void }).tick()
}

// The enforcer constructor accepts an `App` from src/staleness.ts; tests
// pass the MockApp via a single-point unknown cast so individual call
// sites do not each carry their own escape hatch.
type EnforcerCtor = new (app: unknown) => StalenessEnforcer
const NewEnforcer = StalenessEnforcer as unknown as EnforcerCtor
const makeEnforcer = (app: MockApp): StalenessEnforcer => new NewEnforcer(app)

// A sampler has no observable effect until `tick` reads it, and event
// paths are never read, so the private map is the only witness.
const samplerKeys = (enforcer: StalenessEnforcer): string[] => [
  ...(
    enforcer as unknown as { autoSamplers: Map<string, unknown> }
  ).autoSamplers.keys()
]

describe('StalenessEnforcer', () => {
  it('emits null with state.timedOut when a periodic path exceeds the global default', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const ts = isoSecondsAgo(120)
    seedLeaf(app, SELF_CONTEXT, 'navigation.speedOverGround', 'gps.1', ts, 5.5)
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
    const m = app.captured[0]
    expect(m.providerId).to.equal(STALENESS_PLUGIN_ID)
    expect(m.context).to.equal(SELF_CONTEXT)
    expect(m.path).to.equal('navigation.speedOverGround')
    expect(m.value).to.equal(null)
    expect(m.$source).to.equal('gps.1')
    expect(m.state).to.deep.equal({
      timedOut: true,
      lastValue: { timestamp: ts, value: 5.5 }
    })
  })

  it('applies a 75 s default when no defaultTimeout is configured', () => {
    // A frozen clock, so a slow runner cannot age the 74 s value past 75 s.
    const realDateNow = Date.now
    const frozen = realDateNow()
    Date.now = () => frozen
    try {
      const app = makeMockApp()
      seedLeaf(
        app,
        SELF_CONTEXT,
        'navigation.speedOverGround',
        'gps.1',
        isoSecondsAgo(74),
        5.5
      )
      seedLeaf(
        app,
        SELF_CONTEXT,
        'navigation.courseOverGroundTrue',
        'gps.1',
        isoSecondsAgo(76),
        1.2
      )
      runTick(makeEnforcer(app))
      expect(app.captured.map((m) => m.path)).to.deep.equal([
        'navigation.courseOverGroundTrue'
      ])
    } finally {
      Date.now = realDateNow
    }
  })

  it('does not re-emit on subsequent ticks while still stale', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(120),
      5.5
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    runTick(enforcer)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
  })

  it('clears the timed-out state on recovery and re-fires after the next stale window', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(120),
      5.5
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
    // Fresh delta lands: the cache updates and onIncoming clears the entry.
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(0),
      6.0
    )
    enforcer.onIncoming(SELF_CONTEXT, 'navigation.speedOverGround', 'gps.1')
    // Path becomes stale again.
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(120),
      6.0
    )
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(2)
  })

  it('skips notifications.* paths regardless of staleness', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'notifications.mob',
      'self.notificationhandler',
      isoSecondsAgo(3600),
      { state: 'alarm', method: ['visual'], message: 'MOB' }
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('skips alerts.* paths regardless of staleness', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'alerts.propulsion.port.oilPressureLow',
      'alertsApi',
      isoSecondsAgo(3600),
      {
        priority: 'alarm',
        state: 'unacknowledged',
        message: 'Oil pressure low'
      }
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('records no auto sampler for alert paths', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const enforcer = makeEnforcer(app)
    enforcer.onIncoming(SELF_CONTEXT, 'alerts', 'alertsApi')
    enforcer.onIncoming(
      SELF_CONTEXT,
      'alerts.propulsion.port.oilPressureLow',
      'alertsApi'
    )
    // A path that merely starts with the word is a measurement.
    enforcer.onIncoming(SELF_CONTEXT, 'alertsHistory.count', 'gps.1')
    expect(samplerKeys(enforcer)).to.deep.equal([
      SELF_CONTEXT + '\0alertsHistory.count\0gps.1'
    ])
  })

  it('records no auto sampler for notification paths', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const enforcer = makeEnforcer(app)
    enforcer.onIncoming(
      SELF_CONTEXT,
      'notifications',
      'self.notificationhandler'
    )
    enforcer.onIncoming(
      SELF_CONTEXT,
      'notifications.mob',
      'self.notificationhandler'
    )
    // Control: a measurement path on the same context must still get one,
    // so the assertion below cannot pass by recording nothing at all.
    enforcer.onIncoming(SELF_CONTEXT, 'navigation.speedOverGround', 'gps.1')
    expect(samplerKeys(enforcer)).to.deep.equal([
      SELF_CONTEXT + '\0navigation.speedOverGround\0gps.1'
    ])
  })

  it('records no auto sampler for non-self contexts', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const enforcer = makeEnforcer(app)
    const aisContext = 'vessels.urn:mrn:imo:mmsi:200000000'
    enforcer.onIncoming(aisContext, 'navigation.speedOverGround', 'ais.1')
    enforcer.onIncoming(SELF_CONTEXT, 'navigation.speedOverGround', 'ais.1')
    expect(samplerKeys(enforcer)).to.deep.equal([
      SELF_CONTEXT + '\0navigation.speedOverGround\0ais.1'
    ])
  })

  it('skips paths classified updateContract=event via shipped defaults', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.anchor.position',
      'plugin.anchor',
      isoSecondsAgo(3600),
      { latitude: 1, longitude: 2 }
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('skips resources.* paths: a resource delta announces a change, not a reading', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'resources.charts.nautical-charts',
      'charts-provider',
      isoSecondsAgo(3600),
      { name: 'Nautical Charts', type: 'tilelayer', bounds: [18, 59, 31, 66] }
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('skips an event-subtree path that has no registry entry', () => {
    // navigation.home ships no metadata, so the contract can only come from
    // the subtree declaration.
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.home.position',
      'plugin.home',
      isoSecondsAgo(3600),
      { latitude: 1, longitude: 2 }
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('skips paths classified updateContract=event via per-path meta', () => {
    const app = makeMockApp({
      defaultTimeout: 60,
      metaByPath: {
        'electrical.switches.lights': { updateContract: 'event' }
      }
    })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'electrical.switches.lights',
      'switch.1',
      isoSecondsAgo(3600),
      { state: false }
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('times out a periodic path whose meta holds an unknown contract', () => {
    const app = makeMockApp({
      defaultTimeout: 60,
      metaByPath: {
        'environment.depth.belowKeel': {
          updateContract: 'manual' as unknown as 'event'
        }
      }
    })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'environment.depth.belowKeel',
      'depth.1',
      isoSecondsAgo(3600),
      4.2
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
  })

  it('honours an explicit numeric meta.timeout per path', () => {
    const app = makeMockApp({
      defaultTimeout: 60,
      metaByPath: {
        'environment.depth.belowKeel': { timeout: 5 }
      }
    })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'environment.depth.belowKeel',
      'depth.1',
      isoSecondsAgo(10),
      3.2
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
  })

  it('treats meta.timeout: 0 as a permanent exemption', () => {
    const app = makeMockApp({
      defaultTimeout: 60,
      metaByPath: {
        'environment.depth.belowKeel': { timeout: 0 }
      }
    })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'environment.depth.belowKeel',
      'depth.1',
      isoSecondsAgo(3600),
      3.2
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('floors the effective timeout at the priority failover window', () => {
    const app = makeMockApp({
      defaultTimeout: 2,
      failoverFloorByPath: {
        'navigation.speedOverGround': 10000
      }
    })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(5),
      5.5
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)

    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(12),
      5.5
    )
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
  })

  it('never emits when useDefaultTimeouts is off and no per-path meta is set', () => {
    const app = makeMockApp({ defaultTimeout: 60, useDefaultTimeouts: false })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(3600),
      5.5
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('marks only the silent source on a multi-source path', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(120),
      5.5
    )
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.2',
      isoSecondsAgo(2),
      5.4
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
    expect(app.captured[0].$source).to.equal('gps.1')
  })

  it('does not re-emit when the cached value is already null (sensor-null)', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'environment.depth.belowKeel',
      'depth.1',
      isoSecondsAgo(120),
      null
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('clears tracking for a context when the cache evicts it', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(120),
      5.5
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    enforcer.onContextRemoved(SELF_CONTEXT)
    // After eviction, re-seeding the path and ticking should re-emit
    // because the prior tracking entry was cleared.
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(120),
      5.5
    )
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(2)
  })

  it('never descends into non-self contexts (AIS targets)', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const aisContext = 'vessels.urn:mrn:imo:mmsi:200000000'
    seedLeaf(
      app,
      aisContext,
      'navigation.position',
      'ais.1',
      isoSecondsAgo(3600),
      { latitude: 0, longitude: 0 }
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('captures lastValue from the cached leaf', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const ts = isoSecondsAgo(120)
    seedLeaf(
      app,
      SELF_CONTEXT,
      'environment.outside.temperature',
      'temp.1',
      ts,
      288.15
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured[0].state).to.deep.equal({
      timedOut: true,
      lastValue: { timestamp: ts, value: 288.15 }
    })
  })

  it('skips the uuid identity path, which FullSignalK cannot represent', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'uuid',
      'upstream.signalk',
      isoSecondsAgo(3600),
      'urn:mrn:signalk:uuid:34441577-07ae-412e-8ca9-03319cdee819'
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(0)
  })

  it('times out a boolean-valued leaf', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'electrical.alternators.engine.charging',
      'alt.1',
      isoSecondsAgo(3600),
      true
    )
    const enforcer = makeEnforcer(app)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
    expect(app.captured[0].value).to.equal(null)
    expect(app.captured[0].state?.lastValue?.value).to.equal(true)
  })

  describe('meta.timeout: "auto"', () => {
    // `recordAutoSample` and `tick` both read `Date.now()`; the tests drive
    // a virtual clock so 5×-median derivation can be exercised without
    // sleeping past the warm-up window in real time.
    let realDateNow: () => number
    let virtualNow = 0
    beforeEach(() => {
      realDateNow = Date.now
      virtualNow = 1_700_000_000_000 // arbitrary fixed epoch ms
      Date.now = () => virtualNow
    })
    afterEach(() => {
      Date.now = realDateNow
    })
    const advance = (ms: number) => {
      virtualNow += ms
    }

    it('falls back to the global default during the warm-up window', () => {
      const app = makeMockApp({
        defaultTimeout: 60,
        metaByPath: { 'environment.wind.speedTrue': { timeout: 'auto' } }
      })
      const enforcer = makeEnforcer(app)
      // Three samples landed; warm-up requires the ring to be full OR the
      // warmup window to elapse. With samples=10 and 30s warm-up, neither
      // is met after 3 quick deltas.
      enforcer.onIncoming(SELF_CONTEXT, 'environment.wind.speedTrue', 'wind.1')
      advance(1000)
      enforcer.onIncoming(SELF_CONTEXT, 'environment.wind.speedTrue', 'wind.1')
      advance(1000)
      enforcer.onIncoming(SELF_CONTEXT, 'environment.wind.speedTrue', 'wind.1')
      // Seed a cache leaf last seen 30s ago. With auto still warming up,
      // the default 60s rules → no emission.
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 30_000).toISOString(),
        2.5
      )
      runTick(enforcer)
      expect(app.captured).to.have.lengthOf(0)
    })

    it('derives 5x median interval once the sample ring fills', () => {
      const app = makeMockApp({
        defaultTimeout: 60,
        metaByPath: { 'environment.wind.speedTrue': { timeout: 'auto' } }
      })
      const enforcer = makeEnforcer(app)
      // 11 deltas at 1s intervals: median inter-arrival = 1s, derived
      // timeout = 5s, clamped above the 2s floor.
      for (let i = 0; i < 11; i++) {
        enforcer.onIncoming(
          SELF_CONTEXT,
          'environment.wind.speedTrue',
          'wind.1'
        )
        advance(1000)
      }
      // Seed a stale-by-3s leaf; should NOT fire (3s < 5s derived).
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 3_000).toISOString(),
        2.5
      )
      runTick(enforcer)
      expect(app.captured).to.have.lengthOf(0)

      // Seed a stale-by-6s leaf; should fire (6s > 5s derived).
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 6_000).toISOString(),
        2.5
      )
      runTick(enforcer)
      expect(app.captured).to.have.lengthOf(1)
    })

    it('still enforces auto paths when useDefaultTimeouts is false', () => {
      // 'auto' is an explicit per-path opt-in; the useDefaultTimeouts
      // toggle only gates paths with no timeout configuration.
      const app = makeMockApp({
        defaultTimeout: 60,
        useDefaultTimeouts: false,
        metaByPath: { 'environment.wind.speedTrue': { timeout: 'auto' } }
      })
      const enforcer = makeEnforcer(app)
      for (let i = 0; i < 11; i++) {
        enforcer.onIncoming(
          SELF_CONTEXT,
          'environment.wind.speedTrue',
          'wind.1'
        )
        advance(1000)
      }
      // Warmed-up derived timeout = 5s; stale by 6s must still fire.
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 6_000).toISOString(),
        2.5
      )
      runTick(enforcer)
      expect(app.captured).to.have.lengthOf(1)
    })

    it('derives a timeout when the global default is zero', () => {
      const app = makeMockApp({
        defaultTimeout: 0,
        metaByPath: { 'environment.wind.speedTrue': { timeout: 'auto' } }
      })
      const enforcer = makeEnforcer(app)
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 6_000).toISOString(),
        2.5
      )
      runTick(enforcer)
      expect(app.captured).to.have.lengthOf(0)

      for (let i = 0; i < 11; i++) {
        enforcer.onIncoming(
          SELF_CONTEXT,
          'environment.wind.speedTrue',
          'wind.1'
        )
        advance(1000)
      }
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 6_000).toISOString(),
        2.5
      )
      runTick(enforcer)
      expect(app.captured).to.have.lengthOf(1)
    })

    it('clamps the derived timeout to the 2..300s envelope', () => {
      const app = makeMockApp({
        defaultTimeout: 60,
        metaByPath: { 'environment.wind.speedTrue': { timeout: 'auto' } }
      })
      const enforcer = makeEnforcer(app)
      // 11 deltas at 100ms — derived would be 500ms, clamped up to 2s.
      for (let i = 0; i < 11; i++) {
        enforcer.onIncoming(
          SELF_CONTEXT,
          'environment.wind.speedTrue',
          'wind.1'
        )
        advance(100)
      }
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 1500).toISOString(),
        2.5
      )
      runTick(enforcer)
      // 1.5s elapsed since last delta; clamped floor of 2s means no fire.
      expect(app.captured).to.have.lengthOf(0)
    })

    it('clears the sampler when the context is evicted', () => {
      const app = makeMockApp({
        defaultTimeout: 60,
        metaByPath: { 'environment.wind.speedTrue': { timeout: 'auto' } }
      })
      const enforcer = makeEnforcer(app)
      for (let i = 0; i < 11; i++) {
        enforcer.onIncoming(
          SELF_CONTEXT,
          'environment.wind.speedTrue',
          'wind.1'
        )
        advance(1000)
      }
      enforcer.onContextRemoved(SELF_CONTEXT)
      // After eviction the sampler is gone; an immediate stale check on
      // the same path+source falls back to the default 60s and does not
      // fire for a leaf that's only 6s stale (which would have fired
      // pre-eviction once the derived 5s window was exceeded).
      seedLeaf(
        app,
        SELF_CONTEXT,
        'environment.wind.speedTrue',
        'wind.1',
        new Date(virtualNow - 6_000).toISOString(),
        2.5
      )
      runTick(enforcer)
      expect(app.captured).to.have.lengthOf(0)
    })
  })

  it('times out a string enum path such as navigation.gnss.methodQuality', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const ts = isoSecondsAgo(120)
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.gnss.methodQuality',
      'gps.1',
      ts,
      'GNSS Fix'
    )
    const enforcer = makeEnforcer(app)

    runTick(enforcer)

    expect(app.captured).to.have.lengthOf(1)
    const [msg] = app.captured
    expect(msg.providerId).to.equal(STALENESS_PLUGIN_ID)
    expect(msg.path).to.equal('navigation.gnss.methodQuality')
    expect(msg.value).to.equal(null)
    expect(msg.state?.timedOut).to.equal(true)
    expect(msg.state?.lastValue?.value).to.equal('GNSS Fix')
  })

  it('honours a plugin-declared meta.timeout on a string path', () => {
    // metaByPath models persisted baseDeltas meta, the only store the
    // enforcer consults for a per-path timeout.
    const app = makeMockApp({
      defaultTimeout: 60,
      metaByPath: { 'navigation.gnss.methodQuality': { timeout: 900 } }
    })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.gnss.methodQuality',
      'gps.1',
      isoSecondsAgo(120),
      'GNSS Fix'
    )
    const enforcer = makeEnforcer(app)

    runTick(enforcer)

    expect(app.captured).to.be.empty
  })

  it('never times out the navigational state', () => {
    // A declared state stands until the next declaration, however long its
    // source stays silent.
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.state',
      'autostate',
      isoSecondsAgo(3600),
      'moored'
    )
    const enforcer = makeEnforcer(app)

    runTick(enforcer)

    expect(app.captured).to.be.empty
  })

  it('times out the navigational state its source declares periodic', () => {
    // A plugin that restates its state on a schedule can still have it expire
    // once the plugin falls silent.
    const app = makeMockApp({
      defaultTimeout: 60,
      metaByPath: {
        'navigation.state': { updateContract: 'periodic', timeout: 900 }
      }
    })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.state',
      'autostate',
      isoSecondsAgo(1000),
      'moored'
    )
    const enforcer = makeEnforcer(app)

    runTick(enforcer)

    expect(app.captured).to.have.lengthOf(1)
    expect(app.captured[0].path).to.equal('navigation.state')
  })

  it('still times out a path whose last segment is an identity name', () => {
    // The exclusion is on the whole path, not a trailing segment: a nested
    // `...url` is an ordinary leaf and must not inherit the exemption.
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'network.services.signalk.url',
      'srv.1',
      isoSecondsAgo(120),
      'http://example.com'
    )
    const enforcer = makeEnforcer(app)

    runTick(enforcer)

    expect(app.captured).to.have.lengthOf(1)
    expect(app.captured[0].path).to.equal('network.services.signalk.url')
  })

  it('never times out a path inheriting an event contract', () => {
    // navigation.anchor is declared event-driven in the metadata registry and
    // the position under it inherits that, so silence is not a failure.
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.anchor.position',
      'gps.1',
      isoSecondsAgo(3600),
      { latitude: 1, longitude: 2 }
    )
    const enforcer = makeEnforcer(app)

    runTick(enforcer)

    expect(app.captured).to.be.empty
  })

  it('still times out a sibling path no subtree declares', () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    seedLeaf(
      app,
      SELF_CONTEXT,
      'navigation.speedOverGround',
      'gps.1',
      isoSecondsAgo(3600),
      4.2
    )
    const enforcer = makeEnforcer(app)

    runTick(enforcer)

    expect(app.captured).to.have.lengthOf(1)
    expect(app.captured[0].path).to.equal('navigation.speedOverGround')
  })
})

describe('StalenessEnforcer fed by the delta cache', () => {
  const PATH = 'navigation.speedOverGround'
  const SOURCE = 'gps.backup'

  // A source the priority engine filters out reaches the delta cache only
  // through ingestDelta: the preferred stream that drives onValue never
  // carries its values.
  const makeCacheWithEnforcer = () => {
    const app = makeMockApp({ defaultTimeout: 60 })
    const cacheApp = {
      selfContext: SELF_CONTEXT,
      signalk: { sources: {}, sourceMeta: {} },
      config: {},
      on: () => undefined,
      emit: () => undefined,
      stalenessEnforcer: undefined as StalenessEnforcer | undefined
    }
    const streambundle = { keys: { onValue: () => undefined } }
    type CacheCtor = new (app: unknown, streambundle: unknown) => DeltaCache
    const NewCache = DeltaCache as unknown as CacheCtor
    const deltaCache = new NewCache(cacheApp, streambundle)
    app.deltaCache = deltaCache
    const enforcer = makeEnforcer(app)
    cacheApp.stalenessEnforcer = enforcer
    return { app, deltaCache, enforcer }
  }

  const sourceDelta = (
    timestamp: string,
    value: number | null,
    state?: PathValue['state']
  ) => ({
    context: SELF_CONTEXT,
    updates: [
      { $source: SOURCE, timestamp, values: [{ path: PATH, value, state }] }
    ]
  })

  it('times out a filtered-out source again after it recovered', () => {
    const { app, deltaCache, enforcer } = makeCacheWithEnforcer()

    deltaCache.ingestDelta(sourceDelta(isoSecondsAgo(120), 5.5))
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)

    deltaCache.ingestDelta(sourceDelta(isoSecondsAgo(0), 6.0))
    seedLeaf(app, SELF_CONTEXT, PATH, SOURCE, isoSecondsAgo(120), 6.0)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(2)
  })

  it('does not take its own timeout looping back as a recovery', () => {
    const { app, deltaCache, enforcer } = makeCacheWithEnforcer()

    deltaCache.ingestDelta(sourceDelta(isoSecondsAgo(120), 5.5))
    runTick(enforcer)
    deltaCache.ingestDelta(
      sourceDelta(isoSecondsAgo(0), null, { timedOut: true })
    )
    seedLeaf(app, SELF_CONTEXT, PATH, SOURCE, isoSecondsAgo(120), 5.5)
    runTick(enforcer)
    expect(app.captured).to.have.lengthOf(1)
  })

  it('notifies the enforcer once for a value that reaches the preferred stream', () => {
    const { deltaCache, enforcer } = makeCacheWithEnforcer()
    let notifications = 0
    const onIncoming = enforcer.onIncoming.bind(enforcer)
    enforcer.onIncoming = (context, path, sourceRef) => {
      notifications++
      onIncoming(context, path, sourceRef)
    }
    const timestamp = isoSecondsAgo(0)

    deltaCache.ingestDelta(sourceDelta(timestamp, 6.0))
    deltaCache.onValue({
      context: SELF_CONTEXT,
      path: PATH,
      $source: SOURCE,
      timestamp,
      value: 6.0,
      isMeta: false
    } as NormalizedDelta)
    expect(notifications).to.equal(1)
  })
})
