import { expect } from 'chai'
import type {
  Alert,
  Context,
  Delta,
  DeltaInputHandler,
  Path,
  SourceRef,
  Timestamp
} from '@signalk/server-api'
import { AlertLimitReachedError } from '@signalk/server-api'
import {
  AlertDeltas,
  MAX_HELD_VALUES,
  MAX_SUPPRESSED_REPORTS,
  type AlertDeltasApplication
} from '../../../src/api/alerts/deltas'
import {
  ALERTS_API_SOURCE,
  AlertsApiRegistry
} from '../../../src/api/alerts/registry'
import {
  alertFixture,
  fakeProvider,
  type FakeProvider
} from './helpers/fakeProvider'
import { startServer } from '../../ts-servertestutilities'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { WsPromiser } = require('../../servertestutilities')

/** What the server rewrites `vessels.self` to before the delta chain runs. */
const SELF_CONTEXT = 'vessels.urn:mrn:signalk:uuid:test-self'
const AIS_CONTEXT = 'vessels.urn:mrn:imo:mmsi:200000000'
const PROVIDER_PLUGIN = 'provider-plugin'
const BUNDLED_PROVIDER = 'alerts-provider'
const NEVER_MS = 1_000_000

/** Records what reaches the server and runs the delta input chain. */
class FakeHub implements AlertDeltasApplication {
  selfContext = SELF_CONTEXT
  readonly handlers: DeltaInputHandler[] = []
  readonly published: Array<{ id: string; delta: Delta }> = []
  /** Publishes and model removals, in the order they happened. */
  readonly events: string[] = []
  readonly deltaCache = {
    removePath: (context: string, path: string) => {
      this.events.push(`cache - ${context} ${path}`)
    }
  }
  readonly signalk = {
    deletePath: (context: string, path: string) => {
      this.events.push(`model - ${context} ${path}`)
    }
  }

  /** How many deltas had been published as each server event went out. */
  readonly announcedAfter: number[] = []

  emit(): boolean {
    this.announcedAfter.push(this.published.length)
    return true
  }

  registerDeltaInputHandler(handler: DeltaInputHandler): () => void {
    this.handlers.push(handler)
    return () => {
      this.handlers.splice(this.handlers.indexOf(handler), 1)
    }
  }

  handleMessage(id: string, delta: Partial<Delta>): void {
    this.published.push({ id, delta: delta as Delta })
    this.events.push('publish')
  }

  /** Run a delta through the input chain; returns what came out the end. */
  ingest(delta: Delta): Delta[] {
    const passed: Delta[] = []
    const run = (index: number, current: Delta): void => {
      const handler = this.handlers[index]
      if (!handler) {
        passed.push(current)
        return
      }
      handler(current, (next) => run(index + 1, next))
    }
    run(0, delta)
    return passed
  }
}

function deltaWith(
  path: string,
  value: unknown,
  $source = 'n2k-1' as SourceRef,
  context: string = SELF_CONTEXT
): Delta {
  return {
    context: context as Context,
    updates: [
      {
        $source,
        timestamp: '2026-09-01T12:00:00.000Z' as Timestamp,
        values: [{ path: path as Path, value: value as never }]
      }
    ]
  } as Delta
}

async function captureConsole<T>(
  run: () => Promise<T> | T
): Promise<{ result: T; errors: unknown[][]; warnings: unknown[][] }> {
  const errors: unknown[][] = []
  const warnings: unknown[][] = []
  const originalError = console.error
  const originalWarn = console.warn
  console.error = (...args: unknown[]) => errors.push(args)
  console.warn = (...args: unknown[]) => warnings.push(args)
  try {
    const result = await run()
    return { result, errors, warnings }
  } finally {
    console.error = originalError
    console.warn = originalWarn
  }
}

describe('alerts deltas', () => {
  let hub: FakeHub
  let registry: AlertsApiRegistry
  let deltas: AlertDeltas
  let provider: FakeProvider

  beforeEach(() => {
    hub = new FakeHub()
    registry = new AlertsApiRegistry(hub, NEVER_MS)
    provider = fakeProvider()
    registry.register(PROVIDER_PLUGIN, provider)
    deltas = new AlertDeltas(hub, registry)
    deltas.start()
  })

  afterEach(async () => {
    await deltas.stop()
    registry.stop()
  })

  /** Ingest and wait for the provider calls the ingest handed off. */
  async function ingest(delta: Delta): Promise<Delta[]> {
    const passed = hub.ingest(delta)
    await deltas.settled()
    return passed
  }

  /** The alert values published so far, with their delta context. */
  function publishedAlerts(): Array<{
    id: string
    context: string
    path: string
    $source: string
    alert: Alert
  }> {
    return hub.published.flatMap(({ id, delta }) =>
      delta.updates.flatMap((update) =>
        'values' in update
          ? update.values.map((value) => ({
              id,
              context: delta.context as string,
              path: value.path as string,
              $source: update.$source as string,
              alert: value.value as unknown as Alert
            }))
          : []
      )
    )
  }

  describe('egress', () => {
    it('publishes every provider update at the alert path under its context', () => {
      const alert = alertFixture({ context: AIS_CONTEXT })

      registry.providerUpdate(PROVIDER_PLUGIN, alert)

      expect(publishedAlerts()).to.deep.equal([
        {
          id: ALERTS_API_SOURCE,
          context: AIS_CONTEXT,
          path: 'alerts.propulsion.port.oilPressureLow',
          $source: ALERTS_API_SOURCE,
          alert
        }
      ])
    })

    it('removes a resolved alert from the cache and the model once published', () => {
      registry.providerUpdate(
        PROVIDER_PLUGIN,
        alertFixture({ state: 'normal', clearReason: 'condition' })
      )

      const leaf = `${SELF_CONTEXT} alerts.propulsion.port.oilPressureLow`
      expect(hub.events).to.deep.equal([
        'publish',
        `cache - ${leaf}`,
        `model - ${leaf}`
      ])
    })

    // A plugin seeing the clear go by can raise the path again before the
    // clear's cleanup has run.
    it('publishes an alert raised while its predecessor resolves after the cleanup', () => {
      const resolved = alertFixture({
        state: 'normal',
        clearReason: 'condition'
      })
      const replacement = alertFixture({ id: 'alert-2' })
      const handleMessage = hub.handleMessage.bind(hub)
      hub.handleMessage = (id, delta) => {
        handleMessage(id, delta)
        const value = (delta as Delta).updates[0] as {
          values: { value: Alert }[]
        }
        if (value.values[0].value.state === 'normal') {
          registry.providerUpdate(PROVIDER_PLUGIN, replacement)
        }
      }

      registry.providerUpdate(PROVIDER_PLUGIN, resolved)

      const leaf = `${SELF_CONTEXT} alerts.propulsion.port.oilPressureLow`
      expect(hub.events).to.deep.equal([
        'publish',
        `cache - ${leaf}`,
        `model - ${leaf}`,
        'publish'
      ])
      expect(publishedAlerts().map((p) => p.alert.id)).to.deep.equal([
        'alert-1',
        'alert-2'
      ])
      expect(deltas.holdsActiveAlerts(SELF_CONTEXT)).to.equal(true)
    })

    it('keeps an active alert in the cache and the model', () => {
      registry.providerUpdate(PROVIDER_PLUGIN, alertFixture())
      registry.providerUpdate(
        PROVIDER_PLUGIN,
        alertFixture({ state: 'acknowledged' })
      )

      expect(hub.events).to.deep.equal(['publish', 'publish'])
    })

    it('holds a context while it has an active alert', () => {
      const overheat = alertFixture({
        id: 'overheat',
        path: 'engine.overheat' as Path,
        context: AIS_CONTEXT
      })
      const fire = alertFixture({
        id: 'fire',
        path: 'engine.fire' as Path,
        context: AIS_CONTEXT
      })
      registry.providerUpdate(PROVIDER_PLUGIN, overheat)
      registry.providerUpdate(PROVIDER_PLUGIN, fire)
      expect(deltas.holdsActiveAlerts(AIS_CONTEXT)).to.equal(true)
      expect(deltas.holdsActiveAlerts(SELF_CONTEXT)).to.equal(false)

      registry.providerUpdate(PROVIDER_PLUGIN, {
        ...overheat,
        state: 'normal',
        clearReason: 'condition'
      })
      expect(deltas.holdsActiveAlerts(AIS_CONTEXT)).to.equal(true)

      registry.providerUpdate(PROVIDER_PLUGIN, {
        ...fire,
        state: 'normal',
        clearReason: 'acknowledged'
      })
      expect(deltas.holdsActiveAlerts(AIS_CONTEXT)).to.equal(false)
    })

    it('publishes an alert without a context on the self vessel', () => {
      registry.providerUpdate(PROVIDER_PLUGIN, alertFixture())

      expect(publishedAlerts()[0].context).to.equal(SELF_CONTEXT)
    })

    it('publishes the active set of a provider as it registers', () => {
      registry.unregister(PROVIDER_PLUGIN)
      const next = fakeProvider()

      registry.register(PROVIDER_PLUGIN, next)

      expect(next.callsTo('list')).to.have.lengthOf(1)
      expect(publishedAlerts().map((p) => p.alert.id)).to.deep.equal([
        'alert-1'
      ])
    })

    describe('across a provider change', () => {
      const OTHER_PLUGIN = 'other-provider-plugin'
      const x = alertFixture({ id: 'x', path: 'engine.overheat' as Path })
      const y = alertFixture({ id: 'y', path: 'engine.fire' as Path })
      const xLeaf = `${SELF_CONTEXT} alerts.engine.overheat`
      const yLeaf = `${SELF_CONTEXT} alerts.engine.fire`

      function providerHolding(...alerts: Alert[]): FakeProvider {
        const next = fakeProvider()
        next.list = () => alerts
        return next
      }

      function publishedPaths(): string[] {
        return publishedAlerts().map((p) => `${p.context} ${p.path}`)
      }

      beforeEach(() => {
        registry.providerUpdate(PROVIDER_PLUGIN, x)
        registry.providerUpdate(PROVIDER_PLUGIN, y)
        hub.events.length = 0
        hub.published.length = 0
      })

      it('keeps the mirrored alerts while no provider is registered', () => {
        registry.unregister(PROVIDER_PLUGIN)

        expect(hub.events).to.deep.equal([])
        expect(deltas.holdsActiveAlerts(SELF_CONTEXT)).to.equal(true)
      })

      // A `normal` value would tell every subscriber the condition is over,
      // and nothing has said so: the new provider just does not hold it.
      it('evicts what a new provider does not hold without publishing it', () => {
        registry.unregister(PROVIDER_PLUGIN)

        registry.register(OTHER_PLUGIN, providerHolding(y))

        expect(publishedPaths()).to.deep.equal([yLeaf])
        expect(hub.events).to.have.members([
          `cache - ${xLeaf}`,
          `model - ${xLeaf}`,
          'publish'
        ])
        expect(hub.events).to.have.lengthOf(3)
      })

      it('mirrors only the new provider set after an eviction', () => {
        registry.unregister(PROVIDER_PLUGIN)
        registry.register(OTHER_PLUGIN, providerHolding(y))
        registry.unregister(OTHER_PLUGIN)
        hub.events.length = 0

        registry.register(PROVIDER_PLUGIN, providerHolding())

        expect(hub.events).to.deep.equal([
          `cache - ${yLeaf}`,
          `model - ${yLeaf}`
        ])
      })

      it('evicts nothing when a provider restarts holding the same set', () => {
        registry.unregister(PROVIDER_PLUGIN)

        registry.register(PROVIDER_PLUGIN, providerHolding(x, y))

        expect(publishedPaths()).to.deep.equal([xLeaf, yLeaf])
        expect(hub.events).to.deep.equal(['publish', 'publish'])
      })

      it('evicts a mirrored alert held on the same path in another context', () => {
        registry.unregister(PROVIDER_PLUGIN)

        registry.register(
          OTHER_PLUGIN,
          providerHolding(y, { ...x, context: AIS_CONTEXT as Context })
        )

        expect(hub.events.filter((e) => e !== 'publish')).to.deep.equal([
          `cache - ${xLeaf}`,
          `model - ${xLeaf}`
        ])
        expect(deltas.holdsActiveAlerts(AIS_CONTEXT)).to.equal(true)
      })

      it('releases a context whose last mirrored alert was evicted', () => {
        const ais = { ...x, id: 'ais', context: AIS_CONTEXT as Context }
        registry.providerUpdate(PROVIDER_PLUGIN, ais)
        registry.unregister(PROVIDER_PLUGIN)

        registry.register(OTHER_PLUGIN, providerHolding(x, y))

        expect(deltas.holdsActiveAlerts(AIS_CONTEXT)).to.equal(false)
        expect(deltas.holdsActiveAlerts(SELF_CONTEXT)).to.equal(true)
      })
    })

    it('passes its own egress through the chain untouched', async () => {
      registry.providerUpdate(PROVIDER_PLUGIN, alertFixture())
      const own = hub.published[0].delta

      const passed = await ingest(own)

      expect(passed).to.have.lengthOf(1)
      expect(passed[0]).to.equal(own)
      expect(provider.calls).to.have.lengthOf(0)
    })

    it('treats a delta claiming the alerts API as its source as ingress', async () => {
      const spoofed = deltaWith(
        'alerts.engine.overheat',
        { priority: 'alarm', message: 'Hot' },
        ALERTS_API_SOURCE as SourceRef
      )

      const passed = await ingest(spoofed)

      expect(passed).to.have.lengthOf(0)
      expect(provider.callsTo('raise')).to.have.lengthOf(1)
    })

    it('stops publishing once stopped', async () => {
      await deltas.stop()

      registry.providerUpdate(PROVIDER_PLUGIN, alertFixture())
      registry.unregister(PROVIDER_PLUGIN)
      registry.register(PROVIDER_PLUGIN, fakeProvider())

      expect(hub.published).to.have.lengthOf(0)
    })
  })

  describe('ingress', () => {
    // A provider applies calls in the order it receives them, so a value
    // needs no earlier write to finish: a slow store would otherwise hold an
    // alarm back behind every repeat still being written.
    it('hands a value to the provider while an earlier one on its path is still being written', async () => {
      let release = (): void => {}
      provider.raise = async (...args) => {
        provider.calls.push({ method: 'raise', args })
        if (provider.callsTo('raise').length === 1) {
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return alertFixture()
      }

      hub.ingest(
        deltaWith('alerts.engine.overheat', {
          priority: 'warning',
          message: 'Hot: 95 C'
        })
      )
      hub.ingest(
        deltaWith('alerts.engine.overheat', {
          priority: 'alarm',
          message: 'Hot: 110 C'
        })
      )
      await new Promise((resolve) => setImmediate(resolve))

      try {
        const priorities = provider
          .callsTo('raise')
          .map((call) => (call.args[0] as { priority: string }).priority)
        expect(priorities).to.deep.equal(['warning', 'alarm'])
      } finally {
        release()
        await deltas.settled()
      }
    })

    it('raises an alert from a device delta, acting as its $source', async () => {
      await ingest(
        deltaWith('alerts.propulsion.port.oilPressureLow', {
          priority: 'alarm',
          message: 'Oil pressure low'
        })
      )

      const [call] = provider.callsTo('raise')
      expect(call.args).to.deep.equal([
        {
          path: 'propulsion.port.oilPressureLow',
          priority: 'alarm',
          message: 'Oil pressure low',
          context: SELF_CONTEXT
        },
        { $source: 'n2k-1' }
      ])
    })

    it('keeps the context of an alert on another vessel', async () => {
      await ingest(
        deltaWith(
          'alerts.collision.risk',
          { priority: 'warning', message: 'CPA' },
          'ais.1' as SourceRef,
          AIS_CONTEXT
        )
      )

      const [call] = provider.callsTo('raise')
      expect((call.args[0] as { context: string }).context).to.equal(
        AIS_CONTEXT
      )
    })

    it('clears the condition of the alert on the path for a null value', async () => {
      await ingest(
        deltaWith('alerts.engine.overheat', null, 'n2k-2' as SourceRef)
      )

      expect(provider.callsTo('getByPath')[0].args).to.deep.equal([
        'engine.overheat',
        SELF_CONTEXT
      ])
      const [clear] = provider.callsTo('clearCondition')
      expect(clear.args).to.deep.equal(['alert-1', { $source: 'n2k-2' }])
      expect(provider.callsTo('raise')).to.have.lengthOf(0)
    })

    // A Signal K connection to another server subscribes to all of its data,
    // its mirrored alerts included. Those report the other server's
    // lifecycle, which no source here can stand for.
    describe("another server's alert", () => {
      const mirrored = {
        id: 'remote-1',
        priority: 'alarm',
        message: 'Hot',
        latching: true,
        occurrence: 3
      }
      const states = [
        { state: 'unacknowledged', condition: true },
        { state: 'unacknowledged', condition: false },
        { state: 'acknowledged', condition: true },
        { state: 'normal', condition: false, clearReason: 'condition' },
        { state: 'normal', condition: false, clearReason: 'displaced' }
      ]

      for (const lifecycle of states) {
        it(`is ignored in state ${lifecycle.state}, ${lifecycle.clearReason ?? `condition ${String(lifecycle.condition)}`}`, async () => {
          const { result: passed } = await captureConsole(() =>
            ingest(
              deltaWith('alerts.engine.overheat', { ...mirrored, ...lifecycle })
            )
          )

          expect(passed).to.have.lengthOf(0)
          expect(provider.callsTo('raise')).to.have.lengthOf(0)
          expect(provider.callsTo('clearCondition')).to.have.lengthOf(0)
        })
      }

      it('is reported once per source', async () => {
        const { warnings } = await captureConsole(async () => {
          await ingest(deltaWith('alerts.engine.overheat', mirroredValue()))
          await ingest(deltaWith('alerts.engine.fire', mirroredValue()))
        })

        expect(warnings).to.have.lengthOf(1)
      })

      it('leaves a device alarm labelled with an id and a state to raise', async () => {
        await ingest(
          deltaWith('alerts.bilge.high', {
            id: 'a1',
            state: 'active',
            priority: 'alarm',
            message: 'Bilge high'
          })
        )

        expect(provider.callsTo('raise')).to.have.lengthOf(1)
      })

      it('is not held while no provider is registered', async () => {
        registry.unregister(PROVIDER_PLUGIN)
        await captureConsole(() =>
          ingest(deltaWith('alerts.engine.overheat', mirroredValue()))
        )
        const next = fakeProvider()

        registry.register(PROVIDER_PLUGIN, next)
        await deltas.settled()

        expect(next.callsTo('raise')).to.have.lengthOf(0)
        expect(next.callsTo('clearCondition')).to.have.lengthOf(0)
      })

      function mirroredValue(): Record<string, unknown> {
        return { ...mirrored, state: 'unacknowledged', condition: true }
      }
    })

    it('takes only the descriptive fields of a value', async () => {
      await ingest(
        deltaWith('alerts.engine.overheat', {
          state: 'acknowledged',
          acknowledgedBy: 'nobody',
          priority: 'alarm',
          message: 'Hot',
          group: 'engine',
          latching: true,
          references: ['propulsion.port.temperature'],
          data: { celsius: 110 }
        })
      )

      const [call] = provider.callsTo('raise')
      expect(call.args[0]).to.deep.equal({
        path: 'engine.overheat',
        priority: 'alarm',
        message: 'Hot',
        context: SELF_CONTEXT,
        group: 'engine',
        latching: true,
        references: ['propulsion.port.temperature'],
        data: { celsius: 110 }
      })
    })

    it('drops wrong-typed optional fields and still raises', async () => {
      await ingest(
        deltaWith('alerts.engine.overheat', {
          priority: 'alarm',
          message: 'Hot',
          group: 7,
          latching: 'yes',
          references: ['ok.path', 'not a path'],
          data: ['not', 'a', 'record']
        })
      )

      const [call] = provider.callsTo('raise')
      expect(call.args[0]).to.deep.equal({
        path: 'engine.overheat',
        priority: 'alarm',
        message: 'Hot',
        context: SELF_CONTEXT
      })
    })

    it('never lets an alerts value reach the model unmanaged', async () => {
      const passed = await ingest(
        deltaWith('alerts.engine.overheat', {
          priority: 'alarm',
          message: 'Hot'
        })
      )

      expect(passed).to.have.lengthOf(0)
    })

    it('leaves a delta that carries no alert value alone', () => {
      const delta = deltaWith('navigation.speedOverGround', 4.2)

      const passed = hub.ingest(delta)

      expect(passed).to.have.lengthOf(1)
      expect(passed[0]).to.equal(delta)
    })

    it('passes a path that merely starts with the word alerts', () => {
      const delta = deltaWith('alertsHistory.count', 3)

      expect(hub.ingest(delta)[0]).to.equal(delta)
    })

    it('keeps the non-alert values of a mixed delta', async () => {
      const delta = deltaWith('navigation.speedOverGround', 4.2)
      ;(delta.updates[0] as { values: unknown[] }).values.push({
        path: 'alerts.engine.overheat' as Path,
        value: { priority: 'alarm', message: 'Hot' } as never
      })

      const passed = await ingest(delta)

      expect(passed).to.have.lengthOf(1)
      const values = (
        passed[0].updates[0] as { values: Array<{ path: string }> }
      ).values
      expect(values.map((v) => v.path)).to.deep.equal([
        'navigation.speedOverGround'
      ])
      expect(provider.callsTo('raise')).to.have.lengthOf(1)
    })

    it('keeps meta on an update whose values are all alert paths', async () => {
      const passed = await ingest({
        context: SELF_CONTEXT as Context,
        updates: [
          {
            $source: 'n2k-1' as SourceRef,
            timestamp: '2026-09-01T12:00:00.000Z' as Timestamp,
            values: [
              {
                path: 'alerts.tank.low' as Path,
                value: { priority: 'caution', message: 'Low' } as never
              }
            ],
            meta: [
              {
                path: 'tanks.fuel.0.currentLevel' as Path,
                value: { units: 'ratio' }
              }
            ]
          }
        ]
      } as Delta)

      expect(passed).to.have.lengthOf(1)
      const update = passed[0].updates[0] as {
        values?: unknown
        meta?: unknown[]
      }
      expect(update.values).to.equal(undefined)
      expect(update.meta).to.have.lengthOf(1)
    })

    // A root-path value is merged key by key into the context, so an
    // `alerts` key in it would overwrite the whole alerts branch the
    // provider's state is mirrored in.
    it('strips the alerts key from a root-path value', async () => {
      const { result: passed, warnings } = await captureConsole(() =>
        ingest(
          deltaWith('', {
            name: 'Bounty',
            alerts: { engine: { overheat: { value: { state: 'normal' } } } }
          })
        )
      )

      expect(warnings).to.have.lengthOf(1)
      expect(passed).to.have.lengthOf(1)
      const [value] = (
        passed[0].updates[0] as { values: Array<{ value: unknown }> }
      ).values
      expect(value.value).to.deep.equal({ name: 'Bounty' })
      expect(provider.calls).to.have.lengthOf(0)
    })

    it('drops a root-path value that carries only alerts', async () => {
      const { result: passed } = await captureConsole(() =>
        ingest(deltaWith('', { alerts: {} }))
      )

      expect(passed).to.have.lengthOf(0)
    })

    describe('while no provider is registered', () => {
      const raise = { priority: 'alarm', message: 'Hot' }

      beforeEach(() => {
        registry.unregister(PROVIDER_PLUGIN)
      })

      // A source sends its clear once, so a clear that arrives while the
      // provider restarts must still reach the provider that comes back.
      it('hands the last value of each path to the next provider', async () => {
        const passed = await ingest(deltaWith('alerts.engine.overheat', raise))
        await ingest(deltaWith('alerts.engine.overheat', null))
        await ingest(deltaWith('alerts.engine.fire', raise))
        const next = fakeProvider()

        registry.register(PROVIDER_PLUGIN, next)
        await deltas.settled()

        expect(passed).to.have.lengthOf(0)
        expect(next.callsTo('clearCondition')).to.have.lengthOf(1)
        const raises = next.callsTo('raise')
        expect(raises).to.have.lengthOf(1)
        expect(raises[0].args[0]).to.include({ path: 'engine.fire' })
        expect(registry.status().droppedWhileUnavailable).to.equal(0)
      })

      it('hands the held values over before publishing the active set', async () => {
        await ingest(deltaWith('alerts.engine.fire', raise))
        const next = fakeProvider()

        registry.register(PROVIDER_PLUGIN, next)
        await deltas.settled()

        expect(next.calls.map((call) => call.method)).to.deep.equal([
          'raise',
          'list'
        ])
        expect(publishedAlerts()).to.have.lengthOf(1)
      })

      it('announces the provider once the handover has published', async () => {
        await ingest(deltaWith('alerts.engine.fire', raise))
        const next = fakeProvider()
        let release = (): void => {}
        next.raise = async (...args) => {
          next.calls.push({ method: 'raise', args })
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return alertFixture()
        }
        hub.announcedAfter.length = 0

        registry.register(PROVIDER_PLUGIN, next)
        await new Promise((resolve) => setImmediate(resolve))
        const announcedEarly = hub.announcedAfter.length > 0
        release()
        await deltas.settled()
        await new Promise((resolve) => setImmediate(resolve))

        expect(announcedEarly).to.equal(false)
        expect(hub.announcedAfter).to.deep.equal([hub.published.length])
        expect(hub.published).to.have.lengthOf(1)
      })

      it('announces the provider when its active set cannot be read', async () => {
        await ingest(deltaWith('alerts.engine.fire', raise))
        const next = fakeProvider()
        next.list = () => {
          throw new Error('list failed')
        }
        hub.announcedAfter.length = 0
        const unhandled: unknown[] = []
        const onUnhandled = (reason: unknown) => unhandled.push(reason)
        process.on('unhandledRejection', onUnhandled)

        try {
          registry.register(PROVIDER_PLUGIN, next)
          await deltas.settled()
          await new Promise((resolve) => setImmediate(resolve))
        } finally {
          process.off('unhandledRejection', onUnhandled)
        }

        expect(unhandled).to.deep.equal([])
        expect(hub.announcedAfter).to.have.lengthOf(1)
      })

      it('announces a provider registered again only after its own handover', async () => {
        await ingest(deltaWith('alerts.engine.fire', raise))
        const next = fakeProvider()
        const releases: Array<() => void> = []
        next.raise = async (...args) => {
          next.calls.push({ method: 'raise', args })
          await new Promise<void>((resolve) => releases.push(resolve))
          return alertFixture()
        }
        registry.register(PROVIDER_PLUGIN, next)
        await new Promise((resolve) => setImmediate(resolve))
        registry.unregister(PROVIDER_PLUGIN)
        hub.ingest(deltaWith('alerts.engine.smoke', raise))
        await new Promise((resolve) => setImmediate(resolve))
        registry.register(PROVIDER_PLUGIN, next)
        await new Promise((resolve) => setImmediate(resolve))
        hub.announcedAfter.length = 0

        releases[0]()
        await new Promise((resolve) => setImmediate(resolve))
        const announcedEarly = hub.announcedAfter.length > 0
        releases[1]()
        await deltas.settled()
        await new Promise((resolve) => setImmediate(resolve))

        expect(announcedEarly).to.equal(false)
        expect(hub.announcedAfter).to.have.lengthOf(1)
      })

      it('hands a held value over once', async () => {
        await ingest(deltaWith('alerts.engine.fire', raise))
        registry.register(PROVIDER_PLUGIN, fakeProvider())
        await deltas.settled()
        registry.unregister(PROVIDER_PLUGIN)
        const next = fakeProvider()

        registry.register(PROVIDER_PLUGIN, next)
        await deltas.settled()

        expect(next.callsTo('raise')).to.have.lengthOf(0)
      })

      it('keeps a held momentary event over the clear that follows it', async () => {
        await ingest(
          deltaWith('alerts.bilge.high', { ...raise, latching: true })
        )
        await ingest(deltaWith('alerts.bilge.high', null))
        const next = fakeProvider()

        registry.register(PROVIDER_PLUGIN, next)
        await deltas.settled()

        const raises = next.callsTo('raise')
        expect(raises).to.have.lengthOf(1)
        expect(raises[0].args[0]).to.include({ latching: true })
      })

      it('keeps a held raise over a report that does not describe an alert', async () => {
        await ingest(deltaWith('alerts.engine.fire', raise))
        await captureConsole(() =>
          ingest(deltaWith('alerts.engine.fire', { priority: 'bogus' }))
        )
        const next = fakeProvider()

        registry.register(PROVIDER_PLUGIN, next)
        await deltas.settled()

        const raises = next.callsTo('raise')
        expect(raises).to.have.lengthOf(1)
        expect(raises[0].args[0]).to.include({ priority: 'alarm' })
      })

      it('spends none of its limit on values whose path is not usable', async () => {
        await captureConsole(async () => {
          for (let i = 0; i < MAX_HELD_VALUES; i++) {
            await ingest(deltaWith(`alerts.engine..e${i}`, raise))
          }
        })
        await ingest(deltaWith('alerts.engine.fire', raise))
        const next = fakeProvider()

        registry.register(PROVIDER_PLUGIN, next)
        await deltas.settled()

        expect(registry.status().droppedWhileUnavailable).to.equal(0)
        expect(next.callsTo('raise')).to.have.lengthOf(1)
      })

      it('publishes the active set without waiting for other paths', async () => {
        await ingest(deltaWith('alerts.engine.fire', raise))
        const next = fakeProvider()
        let release = (): void => {}
        next.raise = async (...args) => {
          next.calls.push({ method: 'raise', args })
          if (args[0] && (args[0] as { path: string }).path === 'engine.slow') {
            await new Promise<void>((resolve) => {
              release = resolve
            })
          }
          return alertFixture()
        }

        registry.register(PROVIDER_PLUGIN, next)
        hub.ingest(deltaWith('alerts.engine.slow', raise))
        await new Promise((resolve) => setImmediate(resolve))

        try {
          expect(next.callsTo('list')).to.have.lengthOf(1)
        } finally {
          release()
          await deltas.settled()
        }
      })

      // With no provider to hold it, the active set is empty, and publishing
      // it would take every mirrored alert out of the model.
      it('evicts nothing when the provider leaves during a handover', async () => {
        registry.register(PROVIDER_PLUGIN, provider)
        registry.providerUpdate(PROVIDER_PLUGIN, alertFixture())
        registry.unregister(PROVIDER_PLUGIN)
        await ingest(deltaWith('alerts.engine.fire', raise))
        hub.events.length = 0
        const next = fakeProvider()
        let release = (): void => {}
        next.raise = async (...args) => {
          next.calls.push({ method: 'raise', args })
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return alertFixture()
        }

        registry.register(PROVIDER_PLUGIN, next)
        await new Promise((resolve) => setImmediate(resolve))
        registry.unregister(PROVIDER_PLUGIN)
        release()
        await deltas.settled()

        expect(next.callsTo('list')).to.have.lengthOf(0)
        expect(hub.events).to.deep.equal([])
      })

      it('publishes a successor set only once its own held values apply', async () => {
        function blockingProvider(): {
          provider: FakeProvider
          release: () => void
        } {
          const blocked = fakeProvider()
          const gate = { release: (): void => {} }
          blocked.raise = async (...args) => {
            blocked.calls.push({ method: 'raise', args })
            await new Promise<void>((resolve) => {
              gate.release = resolve
            })
            return alertFixture()
          }
          return {
            provider: blocked,
            release: () => gate.release()
          }
        }
        await ingest(deltaWith('alerts.engine.fire', raise))
        const first = blockingProvider()
        registry.register(PROVIDER_PLUGIN, first.provider)
        await new Promise((resolve) => setImmediate(resolve))
        registry.unregister(PROVIDER_PLUGIN)
        const second = blockingProvider()
        hub.ingest(deltaWith('alerts.engine.smoke', raise))
        await new Promise((resolve) => setImmediate(resolve))
        registry.register(PROVIDER_PLUGIN, second.provider)
        await new Promise((resolve) => setImmediate(resolve))
        first.release()
        await new Promise((resolve) => setImmediate(resolve))

        try {
          expect(second.provider.callsTo('list')).to.have.lengthOf(0)
        } finally {
          second.release()
          await deltas.settled()
        }
        expect(second.provider.callsTo('list')).to.have.lengthOf(1)
      })

      it('drops and counts a value for a new path once it holds its limit', async () => {
        for (let i = 0; i < MAX_HELD_VALUES; i++) {
          await ingest(deltaWith(`alerts.engine.e${i}`, raise))
        }
        await ingest(deltaWith('alerts.engine.e0', null))
        await ingest(deltaWith('alerts.engine.overLimit', raise))

        expect(registry.status().droppedWhileUnavailable).to.equal(1)
        expect(provider.calls).to.have.lengthOf(0)
      })
    })

    it('calls the provider for a raise and a clear in the order they arrived', async () => {
      const order: string[] = []
      provider.raise = async (request) => {
        order.push('raise')
        await new Promise((resolve) => setTimeout(resolve, 5))
        return alertFixture({ path: request.path })
      }
      provider.clearCondition = async () => {
        order.push('clear')
        return {
          alert: alertFixture(),
          cleared: true,
          previousState: 'unacknowledged'
        }
      }

      hub.ingest(
        deltaWith('alerts.engine.overheat', {
          priority: 'alarm',
          message: 'Hot'
        })
      )
      hub.ingest(deltaWith('alerts.engine.overheat', null))
      await deltas.settled()

      expect(order).to.deep.equal(['raise', 'clear'])
    })

    it('reports a provider refusal once per source and path', async () => {
      provider.raise = async () => {
        throw new AlertLimitReachedError(1)
      }
      const value = { priority: 'alarm', message: 'Hot' }

      const { warnings, errors } = await captureConsole(async () => {
        await ingest(deltaWith('alerts.engine.overheat', value))
        await ingest(deltaWith('alerts.engine.overheat', value))
      })

      expect(errors).to.have.lengthOf(0)
      expect(warnings).to.have.lengthOf(1)
    })

    it('drops a value whose path is not usable', async () => {
      const { result: passed, warnings } = await captureConsole(() =>
        ingest(
          deltaWith('alerts.engine..overheat', {
            priority: 'alarm',
            message: 'Hot'
          })
        )
      )

      expect(passed).to.have.lengthOf(0)
      expect(warnings).to.have.lengthOf(1)
      expect(provider.calls).to.have.lengthOf(0)
    })

    it('drops a value whose path reaches an object prototype', async () => {
      const { warnings } = await captureConsole(() =>
        ingest(
          deltaWith('alerts.engine.constructor', {
            priority: 'alarm',
            message: 'Hot'
          })
        )
      )

      expect(warnings).to.have.lengthOf(1)
      expect(provider.calls).to.have.lengthOf(0)
    })

    it('takes the bare alerts path out of the chain rather than passing it on', async () => {
      const { result: passed, warnings } = await captureConsole(() =>
        ingest(deltaWith('alerts', { priority: 'alarm' }))
      )

      expect(passed).to.have.lengthOf(0)
      expect(warnings).to.have.lengthOf(1)
      expect(provider.calls).to.have.lengthOf(0)
    })

    it('drops a value whose description is oversized', async () => {
      const { warnings } = await captureConsole(async () => {
        await ingest(
          deltaWith('alerts.engine.overheat', {
            priority: 'alarm',
            message: 'x'.repeat(1001)
          })
        )
        await ingest(
          deltaWith('alerts.engine.fire', {
            priority: 'alarm',
            message: 'Fire',
            data: { blob: 'x'.repeat(5000) }
          })
        )
        await ingest(
          deltaWith(
            'alerts.collision.risk',
            { priority: 'warning', message: 'CPA' },
            'ais.1' as SourceRef,
            `vessels.${'c'.repeat(256)}`
          )
        )
      })

      expect(warnings).to.have.lengthOf(3)
      expect(provider.callsTo('raise')).to.have.lengthOf(0)
    })

    it('drops a value that does not describe an alert', async () => {
      await captureConsole(async () => {
        await ingest(deltaWith('alerts.engine.overheat', { message: 'Hot' }))
        await ingest(deltaWith('alerts.engine.overheat', 'just a string'))
        await ingest(
          deltaWith('alerts.engine.overheat', {
            priority: 'panic',
            message: 'Hot'
          })
        )
      })

      expect(provider.callsTo('raise')).to.have.lengthOf(0)
    })

    it('forgets its oldest suppressed report rather than growing without limit', async () => {
      const unusable = { notADescription: true }
      const firstPath = 'alerts.probe.p0'

      const { warnings } = await captureConsole(async () => {
        for (let i = 0; i <= MAX_SUPPRESSED_REPORTS; i++) {
          hub.ingest(deltaWith(`alerts.probe.p${String(i)}`, unusable))
        }
        await deltas.settled()
      })
      expect(warnings).to.have.lengthOf(MAX_SUPPRESSED_REPORTS + 1)

      // The first path's key was evicted to make room, so its source is heard
      // from once more instead of being suppressed for the life of the process.
      const { warnings: again } = await captureConsole(() =>
        ingest(deltaWith(firstPath, unusable))
      )
      expect(again).to.have.lengthOf(1)
    })

    it('leaves the chain once stopped, and joins it once per start', async () => {
      await deltas.stop()
      expect(hub.handlers).to.have.lengthOf(0)

      deltas = new AlertDeltas(hub, registry)
      deltas.start()
      expect(hub.handlers).to.have.lengthOf(1)
    })
  })
})

// Against a booted server: the cache, the full model and the WS replay are
// the server's own, so a test that faked them would pass whatever they do.
describe('alerts deltas in the data model', () => {
  const ACTIVE_PATH = 'engine.overheat'
  const RESOLVED_PATH = 'engine.fire'
  const REPLAY_SETTLE_MS = 500

  let server: Awaited<ReturnType<typeof startServer>>
  let registry: AlertsApiRegistry

  beforeEach(async () => {
    server = await startServer()
    const app = (
      server.server as unknown as {
        app: {
          alertsApiRegistry: AlertsApiRegistry
          stopPlugin(id: string): Promise<void>
        }
      }
    ).app
    // The bundled provider is enabled by default and registers once its
    // store opens, racing the fake for the slot.
    await app.stopPlugin(BUNDLED_PROVIDER)
    registry = app.alertsApiRegistry
    registry.register(PROVIDER_PLUGIN, fakeProvider())
  })

  afterEach(async () => {
    await server.stop()
  })

  /** The paths a new self subscriber is sent from the cache. */
  async function replayedPaths(): Promise<string[]> {
    const ws = new WsPromiser(
      server.host.replace('http', 'ws') +
        '/signalk/v1/stream?subscribe=self&metaDeltas=none'
    )
    try {
      // The hello, then the replay of the cache.
      await ws.nthMessage(2)
      await new Promise((resolve) => setTimeout(resolve, REPLAY_SETTLE_MS))
      return (ws.parsedMessages() as Delta[]).flatMap((delta) =>
        (delta.updates ?? []).flatMap((update) =>
          'values' in update ? update.values.map((v) => v.path) : []
        )
      )
    } finally {
      ws.close()
    }
  }

  // An AIS target whose only data is an active alert stops sending
  // position reports long before the alert ends; pruning its context would
  // take the alert out of the model while the provider still holds it.
  it('keeps a context holding an active alert through a prune', async () => {
    const app = (
      server.server as unknown as {
        app: {
          alertDeltas: { holdsActiveAlerts(context: string): boolean }
          deltaCache: {
            lastModifieds: Record<string, number>
            pruneContexts(s: number, keep: (c: string) => boolean): void
          }
          signalk: {
            pruneContexts(s: number, keep: (c: string) => boolean): void
            retrieve(): { vessels: Record<string, unknown> }
          }
        }
      }
    ).app
    const ONE_HOUR_SECONDS = 3600
    const ages = app.signalk as unknown as {
      lastModifieds: Record<string, number>
    }
    const prune = () => {
      // Aged by hand: a real sweep needs an hour of silence.
      ages.lastModifieds[AIS_CONTEXT] = 0
      app.deltaCache.lastModifieds[AIS_CONTEXT] = 0
      const keep = (context: string) =>
        app.alertDeltas.holdsActiveAlerts(context)
      app.signalk.pruneContexts(ONE_HOUR_SECONDS, keep)
      app.deltaCache.pruneContexts(ONE_HOUR_SECONDS, keep)
    }
    const aisId = AIS_CONTEXT.slice('vessels.'.length)
    const alert = alertFixture({ context: AIS_CONTEXT })

    registry.providerUpdate(PROVIDER_PLUGIN, alert)
    prune()
    expect(app.signalk.retrieve().vessels).to.have.property(aisId)

    registry.providerUpdate(PROVIDER_PLUGIN, {
      ...alert,
      state: 'normal',
      clearReason: 'condition'
    })
    prune()
    expect(app.signalk.retrieve().vessels).to.not.have.property(aisId)
  })

  it('does not replay a resolved alert to a new subscriber', async () => {
    registry.providerUpdate(
      PROVIDER_PLUGIN,
      alertFixture({ id: 'active', path: ACTIVE_PATH as Path })
    )
    registry.providerUpdate(
      PROVIDER_PLUGIN,
      alertFixture({ id: 'resolved', path: RESOLVED_PATH as Path })
    )
    registry.providerUpdate(
      PROVIDER_PLUGIN,
      alertFixture({
        id: 'resolved',
        path: RESOLVED_PATH as Path,
        state: 'normal',
        clearReason: 'condition'
      })
    )

    const replayed = await replayedPaths()
    // Control: the active alert is replayed, so the resolved one's
    // absence is the eviction rather than a replay that sent nothing.
    expect(replayed).to.include(`alerts.${ACTIVE_PATH}`)
    expect(replayed).to.not.include(`alerts.${RESOLVED_PATH}`)

    const model = await server.selfGetJsonV1('alerts')
    expect(Object.keys(model.engine)).to.deep.equal(['overheat'])
  })

  it('evicts what a new provider does not hold from the model and replay', async () => {
    const kept = alertFixture({ id: 'kept', path: ACTIVE_PATH as Path })
    registry.providerUpdate(PROVIDER_PLUGIN, kept)
    registry.providerUpdate(
      PROVIDER_PLUGIN,
      alertFixture({ id: 'dropped', path: RESOLVED_PATH as Path })
    )
    registry.unregister(PROVIDER_PLUGIN)
    const next = fakeProvider()
    next.list = () => [kept]

    registry.register('other-provider-plugin', next)

    const replayed = await replayedPaths()
    expect(replayed).to.include(`alerts.${ACTIVE_PATH}`)
    expect(replayed).to.not.include(`alerts.${RESOLVED_PATH}`)

    const model = await server.selfGetJsonV1('alerts')
    expect(Object.keys(model.engine)).to.deep.equal(['overheat'])
  })

  it('keeps an active alert nested under one that resolves', async () => {
    const parent = alertFixture({ id: 'parent', path: ACTIVE_PATH as Path })
    const child = alertFixture({
      id: 'child',
      path: `${ACTIVE_PATH}.severe` as Path
    })
    registry.providerUpdate(PROVIDER_PLUGIN, parent)
    registry.providerUpdate(PROVIDER_PLUGIN, child)

    registry.providerUpdate(PROVIDER_PLUGIN, {
      ...parent,
      state: 'normal',
      clearReason: 'condition'
    })

    const replayed = await replayedPaths()
    expect(replayed).to.include(`alerts.${child.path}`)
    expect(replayed).to.not.include(`alerts.${ACTIVE_PATH}`)
    const model = await server.selfGetJsonV1('alerts')
    expect(Object.keys(model.engine.overheat)).to.deep.equal(['severe'])
    expect(model.engine.overheat.severe.value.id).to.equal('child')
  })

  // The model keeps a path's value under a `value` key, so an alert one
  // level below at `<path>.value` is written into the parent's value.
  it("leaves the provider's alert intact when a child path collides with its value", () => {
    const parent = alertFixture({ id: 'parent', path: ACTIVE_PATH as Path })
    const child = alertFixture({
      id: 'child',
      path: `${ACTIVE_PATH}.value` as Path
    })
    const held = structuredClone(parent)

    registry.providerUpdate(PROVIDER_PLUGIN, parent)
    registry.providerUpdate(PROVIDER_PLUGIN, child)

    expect(parent).to.deep.equal(held)
  })
})
