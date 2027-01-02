import { expect } from 'chai'
import { EventEmitter } from 'node:events'
import Module from 'node:module'
import { mock } from 'node:test'
import { LocalBLEProvider } from '../src/api/ble/localProvider'

/**
 * A GATT connection made through the local provider must learn that its link
 * is gone, whether BlueZ lost it or bluetoothd itself went away. Without that a
 * plugin keeps writing over a dead link, never reconnects, and the connection
 * slot stays taken.
 *
 * The provider is driven through the real node-ble Device/GattServer classes
 * on top of a fake D-Bus: whether 'disconnect' is delivered depends on how
 * the provider and node-ble interact, which a hand-written Device double
 * would simply assume.
 */

const MAC = 'AA:BB:CC:DD:EE:FF'
const ADAPTER = 'hci0'
const DEVICE_NODE = 'dev_AA_BB_CC_DD_EE_FF'
const DEVICE_PATH = `/org/bluez/${ADAPTER}/${DEVICE_NODE}`
const SERVICE_UUID = '0000ff00-0000-1000-8000-00805f9b34fb'
const NOTIFY_UUID = '0000ff01-0000-1000-8000-00805f9b34fb'
const MAX_SLOTS = 3
// Covers the provider's first reconnect backoff
const RECONNECT_TEST_TIMEOUT_MS = 15000
// Covers the provider's device-watch interval, which also resumes discovery
const RESUME_TEST_TIMEOUT_MS = 15000
const RESUME_POLL_MS = 100
// Two device-watch ticks, and well inside the test's timeout
const RESUME_DEADLINE_MS = 11000
// Long enough for one device-watch tick to have run
const WATCH_TICK_MS = 5500
// Polling for the provider's cleanup disconnect, ending before the timeout
const CLEANUP_POLL_MS = 100
const CLEANUP_MARGIN_MS = 3000
// A setup that waits on a dead link would otherwise run into mocha's default
const SETUP_TEST_TIMEOUT_MS = 5000
// The provider's deadline for each connectGATT() setup step, run down on
// mocked timers by the tests that run into it
const SETUP_DEADLINE_MS = 60000
// The provider's reconnect backoff: 5 s, then 10 s
const FIRST_RECONNECT_MS = 5000
const SECOND_RECONNECT_MS = 10000
// A hung Connect and its hung cleanup Disconnect each take one deadline
const DEADLINE_ROUNDS = 4
const WRITE_INTERVAL_MS = 10
// Waiting for a write, well inside mocha's default timeout
const WRITE_POLL_MS = 5
const WRITE_DEADLINE_MS = 1000
// Waiting for discovery to be resumed, which happens after the call that ends
// a pause has returned
const DISCOVERY_POLL_MS = 5
const DISCOVERY_DEADLINE_MS = 1000
// The longest one connection's setup holds discovery off
const DISCOVERY_PAUSE_MAX_MS = 60000
// A D-Bus round trip long enough for calls from two connections to overlap
const DISCOVERY_CALL_LATENCY_MS = 5
// Enough event-loop turns for the provider's pending D-Bus work to run
const SETTLE_TURNS = 20
// The provider's limit on how long closing a session waits for its device
const CLOSE_SETTLE_MS = 10000

const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties'
const DEVICE_IFACE = 'org.bluez.Device1'
const BUS_DAEMON = 'org.freedesktop.DBus'

type Props = Record<string, unknown>

const OBJECTS: Record<string, Record<string, Props>> = {
  [DEVICE_PATH]: { [DEVICE_IFACE]: { ServicesResolved: true } },
  [`${DEVICE_PATH}/service0001`]: {
    'org.bluez.GattService1': { UUID: SERVICE_UUID }
  },
  [`${DEVICE_PATH}/service0001/char0002`]: {
    'org.bluez.GattCharacteristic1': { UUID: NOTIFY_UUID }
  }
}

// Every proxy gets its own Properties endpoint, as with dbus-next, so that one
// proxy dropping its listeners leaves the other subscribers of that path alone.
class FakeBus extends EventEmitter {
  disconnectCalls = 0
  writeTypes: string[] = []
  servicesResolved = true
  // Leaves Disconnect calls unanswered, as a wedged bluetoothd would
  hangDisconnect = false
  // Fails Connect calls once they are let through
  failConnect = false
  // Leaves reads of a GATT service's UUID unanswered, for a bluetoothd that
  // wedges while node-ble enumerates the resolved services
  hangServiceRead = false
  // Lets a test lose the link at a chosen point of the connection setup
  onServicesResolvedRead?: () => void
  onStartNotify?: () => void
  onConnect?: () => void
  private readonly busDaemon = new EventEmitter()
  private readonly subscribers = new Map<string, Set<EventEmitter>>()
  private connectGate?: Promise<void>
  private disconnectGate?: Promise<void>
  private connectStarted?: () => void
  private servicesResolvedGate?: Promise<void>

  async getProxyObject(service: string, path: string) {
    if (service === BUS_DAEMON) {
      return { nodes: [], getInterface: () => this.busDaemon }
    }
    return {
      nodes: Object.keys(OBJECTS).filter((p) => p.startsWith(`${path}/`)),
      getInterface: (iface: string) =>
        iface === PROPERTIES_IFACE
          ? this.propertiesProxy(path)
          : {
              Connect: async () => {
                this.onConnect?.()
                this.connectStarted?.()
                await this.connectGate
                if (this.failConnect) throw new Error('Connection refused')
              },
              // As BlueZ does, signals the change before replying to the call
              Disconnect: async () => {
                this.disconnectCalls++
                if (this.hangDisconnect) return new Promise<void>(() => {})
                await this.disconnectGate
                this.loseLink()
              },
              StartNotify: async () => {
                this.onStartNotify?.()
              },
              WriteValue: async (
                _data: number[],
                options: { type: { value: string } }
              ) => {
                this.writeTypes.push(options.type.value)
              },
              ReadValue: async () => []
            }
    }
  }

  // Keeps Connect calls pending until release(), so a test can act while the
  // link is still coming up; `connecting` resolves once a call is in flight.
  holdConnect() {
    let release: () => void = () => undefined
    this.connectGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const connecting = new Promise<void>((resolve) => {
      this.connectStarted = resolve
    })
    return { connecting, release }
  }

  // Keeps Disconnect calls pending until the returned function is called
  holdDisconnect() {
    let release: () => void = () => undefined
    this.disconnectGate = new Promise<void>((resolve) => {
      release = resolve
    })
    return release
  }

  holdServicesResolvedRead() {
    let release: () => void = () => undefined
    this.servicesResolvedGate = new Promise<void>((resolve) => {
      release = resolve
    })
    return release
  }

  // Lets later Connect calls through while an earlier held one stays pending
  stopHoldingConnect() {
    this.connectGate = undefined
  }

  private propertiesProxy(path: string) {
    const proxy = Object.assign(new EventEmitter(), {
      Get: async (iface: string, name: string) => {
        if (name === 'ServicesResolved') {
          this.onServicesResolvedRead?.()
          await this.servicesResolvedGate
          return { value: this.servicesResolved }
        }
        if (this.hangServiceRead && iface === 'org.bluez.GattService1') {
          return new Promise<never>(() => {})
        }
        return { value: OBJECTS[path]?.[iface]?.[name] }
      }
    })
    const forPath = this.subscribers.get(path) ?? new Set<EventEmitter>()
    forPath.add(proxy)
    this.subscribers.set(path, forPath)
    return proxy
  }

  // The two ownership changes the bus daemon reports for a restart
  restartBluetoothd() {
    this.busDaemon.emit('NameOwnerChanged', 'org.bluez', ':1.10', '')
    this.busDaemon.emit('NameOwnerChanged', 'org.bluez', '', ':1.11')
  }

  // PropertiesChanged listeners still subscribed to the device
  deviceListeners() {
    let count = 0
    for (const proxy of this.subscribers.get(DEVICE_PATH) ?? []) {
      count += proxy.listenerCount('PropertiesChanged')
    }
    return count
  }

  loseLink() {
    for (const proxy of this.subscribers.get(DEVICE_PATH) ?? []) {
      proxy.emit(
        'PropertiesChanged',
        DEVICE_IFACE,
        { Connected: { value: false } },
        []
      )
    }
  }
}

// Module.prototype.require is not in @types/node's public surface, so the
// patch point is described structurally rather than reached through `any`.
type Requirer = (this: unknown, id: string, ...rest: unknown[]) => unknown
const patchable = Module as unknown as { prototype: { require: Requirer } }
const realRequire: Requirer = patchable.prototype.require

type DeviceCtor = new (dbus: FakeBus, adapter: string, device: string) => object
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Device = require('@naugehyde/node-ble/src/Device') as DeviceCtor

const startProvider = async () => {
  const bus = new FakeBus()
  const adapterCalls: string[] = []
  const adapter = {
    isPowered: async () => true,
    devices: async () => [],
    helper: {
      callMethod: async (method: string) => {
        adapterCalls.push(method)
      }
    },
    // A fresh Device per lookup, as node-ble's Adapter.waitDevice() returns
    waitDevice: async () => new Device(bus, ADAPTER, DEVICE_NODE)
  }
  const provider = await initProvider(bus, adapter)
  return { provider, bus, adapterCalls }
}

// An adapter with bluetoothd's discovery semantics: each call takes effect in
// the order sent, after one D-Bus round trip, and StopDiscovery without a
// discovery session fails as BlueZ's "No discovery started" does
const startProviderWithDiscoveryState = async (latencyMs = 0) => {
  const bus = new FakeBus()
  const state = {
    discovering: false,
    discoveringAtWaitDevice: [] as boolean[],
    calls: [] as string[]
  }
  const roundTrip = () =>
    new Promise<void>((resolve) =>
      latencyMs === 0 ? setImmediate(resolve) : setTimeout(resolve, latencyMs)
    )
  const adapter = {
    isPowered: async () => true,
    devices: async () => [],
    helper: {
      callMethod: async (method: string) => {
        await roundTrip()
        if (method === 'StartDiscovery') state.discovering = true
        if (method === 'StopDiscovery') {
          if (!state.discovering) {
            state.calls.push(`${method}!`)
            throw new Error('No discovery started')
          }
          state.discovering = false
        }
        state.calls.push(method)
      }
    },
    waitDevice: async () => {
      state.discoveringAtWaitDevice.push(state.discovering)
      return new Device(bus, ADAPTER, DEVICE_NODE)
    }
  }
  const provider = await initProvider(bus, adapter)
  return { provider, bus, state }
}

const initProvider = async (bus: FakeBus, adapter: object) => {
  const provider = new LocalBLEProvider(ADAPTER, MAX_SLOTS)

  patchable.prototype.require = function (
    this: unknown,
    id: string,
    ...rest: unknown[]
  ) {
    if (id === '@naugehyde/node-ble') {
      return {
        createBluetooth: () => ({
          bluetooth: { dbus: bus, getAdapter: async () => adapter },
          destroy: () => undefined
        })
      }
    }
    return realRequire.call(this, id, ...rest)
  }
  let ready: Promise<void>
  try {
    // node-ble is required synchronously at the start of init()
    ready = provider.init()
  } finally {
    patchable.prototype.require = realRequire
  }
  await ready
  return provider
}

// Runs a connectGATT() on mocked timers, advancing them past the provider's
// setup deadline each time its pending D-Bus work has had a chance to arm one
const flushImmediates = async () => {
  for (let j = 0; j < 20; j++) await new Promise((r) => setImmediate(r))
}

const connectPastDeadlines = async (
  provider: LocalBLEProvider,
  connect: () => Promise<unknown> = () => provider.connectGATT(MAC)
): Promise<Error | undefined> => {
  let settled = false
  const outcome = connect()
    .then(
      () => undefined,
      (e: Error) => e
    )
    .finally(() => {
      settled = true
    })
  for (let i = 0; i < DEADLINE_ROUNDS && !settled; i++) {
    for (let j = 0; j < 20; j++) await new Promise((r) => setImmediate(r))
    mock.timers.tick(SETUP_DEADLINE_MS)
  }
  return outcome
}

describe('Local BLE provider GATT link loss', () => {
  let provider: LocalBLEProvider | undefined

  afterEach(() => {
    mock.timers.reset()
    provider?.shutdown()
    provider = undefined
  })

  it('tells a connectGATT() connection and frees its slot', async () => {
    const started = await startProvider()
    provider = started.provider
    const conn = await provider.connectGATT(MAC)
    let disconnects = 0
    conn.onDisconnect(() => disconnects++)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS - 1)

    started.bus.loseLink()

    expect(conn.connected).to.equal(false)
    expect(disconnects).to.equal(1)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('does not report an intended connectGATT() disconnect as a lost link', async () => {
    const started = await startProvider()
    provider = started.provider
    const conn = await provider.connectGATT(MAC)
    let disconnects = 0
    conn.onDisconnect(() => disconnects++)

    await conn.disconnect()

    expect(conn.connected).to.equal(false)
    expect(disconnects).to.equal(0)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('reports a link loss only to the connection that had the link', async () => {
    const started = await startProvider()
    provider = started.provider
    const first = await provider.connectGATT(MAC)
    let firstDisconnects = 0
    first.onDisconnect(() => firstDisconnects++)
    started.bus.loseLink()

    const second = await provider.connectGATT(MAC)
    let secondDisconnects = 0
    second.onDisconnect(() => secondDisconnects++)
    started.bus.loseLink()

    expect(firstDisconnects).to.equal(1)
    expect(secondDisconnects).to.equal(1)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('reconnects a subscribeGATT() session and reports each loss once', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    let disconnects = 0
    handle.onDisconnect(() => disconnects++)
    const reconnected = new Promise<void>((resolve) =>
      handle.onConnect(resolve)
    )

    started.bus.loseLink()
    expect(handle.connected).to.equal(false)
    expect(disconnects).to.equal(1)

    await reconnected
    expect(handle.connected).to.equal(true)

    started.bus.loseLink()
    expect(disconnects).to.equal(2)

    await handle.close()
  })

  it('does not report its own cleanup after a failed reconnect as a link loss', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID, notify: [NOTIFY_UUID] },
      () => undefined
    )
    let disconnects = 0
    handle.onDisconnect(() => disconnects++)
    bus.loseLink()
    expect(disconnects).to.equal(1)

    // The reconnect gets its link, then fails setup with that link still up,
    // so the provider disconnects it itself
    bus.onStartNotify = () => {
      throw new Error('ATT error 0x0e')
    }
    const deadline = Date.now() + RECONNECT_TEST_TIMEOUT_MS - CLEANUP_MARGIN_MS
    while (bus.disconnectCalls < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CLEANUP_POLL_MS))
    }

    expect(bus.disconnectCalls).to.equal(1)
    expect(disconnects).to.equal(1)

    await handle.close()
  })

  it('disconnects a link that comes up after its session was closed', async () => {
    const started = await startProvider()
    provider = started.provider
    const { connecting, release } = started.bus.holdConnect()
    const subscribed = provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    await connecting

    provider.shutdown()
    release()
    await subscribed

    expect(started.bus.disconnectCalls).to.equal(1)
  })

  it('closes a subscribeGATT() session only once its device is let go', async () => {
    const started = await startProvider()
    provider = started.provider
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    const release = started.bus.holdDisconnect()

    let closed = false
    const closing = handle.close().then(() => {
      closed = true
    })
    await new Promise((resolve) => setTimeout(resolve, CLEANUP_POLL_MS))
    expect(started.bus.disconnectCalls).to.equal(1)
    expect(closed).to.equal(false)

    release()
    await closing
  })

  it('stops waiting for a Disconnect BlueZ never answers when closing', async () => {
    const started = await startProvider()
    provider = started.provider
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    started.bus.hangDisconnect = true
    mock.timers.enable({ apis: ['setTimeout'] })

    let closed = false
    const closing = handle.close().then(() => {
      closed = true
    })
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
    expect(closed).to.equal(false)
    mock.timers.tick(CLOSE_SETTLE_MS)
    await closing
    expect(closed).to.equal(true)
  })

  it('closes a reconnecting subscribeGATT() session once its Connect has settled', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    const held = started.bus.holdConnect()
    started.bus.loseLink()
    await held.connecting

    let closed = false
    const closing = handle.close().then(() => {
      closed = true
    })
    await new Promise((resolve) => setTimeout(resolve, CLEANUP_POLL_MS))
    expect(closed).to.equal(false)

    held.release()
    await closing
    // The link the reconnect brought up is let go again
    expect(started.bus.disconnectCalls).to.equal(1)
  })

  it('closes a session only once the cleanup of a failed reconnect has settled', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID, notify: [NOTIFY_UUID] },
      () => undefined
    )
    bus.loseLink()
    bus.onStartNotify = () => {
      throw new Error('ATT error 0x0e')
    }
    const release = bus.holdDisconnect()
    const deadline = Date.now() + RECONNECT_TEST_TIMEOUT_MS - CLEANUP_MARGIN_MS
    while (bus.disconnectCalls < 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CLEANUP_POLL_MS))
    }
    expect(bus.disconnectCalls).to.equal(1)

    let closed = false
    const closing = handle.close().then(() => {
      closed = true
    })
    await new Promise((resolve) => setTimeout(resolve, CLEANUP_POLL_MS))
    expect(closed).to.equal(false)

    release()
    await closing
  })

  it('frees the connect queue when the Disconnect of a link that came up after close is never answered', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    const held = bus.holdConnect()
    bus.loseLink()
    await held.connecting

    mock.timers.enable({ apis: ['setTimeout'] })
    const closing = handle.close()
    bus.hangDisconnect = true
    bus.stopHoldingConnect()
    held.release()
    await flushImmediates()
    mock.timers.tick(SETUP_DEADLINE_MS)
    await closing

    bus.hangDisconnect = false
    let subscribed = false
    const next = provider
      .subscribeGATT({ mac: MAC, service: SERVICE_UUID }, () => undefined)
      .then((h) => {
        subscribed = true
        return h
      })
    await flushImmediates()
    expect(subscribed).to.equal(true)
    await (await next).close()
  })

  it('leaves the device alone when a reconnect closed during service discovery gives up', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    bus.servicesResolved = false
    mock.timers.enable({ apis: ['setTimeout'] })
    bus.loseLink()
    mock.timers.tick(FIRST_RECONNECT_MS)
    await flushImmediates()

    const closing = handle.close()
    await flushImmediates()
    mock.timers.tick(CLOSE_SETTLE_MS)
    await closing
    expect(bus.disconnectCalls).to.equal(1)

    // By now another session may have the device
    mock.timers.tick(SETUP_DEADLINE_MS)
    await flushImmediates()
    expect(bus.disconnectCalls).to.equal(1)
    expect(bus.deviceListeners()).to.equal(0)
  })

  it('keeps reconnecting when the Disconnect after a failed reconnect is never answered', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID, notify: [NOTIFY_UUID] },
      () => undefined
    )
    let connects = 0
    bus.onConnect = () => connects++
    bus.onStartNotify = () => {
      throw new Error('ATT error 0x0e')
    }
    bus.hangDisconnect = true
    mock.timers.enable({ apis: ['setTimeout'] })
    bus.loseLink()
    mock.timers.tick(FIRST_RECONNECT_MS)
    await flushImmediates()
    expect(connects).to.equal(1)
    expect(bus.disconnectCalls).to.equal(1)

    mock.timers.tick(SETUP_DEADLINE_MS)
    await flushImmediates()
    mock.timers.tick(SECOND_RECONNECT_MS)
    await flushImmediates()
    expect(connects).to.equal(2)

    const closing = handle.close()
    mock.timers.tick(CLOSE_SETTLE_MS)
    await closing
  })

  it('closes a session only once a reconnect whose Connect fails has cleaned up', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    const held = bus.holdConnect()
    bus.loseLink()
    await held.connecting

    let closed = false
    const closing = handle.close().then(() => {
      closed = true
    })
    const release = bus.holdDisconnect()
    bus.failConnect = true
    held.release()
    await new Promise((resolve) => setTimeout(resolve, CLEANUP_POLL_MS))
    expect(closed).to.equal(false)

    release()
    await closing
  })

  it('fails a connectGATT() whose link goes before services resolve', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.servicesResolved = false
    bus.onServicesResolvedRead = () => setImmediate(() => bus.loseLink())

    const error = await provider.connectGATT(MAC).then(
      () => undefined,
      (e: Error) => e
    )

    expect(error?.message).to.match(/lost/)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('gives up on a connectGATT() whose Connect call BlueZ never answers', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.holdConnect()
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider)

    expect(error?.message).to.match(/connecting to .* timed out/)
    // Disconnect is what makes BlueZ abandon the pending Connect
    expect(bus.disconnectCalls).to.equal(1)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)

    // The connect queue is free again for the next caller
    bus.stopHoldingConnect()
    const conn = await provider.connectGATT(MAC)
    expect(conn.connected).to.equal(true)
    await conn.disconnect()
  })

  it('gives up on a subscribeGATT() whose Connect call BlueZ never answers', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.holdConnect()
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider, () =>
      provider!.subscribeGATT(
        { mac: MAC, service: SERVICE_UUID },
        () => undefined
      )
    )

    expect(error?.message).to.match(/connecting to .* timed out/)
    expect(bus.disconnectCalls).to.equal(1)

    // The connect queue is free again for the next session
    mock.timers.reset()
    bus.stopHoldingConnect()
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    expect(handle.connected).to.equal(true)
    await handle.close()
  })

  it('gives up on a connectGATT() whose resolved services BlueZ never finishes listing', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.hangServiceRead = true
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider)

    expect(error?.message).to.match(/resolving services of .* timed out/)
    expect(bus.disconnectCalls).to.equal(1)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('gives up on a connectGATT() whose services never resolve on a live link', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.servicesResolved = false
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider)

    expect(error?.message).to.match(/resolving services of .* timed out/)
    expect(bus.disconnectCalls).to.equal(1)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
    expect(bus.deviceListeners()).to.equal(0)
  })

  it('gives up on a subscribeGATT() whose services never resolve on a live link', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.servicesResolved = false
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider, () =>
      provider!.subscribeGATT(
        { mac: MAC, service: SERVICE_UUID },
        () => undefined
      )
    )

    expect(error?.message).to.match(/resolving services of .* timed out/)
    expect(bus.disconnectCalls).to.equal(1)
    expect(bus.deviceListeners()).to.equal(0)
  })

  it('fails a subscribeGATT() that gave up on its services only once its link is let go', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.servicesResolved = false
    const releaseDisconnect = bus.holdDisconnect()
    mock.timers.enable({ apis: ['setTimeout'] })

    let failed = false
    const outcome = provider
      .subscribeGATT({ mac: MAC, service: SERVICE_UUID }, () => undefined)
      .then(
        () => undefined,
        (e: Error) => {
          failed = true
          return e
        }
      )
    for (let i = 0; i < DEADLINE_ROUNDS; i++) {
      await flushImmediates()
      if (bus.disconnectCalls > 0) break
      mock.timers.tick(SETUP_DEADLINE_MS)
    }
    expect(bus.disconnectCalls).to.equal(1)
    expect(failed).to.equal(false)

    releaseDisconnect()
    const error = await outcome
    expect(error?.message).to.match(/resolving services of .* timed out/)
  })

  it('drops the device listeners of a failed subscribeGATT() whose Disconnect is never answered', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.servicesResolved = false
    bus.hangDisconnect = true
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider, () =>
      provider!.subscribeGATT(
        { mac: MAC, service: SERVICE_UUID },
        () => undefined
      )
    )

    expect(error?.message).to.match(/resolving services of .* timed out/)
    expect(bus.disconnectCalls).to.equal(1)
    expect(bus.deviceListeners()).to.equal(0)
  })

  it('does not start waiting for ServicesResolved once connectGATT() has given up', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.servicesResolved = false
    const releaseRead = bus.holdServicesResolvedRead()
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider)
    expect(error?.message).to.match(/resolving services of .* timed out/)

    // The read answers only after the deadline, and says to wait
    releaseRead()
    await new Promise((resolve) => setImmediate(resolve))

    expect(bus.deviceListeners()).to.equal(0)
  })

  it('does not wait for the services of a device connectGATT() has given up on', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    const releaseRead = bus.holdServicesResolvedRead()
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider)
    expect(error?.message).to.match(/resolving services of .* timed out/)

    // The held read answers only after the deadline, and says resolved; any
    // later read finds the services of the disconnected device unresolved
    bus.onServicesResolvedRead = () => {
      bus.servicesResolved = false
    }
    releaseRead()
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setImmediate(resolve))
    }

    expect(bus.deviceListeners()).to.equal(0)
  })

  it('does not wait forever on the Disconnect that abandons a hung Connect', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.holdConnect()
    bus.hangDisconnect = true
    mock.timers.enable({ apis: ['setTimeout'] })

    const error = await connectPastDeadlines(provider)

    expect(error?.message).to.match(/connecting to .* timed out/)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
    expect(bus.deviceListeners()).to.equal(0)

    // The connect queue is free again for the next caller
    bus.stopHoldingConnect()
    bus.hangDisconnect = false
    const conn = await provider.connectGATT(MAC)
    expect(conn.connected).to.equal(true)
    await conn.disconnect()
  })

  it('fails a subscribeGATT() whose link goes before services resolve', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.servicesResolved = false
    bus.onServicesResolvedRead = () => setImmediate(() => bus.loseLink())

    const error = await provider
      .subscribeGATT({ mac: MAC, service: SERVICE_UUID }, () => undefined)
      .then(
        () => undefined,
        (e: Error) => e
      )

    expect(error?.message).to.match(/lost/)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('fails a subscribeGATT() whose link goes during a setup step BlueZ still answers', async () => {
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    bus.onStartNotify = () => bus.loseLink()

    const error = await provider
      .subscribeGATT(
        { mac: MAC, service: SERVICE_UUID, notify: [NOTIFY_UUID] },
        () => undefined
      )
      .then(
        () => undefined,
        (e: Error) => e
      )

    expect(error?.message).to.match(/lost during setup/)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('tells a connectGATT() connection when bluetoothd restarts', async () => {
    const started = await startProvider()
    provider = started.provider
    const conn = await provider.connectGATT(MAC)
    let disconnects = 0
    conn.onDisconnect(() => disconnects++)

    started.bus.restartBluetoothd()

    expect(conn.connected).to.equal(false)
    expect(disconnects).to.equal(1)
    expect(provider.availableGATTSlots()).to.equal(MAX_SLOTS)
  })

  it('tells a subscribeGATT() session when bluetoothd restarts, and reconnects it', async function () {
    this.timeout(RECONNECT_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    let disconnects = 0
    handle.onDisconnect(() => disconnects++)
    const reconnected = new Promise<void>((resolve) =>
      handle.onConnect(resolve)
    )

    started.bus.restartBluetoothd()

    expect(handle.connected).to.equal(false)
    expect(disconnects).to.equal(1)

    await reconnected
    expect(handle.connected).to.equal(true)

    await handle.close()
  })

  it('leaves a connection closed before a bluetoothd restart alone', async () => {
    const started = await startProvider()
    provider = started.provider
    const conn = await provider.connectGATT(MAC)
    let disconnects = 0
    conn.onDisconnect(() => disconnects++)
    await conn.disconnect()

    started.bus.restartBluetoothd()

    expect(disconnects).to.equal(0)
  })
})

describe('Local BLE provider discovery', () => {
  let provider: LocalBLEProvider | undefined

  afterEach(() => {
    provider?.shutdown()
    provider = undefined
  })

  it('is asked of the new bluetoothd again after a restart', async function () {
    this.timeout(RESUME_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    await provider.startDiscovery()
    const discoveryStarts = () =>
      started.adapterCalls.filter((m) => m === 'StartDiscovery').length
    expect(discoveryStarts()).to.equal(1)

    started.bus.restartBluetoothd()

    // Ends the polling itself: mocha failing the test on its timeout would
    // leave the loop running for the rest of the run
    const deadline = Date.now() + RESUME_DEADLINE_MS
    while (discoveryStarts() < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, RESUME_POLL_MS))
    }
    expect(discoveryStarts()).to.equal(2)
  })

  it('is not asked for twice when stopped and started around a restart', async function () {
    this.timeout(RESUME_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    await provider.startDiscovery()
    started.bus.restartBluetoothd()
    await provider.stopDiscovery()
    await provider.startDiscovery()

    await new Promise((resolve) => setTimeout(resolve, WATCH_TICK_MS))

    expect(
      started.adapterCalls.filter((m) => m === 'StartDiscovery')
    ).to.have.length(2)
  })
})

describe('Local BLE provider GATT writes', () => {
  let provider: LocalBLEProvider | undefined

  afterEach(() => {
    provider?.shutdown()
    provider = undefined
  })

  it('sends a connectGATT() write as an acknowledged request, not a reliable write', async () => {
    const started = await startProvider()
    provider = started.provider
    const conn = await provider.connectGATT(MAC)

    await conn.write(SERVICE_UUID, NOTIFY_UUID, Buffer.from([1]))
    await conn.write(SERVICE_UUID, NOTIFY_UUID, Buffer.from([2]), true)
    await conn.write(SERVICE_UUID, NOTIFY_UUID, Buffer.from([3]), false)

    expect(started.bus.writeTypes).to.deep.equal([
      'request',
      'request',
      'command'
    ])
  })

  it('sends a subscribeGATT() write as an acknowledged request, not a reliable write', async () => {
    const started = await startProvider()
    provider = started.provider
    const handle = await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )

    await handle.write(NOTIFY_UUID, Buffer.from([1]))
    await handle.write(NOTIFY_UUID, Buffer.from([2]), false)

    expect(started.bus.writeTypes).to.deep.equal(['request', 'command'])
  })

  it('sends subscribeGATT() init writes as acknowledged requests unless unacknowledged', async () => {
    const started = await startProvider()
    provider = started.provider
    await provider.subscribeGATT(
      {
        mac: MAC,
        service: SERVICE_UUID,
        init: [
          { uuid: NOTIFY_UUID, data: '01' },
          { uuid: NOTIFY_UUID, data: '02', withResponse: false }
        ]
      },
      () => undefined
    )

    expect(started.bus.writeTypes).to.deep.equal(['request', 'command'])
  })

  it('sends a subscribeGATT() periodic write as an acknowledged request', async () => {
    const started = await startProvider()
    provider = started.provider
    await provider.subscribeGATT(
      {
        mac: MAC,
        service: SERVICE_UUID,
        periodicWrite: [
          { uuid: NOTIFY_UUID, data: '01', intervalMs: WRITE_INTERVAL_MS }
        ]
      },
      () => undefined
    )

    await waitForWrite(started.bus)
    expect(started.bus.writeTypes[0]).to.equal('request')
  })

  it("sends a subscribeGATT() poll's write-before-read as an acknowledged request", async () => {
    const started = await startProvider()
    provider = started.provider
    await provider.subscribeGATT(
      {
        mac: MAC,
        service: SERVICE_UUID,
        poll: [
          {
            uuid: NOTIFY_UUID,
            intervalMs: WRITE_INTERVAL_MS,
            writeBeforeRead: '01'
          }
        ]
      },
      () => undefined
    )

    await waitForWrite(started.bus)
    expect(started.bus.writeTypes[0]).to.equal('request')
  })
})

const waitForWrite = async (bus: FakeBus) => {
  const deadline = Date.now() + WRITE_DEADLINE_MS
  while (bus.writeTypes.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, WRITE_POLL_MS))
  }
}

describe('Local BLE provider discovery during GATT connections', () => {
  let provider: LocalBLEProvider | undefined

  afterEach(() => {
    mock.timers.reset()
    provider?.shutdown()
    provider = undefined
  })

  const discoveryCalls = (started: { adapterCalls: string[] }) => ({
    starts: started.adapterCalls.filter((m) => m === 'StartDiscovery').length,
    stops: started.adapterCalls.filter((m) => m === 'StopDiscovery').length
  })

  const waitFor = async (done: () => boolean) => {
    const deadline = Date.now() + DISCOVERY_DEADLINE_MS
    while (!done() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, DISCOVERY_POLL_MS))
    }
  }

  const waitForStarts = (started: { adapterCalls: string[] }, starts: number) =>
    waitFor(() => discoveryCalls(started).starts >= starts)

  // For tests on mocked timers, where waitFor()'s polling would not run
  const settle = async () => {
    for (let i = 0; i < SETTLE_TURNS; i++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  it('holds discovery off from just before a connectGATT() Connect until services resolve', async () => {
    const started = await startProvider()
    provider = started.provider
    await provider.startDiscovery()
    const held = started.bus.holdConnect()

    const connecting = provider.connectGATT(MAC)
    await held.connecting
    expect(discoveryCalls(started)).to.deep.equal({ starts: 1, stops: 1 })

    held.release()
    const conn = await connecting
    await waitForStarts(started, 2)
    expect(conn.connected).to.equal(true)
    expect(discoveryCalls(started)).to.deep.equal({ starts: 2, stops: 1 })
  })

  it('holds discovery off from just before a subscribeGATT() Connect until services resolve', async () => {
    const started = await startProvider()
    provider = started.provider
    await provider.startDiscovery()
    const held = started.bus.holdConnect()

    const subscribing = provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID, notify: [NOTIFY_UUID] },
      () => undefined
    )
    await held.connecting
    expect(discoveryCalls(started)).to.deep.equal({ starts: 1, stops: 1 })

    held.release()
    await subscribing
    await waitForStarts(started, 2)
    expect(discoveryCalls(started)).to.deep.equal({ starts: 2, stops: 1 })
  })

  it('resumes discovery when a connectGATT() setup fails', async function () {
    this.timeout(SETUP_TEST_TIMEOUT_MS)
    const started = await startProvider()
    provider = started.provider
    const { bus } = started
    await provider.startDiscovery()
    bus.servicesResolved = false
    bus.onServicesResolvedRead = () => setImmediate(() => bus.loseLink())

    const error = await provider.connectGATT(MAC).then(
      () => undefined,
      (e: Error) => e
    )

    expect(error?.message).to.match(/lost/)
    await waitForStarts(started, 2)
    expect(discoveryCalls(started)).to.deep.equal({ starts: 2, stops: 1 })
  })

  it('starts discovery asked for during a pause once the pause is over', async () => {
    const started = await startProvider()
    provider = started.provider
    const held = started.bus.holdConnect()
    const connecting = provider.connectGATT(MAC)
    await held.connecting

    await provider.startDiscovery()
    expect(discoveryCalls(started).starts).to.equal(0)

    held.release()
    await connecting
    await waitForStarts(started, 1)
    expect(discoveryCalls(started).starts).to.equal(1)
  })

  it('keeps discovery off at the Connect of a connectGATT() made straight after another', async () => {
    const started = await startProviderWithDiscoveryState(
      DISCOVERY_CALL_LATENCY_MS
    )
    provider = started.provider
    const { state } = started
    const discoveringAtConnect: boolean[] = []
    started.bus.onConnect = () => discoveringAtConnect.push(state.discovering)
    await provider.startDiscovery()

    const first = await provider.connectGATT(MAC)
    await first.disconnect()
    const second = await provider.connectGATT(MAC)
    await second.disconnect()
    await waitFor(() => state.discovering)

    expect(discoveringAtConnect).to.deep.equal([false, false])
    expect(state.calls).to.not.include('StopDiscovery!')
    expect(state.discovering).to.equal(true)
  })

  it('looks a device up with discovery running', async () => {
    const started = await startProviderWithDiscoveryState()
    provider = started.provider
    await provider.startDiscovery()

    const conn = await provider.connectGATT(MAC)
    await conn.disconnect()
    await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )

    expect(started.state.discoveringAtWaitDevice).to.deep.equal([true, true])
  })

  it('resumes discovery when a subscribeGATT() setup never sees its services resolve', async () => {
    const started = await startProviderWithDiscoveryState()
    provider = started.provider
    const { state } = started
    await provider.startDiscovery()
    started.bus.servicesResolved = false
    mock.timers.enable({ apis: ['setTimeout'] })

    provider
      .subscribeGATT({ mac: MAC, service: SERVICE_UUID }, () => undefined)
      .catch(() => undefined)
    await settle()
    expect(state.discovering).to.equal(false)

    mock.timers.tick(DISCOVERY_PAUSE_MAX_MS)
    await settle()
    expect(state.discovering).to.equal(true)
  })

  it('leaves discovery alone when it is not running', async () => {
    const started = await startProvider()
    provider = started.provider

    const conn = await provider.connectGATT(MAC)
    await conn.disconnect()
    await provider.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )

    expect(discoveryCalls(started)).to.deep.equal({ starts: 0, stops: 0 })
  })

  it('connects when bluetoothd has no discovery left to pause', async () => {
    const started = await startProviderWithDiscoveryState()
    provider = started.provider
    const { state } = started
    await provider.startDiscovery()
    state.discovering = false
    started.bus.restartBluetoothd()

    const conn = await provider.connectGATT(MAC)

    expect(state.calls).to.include('StopDiscovery!')
    expect(conn.connected).to.equal(true)
  })
})
