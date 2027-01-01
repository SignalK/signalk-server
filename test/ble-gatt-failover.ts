import { expect } from 'chai'
import {
  BLEAdvertisement,
  BLEProvider,
  GATTSubscriptionHandle
} from '@signalk/server-api'
import { BLEApi } from '../src/api/ble'
import {
  GATTFailoverSubscription,
  GATTOpenError
} from '../src/api/ble/gattFailover'
import { RemoteGATTSession } from '../src/api/ble/remoteProvider'

/**
 * A GATT subscription stays with its device when the provider holding it
 * goes away or stays disconnected: it moves to another provider that sees
 * the device, behind the same handle.
 */

const MAC = 'AA:BB:CC:DD:EE:FF'
const OTHER_MAC = '11:22:33:44:55:66'
const PLUGIN_ID = 'consumer-plugin'
const GATEWAY_ID = 'ble:gateway:test'
const LOCAL_ID = '_localBLE:hci0'
const SERVICE_UUID = '0000180f-0000-1000-8000-00805f9b34fb'
const CHAR_UUID = '00002a19-0000-1000-8000-00805f9b34fb'
const STRONG_RSSI = -50
const WEAK_RSSI = -80
const SHORT_MS = 10

const WAIT_POLL_MS = 2
const WAIT_DEADLINE_MS = 1000

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (done: () => boolean) => {
  const deadline = performance.now() + WAIT_DEADLINE_MS
  while (!done() && performance.now() < deadline) await tick(WAIT_POLL_MS)
}

const fakeSession = (connected = true, closeDone?: Promise<void>) => {
  let closes = 0
  let isConnected = connected
  const connectCallbacks: (() => void)[] = []
  const disconnectCallbacks: (() => void)[] = []
  const handle: GATTSubscriptionHandle = {
    read: async () => Buffer.from([7]),
    write: async () => undefined,
    close: async () => {
      closes++
      isConnected = false
      await closeDone
    },
    get connected() {
      return isConnected
    },
    onDisconnect: (callback) => {
      disconnectCallbacks.push(callback)
    },
    onConnect: (callback) => {
      connectCallbacks.push(callback)
    }
  }
  return {
    handle,
    closes: () => closes,
    linkDown: () => {
      isConnected = false
      disconnectCallbacks.forEach((callback) => callback())
    },
    linkUp: () => {
      isConnected = true
      connectCallbacks.forEach((callback) => callback())
    }
  }
}

type FakeSession = ReturnType<typeof fakeSession>

const fakeProvider = (name: string) => {
  const sessions: FakeSession[] = []
  let closeDone: Promise<void> | undefined
  let opening: Promise<void> | undefined
  const notify: ((charUuid: string, data: Buffer) => void)[] = []
  let slots = 3
  let advertise: (adv: BLEAdvertisement) => void = () => undefined
  const provider: BLEProvider = {
    name,
    methods: {
      startDiscovery: async () => undefined,
      stopDiscovery: async () => undefined,
      getDevices: async () => [MAC],
      onAdvertisement: (callback) => {
        advertise = callback
        return () => undefined
      },
      supportsGATT: () => true,
      availableGATTSlots: () => slots,
      subscribeGATT: async (_descriptor, callback) => {
        notify.push(callback)
        await opening
        const session = fakeSession(true, closeDone)
        sessions.push(session)
        return session.handle
      }
    }
  }
  return {
    provider,
    sessions,
    notify,
    setSlots: (n: number) => {
      slots = n
    },
    setCloseDone: (done: Promise<void>) => {
      closeDone = done
    },
    setOpening: (done: Promise<void>) => {
      opening = done
    },
    advertise: (providerId: string, rssi: number) =>
      advertise({
        mac: MAC,
        rssi,
        providerId,
        timestamp: Date.now(),
        connectable: true
      })
  }
}

const startApi = () => {
  const api = new BLEApi({
    config: { settings: {} }
  } as unknown as ConstructorParameters<typeof BLEApi>[0])
  const gateway = fakeProvider('Gateway')
  const local = fakeProvider('Local adapter')
  api.register(GATEWAY_ID, gateway.provider)
  api.register(LOCAL_ID, local.provider)
  gateway.advertise(GATEWAY_ID, STRONG_RSSI)
  local.advertise(LOCAL_ID, WEAK_RSSI)
  return { api, gateway, local }
}

describe('BLE GATT subscription failover', () => {
  it('moves to another provider when its gateway goes offline', async () => {
    const { api, gateway, local } = startApi()
    const received: number[] = []
    let disconnects = 0
    let connects = 0
    const handle = await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      (_charUuid, data) => received.push(data[0])
    )
    handle.onDisconnect(() => disconnects++)
    handle.onConnect(() => connects++)
    gateway.notify[0](CHAR_UUID, Buffer.from([1]))

    // The gateway's socket closes: it stays registered with no slots
    gateway.setSlots(0)
    api.releaseGATTClaimsForProvider(GATEWAY_ID)
    await tick()

    expect(local.sessions).to.have.length(1)
    expect(disconnects).to.equal(1)
    expect(connects).to.equal(1)
    expect(handle.connected).to.equal(true)
    expect(api.getGATTClaims().get(MAC)).to.equal(PLUGIN_ID)

    gateway.notify[0](CHAR_UUID, Buffer.from([2]))
    local.notify[0](CHAR_UUID, Buffer.from([3]))
    expect(received).to.deep.equal([1, 3])
    expect(await handle.read(CHAR_UUID)).to.deep.equal(Buffer.from([7]))
  })

  it('leaves out a gateway that still reports free slots while going offline', async () => {
    const { api, gateway, local } = startApi()
    await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )

    api.releaseGATTClaimsForProvider(GATEWAY_ID)
    await tick()

    expect(gateway.sessions).to.have.length(1)
    expect(local.sessions).to.have.length(1)
  })

  it('opens the replacement only once the unregistered provider has closed its session', async () => {
    const { api, gateway, local } = startApi()
    let closed: () => void = () => undefined
    gateway.setCloseDone(
      new Promise((resolve) => {
        closed = resolve
      })
    )
    await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )

    api.unRegister(GATEWAY_ID)
    await tick()
    expect(local.sessions).to.have.length(0)

    closed()
    await tick()
    expect(local.sessions).to.have.length(1)
  })

  it('opens no replacement when the plugin closes while the old session closes', async () => {
    const { api, gateway, local } = startApi()
    let closed: () => void = () => undefined
    gateway.setCloseDone(
      new Promise((resolve) => {
        closed = resolve
      })
    )
    const handle = await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )

    api.unRegister(GATEWAY_ID)
    const closing = handle.close()
    closed()
    await closing

    expect(local.sessions).to.have.length(0)
    expect(api.getGATTClaims().size).to.equal(0)
  })

  it('drops a session whose provider unregisters while it opens', async () => {
    const { api, gateway, local } = startApi()
    const handle = await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )
    let opened: () => void = () => undefined
    local.setOpening(
      new Promise((resolve) => {
        opened = resolve
      })
    )

    gateway.setSlots(0)
    api.releaseGATTClaimsForProvider(GATEWAY_ID)
    await tick()
    api.unRegister(LOCAL_ID)
    opened()
    await tick()

    expect(local.sessions).to.have.length(1)
    expect(local.sessions[0].closes()).to.equal(1)
    expect(handle.connected).to.equal(false)
    await handle.close()
  })

  it('closes a session that is still opening when the plugin closes the subscription', async () => {
    const { api, gateway, local } = startApi()
    const handle = await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )
    let opened: () => void = () => undefined
    local.setOpening(
      new Promise((resolve) => {
        opened = resolve
      })
    )
    gateway.setSlots(0)
    api.releaseGATTClaimsForProvider(GATEWAY_ID)
    await tick()

    let closed = false
    const closing = handle.close().then(() => {
      closed = true
    })
    await tick(SHORT_MS)
    expect(closed).to.equal(false)

    opened()
    await closing
    expect(local.sessions).to.have.length(1)
    expect(local.sessions[0].closes()).to.equal(1)
  })

  it('closes only once the lost session has closed when no provider can take over', async () => {
    const { api, gateway, local } = startApi()
    let lostClosed: () => void = () => undefined
    gateway.setCloseDone(
      new Promise((resolve) => {
        lostClosed = resolve
      })
    )
    const handle = await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )
    local.setSlots(0)
    api.unRegister(GATEWAY_ID)

    let closed = false
    const closing = handle.close().then(() => {
      closed = true
    })
    await tick(SHORT_MS)
    expect(closed).to.equal(false)

    lostClosed()
    await closing
  })

  it('moves to another provider when its provider unregisters', async () => {
    const { api, gateway, local } = startApi()
    await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )

    api.unRegister(GATEWAY_ID)
    await tick()

    expect(gateway.sessions[0].closes()).to.equal(1)
    expect(local.sessions).to.have.length(1)
    expect(api.getGATTClaims().get(MAC)).to.equal(PLUGIN_ID)
  })

  it('releases the device instead when failover is disabled', async () => {
    const { api, gateway, local } = startApi()
    let disconnects = 0
    const handle = await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID, failover: { enabled: false } },
      PLUGIN_ID,
      () => undefined
    )
    handle.onDisconnect(() => disconnects++)

    gateway.setSlots(0)
    api.releaseGATTClaimsForProvider(GATEWAY_ID)
    await tick()

    expect(local.sessions).to.have.length(0)
    expect(disconnects).to.equal(1)
    expect(api.getGATTClaims().size).to.equal(0)
  })

  it('stops a pending move when the plugin closes the subscription', async () => {
    const { api, gateway, local } = startApi()
    const handle = await api.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      PLUGIN_ID,
      () => undefined
    )
    local.setSlots(0)
    gateway.setSlots(0)
    api.releaseGATTClaimsForProvider(GATEWAY_ID)
    await handle.close()
    local.setSlots(3)
    await tick()

    expect(local.sessions).to.have.length(0)
    expect(api.getGATTClaims().size).to.equal(0)
  })
})

describe('GATTFailoverSubscription', () => {
  const providers = ['near', 'far']

  const makeSubscription = (failover = true) => {
    const opened: { providerId: string; session: FakeSession }[] = []
    let available = [...providers]
    let rejecting: string[] = []
    // providers that hand back a session that never connects
    let silent: string[] = []
    const attempts: string[] = []
    let closeDone: Promise<void> | undefined
    const subscription = new GATTFailoverSubscription({
      mac: MAC,
      failover,
      hasProvider: (excluding) => available.some((p) => !excluding.has(p)),
      canReopenOn: (providerId) => available.includes(providerId),
      open: async (excluding) => {
        const providerId = available.find((p) => !excluding.has(p))
        if (!providerId) return undefined
        attempts.push(providerId)
        if (rejecting.includes(providerId)) {
          throw new GATTOpenError(providerId, new Error('Connect refused'))
        }
        const session = fakeSession(!silent.includes(providerId), closeDone)
        opened.push({ providerId, session })
        return { providerId, session: session.handle }
      },
      accepts: () => true,
      callback: () => undefined,
      onProviderChange: () => undefined,
      onClose: () => undefined,
      failoverAfterMs: SHORT_MS,
      retryMs: SHORT_MS
    })
    return {
      subscription,
      opened,
      attempts,
      setAvailable: (list: string[]) => {
        available = list
      },
      setRejecting: (list: string[]) => {
        rejecting = list
      },
      setSilent: (list: string[]) => {
        silent = list
      },
      setCloseDone: (done: Promise<void>) => {
        closeDone = done
      }
    }
  }

  it('moves to another provider once the device stays disconnected', async () => {
    const { subscription, opened } = makeSubscription()
    await subscription.start()
    expect(subscription.providerId).to.equal('near')

    opened[0].session.linkDown()
    await tick(SHORT_MS * 3)

    expect(opened[0].session.closes()).to.equal(1)
    expect(subscription.providerId).to.equal('far')
    expect(subscription.connected).to.equal(true)
    await subscription.close()
  })

  it('tries a weaker provider when the strongest one keeps refusing the session', async () => {
    const { subscription, attempts, setAvailable, setRejecting } =
      makeSubscription()
    await subscription.start()
    setAvailable(['far', 'farther'])
    setRejecting(['far'])

    subscription.providerLost(true)
    await waitFor(() => subscription.providerId === 'farther')

    expect(subscription.providerId).to.equal('farther')
    expect(subscription.connected).to.equal(true)
    expect(attempts.filter((p) => p === 'far')).to.have.length(1)
    await subscription.close()
  })

  it('tries a refusing provider again when no other can take the device', async () => {
    const { subscription, attempts, setAvailable, setRejecting } =
      makeSubscription()
    await subscription.start()
    setAvailable(['far'])
    setRejecting(['far'])

    subscription.providerLost(true)
    await waitFor(() => attempts.filter((p) => p === 'far').length > 1)
    setRejecting([])
    await waitFor(() => subscription.connected)

    expect(subscription.providerId).to.equal('far')
    await subscription.close()
  })

  it('tries every refusing provider before any of them again, however far apart the tries are', async () => {
    const { subscription, attempts, setAvailable, setRejecting } =
      makeSubscription()
    await subscription.start()
    const refusing = ['far1', 'far2', 'far3', 'far4']
    setAvailable([...refusing, 'farthest'])
    setRejecting(refusing)
    // Each try a minute after the one before, as with a slow retry
    const now = Date.now
    let clock = now()
    Date.now = () => {
      clock += 61_000
      return clock
    }
    try {
      subscription.providerLost(true)
      await waitFor(() => subscription.providerId === 'farthest')
    } finally {
      Date.now = now
    }

    expect(attempts.slice(1)).to.deep.equal([...refusing, 'farthest'])
    expect(subscription.connected).to.equal(true)
    await subscription.close()
  })

  it('gives a working provider a turn when those ranked above it open sessions that never connect', async () => {
    const { subscription, attempts, setAvailable, setSilent } =
      makeSubscription()
    await subscription.start()
    setAvailable(['silent1', 'silent2', 'working'])
    setSilent(['silent1', 'silent2'])

    subscription.providerLost(true)
    await waitFor(() => subscription.connected)

    expect(subscription.providerId).to.equal('working')
    expect(attempts.slice(1)).to.deep.equal(['silent1', 'silent2', 'working'])
    await subscription.close()
  })

  it('passes on notifications that arrive between opening a session and taking it over', async () => {
    const HOPS = 10
    let notified = 0
    const subscription = new GATTFailoverSubscription({
      mac: MAC,
      failover: true,
      hasProvider: () => true,
      canReopenOn: () => true,
      open: async (_excluding, notify) => {
        // one notification after each number of microtask hops, so one of
        // them lands after open() has returned and before the session is used
        for (let hops = 0; hops <= HOPS; hops++) {
          let chain = Promise.resolve()
          for (let i = 0; i < hops; i++) chain = chain.then(() => undefined)
          void chain.then(() => notify('2a37', Buffer.from([1])))
        }
        return { providerId: 'near', session: fakeSession(true).handle }
      },
      accepts: () => true,
      callback: () => {
        notified++
      },
      onProviderChange: () => undefined,
      onClose: () => undefined,
      failoverAfterMs: SHORT_MS,
      retryMs: SHORT_MS
    })

    await subscription.start()
    await tick()

    expect(notified).to.equal(HOPS + 1)
    await subscription.close()
  })

  it('stays with its provider when the device reconnects in time', async () => {
    const { subscription, opened } = makeSubscription()
    await subscription.start()

    opened[0].session.linkDown()
    opened[0].session.linkUp()
    await tick(SHORT_MS * 3)

    expect(opened).to.have.length(1)
    expect(subscription.providerId).to.equal('near')
    await subscription.close()
  })

  it('opens a session that stays down again on its own provider when no other sees the device', async () => {
    const { subscription, opened, setAvailable } = makeSubscription()
    await subscription.start()
    setAvailable(['near'])

    opened[0].session.linkDown()
    await tick(SHORT_MS * 3)

    expect(opened[0].session.closes()).to.equal(1)
    expect(opened.length).to.be.greaterThan(1)
    expect(subscription.providerId).to.equal('near')
    expect(subscription.connected).to.equal(true)
    await subscription.close()
  })

  it('opens a session again on its own provider while that one has no free slot', async () => {
    const sessions: FakeSession[] = []
    // One slot, taken by the open session
    const full = () => sessions.some((s) => s.handle.connected || !s.closes())
    const subscription = new GATTFailoverSubscription({
      mac: MAC,
      failover: true,
      hasProvider: (excluding) => !excluding.has('only') && !full(),
      canReopenOn: (providerId) => providerId === 'only',
      open: async () => {
        if (full()) return undefined
        const session = fakeSession()
        sessions.push(session)
        return { providerId: 'only', session: session.handle }
      },
      accepts: () => true,
      callback: () => undefined,
      onProviderChange: () => undefined,
      onClose: () => undefined,
      failoverAfterMs: SHORT_MS,
      retryMs: SHORT_MS
    })
    await subscription.start()

    sessions[0].linkDown()
    await waitFor(() => sessions.length > 1 && subscription.connected)

    expect(sessions[0].closes()).to.equal(1)
    expect(sessions.length).to.be.greaterThan(1)
    expect(subscription.connected).to.equal(true)
    await subscription.close()
  })

  it('rejects a read or write while it has no session', async () => {
    const { subscription, opened, setAvailable } = makeSubscription()
    await subscription.start()
    setAvailable([])
    subscription.providerLost(false)

    const read = subscription.read(CHAR_UUID).then(
      () => undefined,
      (e: Error) => e
    )
    const write = subscription.write(CHAR_UUID, Buffer.from([1])).then(
      () => undefined,
      (e: Error) => e
    )
    expect((await read)?.message).to.match(/has no session/)
    expect((await write)?.message).to.match(/has no session/)
    expect(opened).to.have.length(1)
    await subscription.close()
  })

  it('keeps trying while no provider sees the device', async () => {
    const { subscription, opened, setAvailable } = makeSubscription()
    await subscription.start()
    setAvailable([])

    opened[0].session.linkDown()
    await tick(SHORT_MS * 3)
    expect(opened).to.have.length(1)

    setAvailable(['far'])
    await tick(SHORT_MS * 3)
    expect(subscription.providerId).to.equal('far')
    await subscription.close()
  })

  it('waits for the lost session to close across retries', async () => {
    const { subscription, opened, setAvailable, setCloseDone } =
      makeSubscription()
    let closed: () => void = () => undefined
    setCloseDone(
      new Promise((resolve) => {
        closed = resolve
      })
    )
    await subscription.start()
    setAvailable([])

    subscription.providerLost(true)
    await tick(SHORT_MS * 2)
    setAvailable(['far'])
    await tick(SHORT_MS * 3)
    expect(opened).to.have.length(1)

    closed()
    await tick(SHORT_MS * 3)
    expect(subscription.providerId).to.equal('far')
    await subscription.close()
  })

  it('does not move when failover is disabled', async () => {
    const { subscription, opened } = makeSubscription(false)
    await subscription.start()

    opened[0].session.linkDown()
    await tick(SHORT_MS * 3)

    expect(opened).to.have.length(1)
    expect(subscription.providerId).to.equal('near')
    await subscription.close()
  })
})

describe('Remote gateway GATT slots', () => {
  const OPEN = 1

  it('releases a slot once when a disconnect callback closes the handle', async () => {
    const ws = { readyState: OPEN, send: () => undefined }
    const gateway = new RemoteGATTSession(
      'test',
      ws as unknown as ConstructorParameters<typeof RemoteGATTSession>[1]
    )
    const first = await gateway.subscribeGATT(
      { mac: MAC, service: SERVICE_UUID },
      () => undefined
    )
    await gateway.subscribeGATT(
      { mac: OTHER_MAC, service: SERVICE_UUID },
      () => undefined
    )
    first.onDisconnect(() => {
      void first.close()
    })

    gateway.handleMessage({
      type: 'gatt_disconnected',
      session_id: 's1',
      reason: 'link lost'
    } as Parameters<typeof gateway.handleMessage>[0])
    await tick()

    expect(gateway.activeSlots).to.equal(1)
  })
})
