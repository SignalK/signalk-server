import {
  Context,
  Delta,
  MetaValue,
  Path,
  SourceRef,
  Timestamp
} from '@signalk/server-api'
import { expect } from 'chai'
import { getToPreferredDelta } from '../src/deltaPriority'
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

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('SubscriptionManager minPeriod', () => {
  let bundle: StreamBundle
  let received: Delta[]
  let unsubscribes: Array<() => void>

  // index.ts emits `unfilteredDelta` before `delta`, and registers
  // pushUnfilteredDelta / pushDelta as permanent listeners on both.
  const dispatch = (delta: Delta) => {
    bundle.pushUnfilteredDelta(delta)
    bundle.pushDelta(delta)
  }

  const send = (
    value: number,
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
    excludeSources?: SourceRef[]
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
        getToPreferredDelta({ excludeIdentities: new Set(refs) })
    }).subscribe(
      {
        context: ALL_CONTEXTS,
        subscribe: [{ path: SOG_PATH, minPeriod: MIN_PERIOD }]
      },
      unsubscribes,
      () => undefined,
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
    bundle = new StreamBundle(SELF_ID)
    received = []
    unsubscribes = []
    // seed the path so the initial pass over the bus map sees it
    send(0)
  })

  afterEach(() => {
    unsubscribes.forEach((unsubscribe) => unsubscribe())
  })

  it('delivers the first value at once and the latest when the period ends', async () => {
    subscribe()

    send(1)
    send(2)
    send(3)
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

  it('starts a new period with the value delivered at the end of one', async () => {
    subscribe()

    send(1)
    send(2)
    await wait(AFTER_ONE_PERIOD)
    send(3)
    expect(values()).to.deep.equal([1, 2])

    await wait(AFTER_ALL)
    expect(values()).to.deep.equal([1, 2, 3])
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
