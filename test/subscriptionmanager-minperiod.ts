import {
  Context,
  Delta,
  MetaValue,
  Path,
  SourceRef,
  Timestamp
} from '@signalk/server-api'
import * as Bacon from 'baconjs'
import { expect } from 'chai'
import {
  getToPreferredDelta,
  PriorityResolutionConfig
} from '../src/deltaPriority'
import { StreamBundle } from '../src/streambundle'
import SubscriptionManager from '../src/subscriptionmanager'

const SELF_ID = 'self-uuid'
const SELF_CONTEXT = `vessels.${SELF_ID}` as Context
const AIS_CONTEXT = 'vessels.urn:mrn:imo:mmsi:999' as Context
const ALL_CONTEXTS = '*' as Context
const TIMESTAMP = '2026-01-01T00:00:00.000Z' as Timestamp
const SOG_PATH = 'navigation.speedOverGround' as Path
const SOURCE_A = 'test.a' as SourceRef
const SOURCE_B = 'test.b' as SourceRef
const EXCLUDED_SOURCE = 'test.excluded' as SourceRef
const META: MetaValue = { displayName: 'Speed' }

const MIN_PERIOD = 60
const AFTER_ONE_PERIOD = MIN_PERIOD * 1.5
const AFTER_ALL = MIN_PERIOD * 4

const NODE_MAX_TIMER_DELAY_MS = 2147483647

// A clock the test moves on, for Bacon's scheduler that the limiter uses
class TestScheduler {
  private time = 0
  private nextId = 1
  private readonly timers = new Map<number, { at: number; run: () => void }>()

  now = () => this.time
  setTimeout = (run: () => void, delay: number) => {
    const id = this.nextId++
    // as Node does with a delay it cannot hold
    const due = delay > NODE_MAX_TIMER_DELAY_MS ? 1 : delay
    this.timers.set(id, { at: this.time + due, run })
    return id
  }
  clearTimeout = (id: number) => {
    this.timers.delete(id)
  }
  setInterval = (): number => {
    throw new Error('not used')
  }
  clearInterval = () => undefined

  advance(ms: number) {
    const end = this.time + ms
    for (;;) {
      let next: [number, { at: number; run: () => void }] | undefined
      for (const entry of this.timers) {
        if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) {
          next = entry
        }
      }
      if (!next) break
      this.timers.delete(next[0])
      this.time = next[1].at
      next[1].run()
    }
    this.time = end
  }
}

let clock: TestScheduler
const realScheduler = Bacon.getScheduler()

const wait = async (ms: number) => {
  clock.advance(ms)
  await new Promise((resolve) => setImmediate(resolve))
}

// The priority engine reads the wall clock; this makes it follow the test clock
const withClockDate = async (run: () => Promise<void>) => {
  const RealDate = Date
  const start = RealDate.now()
  class ClockDate extends RealDate {
    constructor(...args: [] | [number]) {
      if (args.length === 0) super(start + clock.now())
      else super(...args)
    }
    static now() {
      return start + clock.now()
    }
  }
  globalThis.Date = ClockDate as DateConstructor
  try {
    await run()
  } finally {
    globalThis.Date = RealDate
  }
}

describe('SubscriptionManager minPeriod', () => {
  let bundle: StreamBundle
  let received: Delta[]
  let errors: string[]
  let unsubscribes: Array<() => void>

  // index.ts emits `unfilteredDelta` before `delta`, and registers
  // pushUnfilteredDelta / pushDelta as permanent listeners on both.
  const dispatch = (delta: Delta) => {
    bundle.pushUnfilteredDelta(delta)
    bundle.pushDelta(delta)
  }

  const send = (
    value: number | string,
    { context = SELF_CONTEXT, $source = SOURCE_A } = {}
  ) =>
    dispatch({
      context,
      updates: [
        { $source, timestamp: TIMESTAMP, values: [{ path: SOG_PATH, value }] }
      ]
    })

  const sendMeta = () =>
    dispatch({
      context: SELF_CONTEXT,
      updates: [
        {
          $source: SOURCE_A,
          timestamp: TIMESTAMP,
          meta: [{ path: SOG_PATH, value: META }]
        }
      ]
    })

  const subscribe = (
    sourcePolicy: 'preferred' | 'all' = 'preferred',
    excludeSources?: SourceRef[],
    minPeriod = MIN_PERIOD,
    priorities: PriorityResolutionConfig = {},
    timing:
      | { policy?: 'instant'; minPeriod?: number }
      | { policy: 'fixed'; period?: number } = { minPeriod }
  ) => {
    new SubscriptionManager({
      streambundle: bundle,
      selfContext: SELF_CONTEXT,
      deltaCache: {
        getMatchingContexts: () => [],
        getCachedDeltasForContexts: () => []
      },
      securityStrategy: {
        filterReadDelta: (_user: unknown, delta: Delta) => delta,
        shouldFilterDeltas: () => false
      },
      signalk: { root: {} },
      buildSubscriptionEngine: (refs: string[]) =>
        getToPreferredDelta({
          ...priorities,
          excludeIdentities: new Set(refs)
        })
    }).subscribe(
      {
        context: ALL_CONTEXTS,
        subscribe: [{ path: SOG_PATH, ...timing }]
      },
      unsubscribes,
      (error: unknown) => errors.push(String(error)),
      (delta: Delta) => received.push(delta),
      undefined,
      sourcePolicy,
      excludeSources
    )
  }

  const values = () =>
    received.map(({ updates: [update] }) =>
      'values' in update ? update.values[0].value : 'meta'
    )

  beforeEach(() => {
    clock = new TestScheduler()
    Bacon.setScheduler(clock)
    bundle = new StreamBundle(SELF_ID)
    received = []
    errors = []
    unsubscribes = []
    // seed the path so the initial pass over the bus map sees it
    send(0)
  })

  afterEach(() => {
    Bacon.setScheduler(realScheduler)
    unsubscribes.forEach((unsubscribe) => unsubscribe())
  })

  it('delivers the first value at once and the held latest one 2 x minPeriod later', async () => {
    subscribe()

    send(1)
    send(2)
    send(3)
    expect(values()).to.deep.equal([1])

    await wait(AFTER_ONE_PERIOD)
    expect(values()).to.deep.equal([1])

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1, 3])
  })

  it('delivers a single value once', async () => {
    subscribe()

    send(1)

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1])
  })

  it('sends a value arriving after minPeriod at once, in place of the held one', async () => {
    subscribe()

    send(1)
    send(2)
    await wait(AFTER_ONE_PERIOD)
    send(3)
    expect(values()).to.deep.equal([1, 3])

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1, 3])
  })

  it('sends A at 0 ms and C at 210 ms, never B at 80 ms, with minPeriod 200', async () => {
    subscribe('preferred', undefined, 200)

    send('A')
    await wait(80)
    send('B')
    await wait(130)
    send('C')
    expect(values()).to.deep.equal(['A', 'C'])

    await wait(500)
    expect(values()).to.deep.equal(['A', 'C'])
  })

  it('catches up with a source that goes quiet while a value is held', async () => {
    subscribe('preferred', undefined, 100)

    send('A')
    await wait(10)
    send('B')
    await wait(140)
    expect(values()).to.deep.equal(['A'])

    await wait(100)
    expect(values()).to.deep.equal(['A', 'B'])
  })

  it('limits each context on its own', () => {
    subscribe()

    send(1)
    send(2, { context: AIS_CONTEXT })

    expect(received.map(({ context }) => context)).to.deep.equal([
      SELF_CONTEXT,
      AIS_CONTEXT
    ])
  })

  it('sends the held value of another source before a value arriving after minPeriod', async () => {
    subscribe('all')

    send(1, { $source: SOURCE_A })
    send(2, { $source: SOURCE_B })
    await wait(AFTER_ONE_PERIOD)
    send(3, { $source: SOURCE_A })
    expect(values()).to.deep.equal([1, 2, 3])

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1, 2, 3])
  })

  for (const sourcePolicy of ['preferred', 'all'] as const) {
    it(`delivers the latest value of each source, the newest last (${sourcePolicy})`, async () => {
      subscribe(sourcePolicy)

      send(1, { $source: SOURCE_A })
      send(2, { $source: SOURCE_B })
      send(3, { $source: SOURCE_A })
      send(4, { $source: SOURCE_A })
      send(5, { $source: SOURCE_B })
      expect(values()).to.deep.equal([1])

      await wait(AFTER_ALL)
      expect(values()).to.deep.equal([1, 4, 5])
    })
  }

  it('ends on the newest value when sources are excluded', async () => {
    subscribe('preferred', [EXCLUDED_SOURCE])

    send(1, { $source: SOURCE_A })
    send(2, { $source: SOURCE_A })
    send(3, { $source: SOURCE_B })
    send(4, { $source: EXCLUDED_SOURCE })

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1, 2, 3])
  })

  it('applies source priority when a value arrives, not when it is sent', async () => {
    const FALLBACK = MIN_PERIOD / 2
    const TICK = 10
    await withClockDate(async () => {
      subscribe('preferred', [EXCLUDED_SOURCE], MIN_PERIOD, {
        overrides: {
          [SOG_PATH]: [
            { sourceRef: SOURCE_A, timeout: 0 },
            { sourceRef: SOURCE_B, timeout: FALLBACK }
          ]
        }
      })

      for (let tick = 1; tick <= 20; tick++) {
        send(tick, { $source: SOURCE_A })
        send(-tick, { $source: SOURCE_B })
        await wait(TICK)
      }
      await wait(AFTER_ALL)
    })
    expect(values().filter((value) => Number(value) < 0)).to.deep.equal([])
    expect(values().at(-1)).to.equal(20)
  })

  it('ends a fixed period on the source that took over within it', async () => {
    const PERIOD = 100
    const FALLBACK = PERIOD / 4
    await withClockDate(async () => {
      subscribe(
        'preferred',
        [EXCLUDED_SOURCE],
        MIN_PERIOD,
        {
          overrides: {
            [SOG_PATH]: [
              { sourceRef: SOURCE_A, timeout: 0 },
              { sourceRef: SOURCE_B, timeout: FALLBACK }
            ]
          }
        },
        { policy: 'fixed', period: PERIOD }
      )

      send(1, { $source: SOURCE_A })
      await wait(FALLBACK * 2)
      // A has been quiet for longer than B's timeout, so B takes over
      send(-1, { $source: SOURCE_B })
      await wait(1)
      send(2, { $source: SOURCE_A })
      await wait(PERIOD)
    })
    expect(values().at(-1)).to.equal(2)
  })

  it('keeps limiting with a minPeriod too long for a timer', async () => {
    subscribe('preferred', undefined, Number.MAX_SAFE_INTEGER)

    send(1)
    send(2)
    await wait(AFTER_ALL)

    expect(values()).to.deep.equal([1])
    expect(errors).to.have.length(1)
    expect(errors[0]).to.match(/minPeriod .* is too long/)
  })

  it('keeps collecting with a period too long for a timer', async () => {
    subscribe(
      'preferred',
      undefined,
      MIN_PERIOD,
      {},
      {
        policy: 'fixed',
        period: Number.MAX_SAFE_INTEGER
      }
    )

    send(1)
    await wait(AFTER_ALL)

    expect(values()).to.deep.equal([])
    expect(errors).to.have.length(1)
    expect(errors[0]).to.match(/period .* is too long/)
  })

  it('passes meta deltas at once, without touching the waiting value', async () => {
    subscribe()

    send(1)
    send(2)
    sendMeta()
    sendMeta()
    expect(values()).to.deep.equal([1, 'meta', 'meta'])

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1, 'meta', 'meta', 2])
  })

  it('delivers nothing after the subscription is torn down', async () => {
    subscribe()

    send(1)
    send(2)
    unsubscribes.forEach((unsubscribe) => unsubscribe())

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1])
  })
})
