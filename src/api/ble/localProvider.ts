/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Local BLE Provider — wraps BlueZ via @naugehyde/node-ble as a standard
 * BLE provider.  Registered automatically by BLEApi when the
 * `localBluetoothManaged` setting is enabled (default: false).
 */

import { createDebug } from '../../debug'
const debug = createDebug('signalk-server:api:ble:local')

import {
  BLEAdvertisement,
  BLEProviderMethods,
  BLEGattConnection,
  BLEGattService,
  GATTSubscriptionDescriptor,
  GATTSubscriptionHandle
} from '@signalk/server-api'

import { createBluetoothSafe } from './safeBluetooth'

// How often to poll BlueZ for newly discovered devices
const DEVICE_WATCH_INTERVAL_MS = 5000
// waitDevice timeout (ms) when attaching a listener to an already-known
// device. @naugehyde/node-ble's Adapter#waitDevice races a timeout against
// a discoveryHandler whose first check() only runs after one full
// discoveryInterval (default 1000ms) has elapsed, via setInterval rather
// than an immediate check - so a timeout at or below that interval loses
// the race almost every time, before a single check can succeed. This must
// stay comfortably above the default discoveryInterval.
const DEVICE_ATTACH_TIMEOUT_MS = 5000
// waitDevice timeout (ms) when establishing a GATT connection. Same
// discoveryInterval-race constraint as above applies.
const GATT_CONNECT_TIMEOUT_MS = 30000
// Deadline (ms) for each connectGATT() setup step that can otherwise wait
// forever: BlueZ's Connect call, and node-ble's wait for ServicesResolved.
// Until connectGATT() settles, the BLE API keeps the device reserved for the
// caller, and releaseGATTDevice() cannot free it.
const GATT_SETUP_TIMEOUT_MS = 60000
// How long closing a subscription waits for its device to be let go; a
// disconnect that never settles must not hold up whoever waits on close()
const CLOSE_SETTLE_TIMEOUT_MS = 10000
// GATT reconnect exponential backoff bounds
const RECONNECT_BACKOFF_BASE_MS = 5000
const RECONNECT_BACKOFF_MAX_MS = 60000
// Longest one connection's setup keeps discovery paused, so a setup that never
// finishes cannot stop advertisement-based sensors reporting for good
const DISCOVERY_PAUSE_MAX_MS = 60000

// ---------------------------------------------------------------------------
// Connection serializer (port of bt-sensors AutoQueue concept)
// ---------------------------------------------------------------------------

class ConnectionQueue {
  private pending = false
  private queue: Array<{
    action: () => Promise<any>
    resolve: (v: any) => void
    reject: (e: any) => void
  }> = []

  enqueue<T>(action: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ action, resolve, reject })
      this.dequeue()
    })
  }

  private async dequeue() {
    if (this.pending || this.queue.length === 0) return
    this.pending = true
    const item = this.queue.shift()!
    try {
      const result = await item.action()
      item.resolve(result)
    } catch (e) {
      item.reject(e)
    } finally {
      this.pending = false
      this.dequeue()
    }
  }
}

// ---------------------------------------------------------------------------
// Local GATT Session
// ---------------------------------------------------------------------------

interface LocalGATTSession {
  descriptor: GATTSubscriptionDescriptor
  callback: (charUuid: string, data: Buffer) => void
  device: any
  gattServer: any
  connected: boolean
  closed: boolean
  pollTimers: ReturnType<typeof setInterval>[]
  periodicWriteTimers: ReturnType<typeof setInterval>[]
  connectCallbacks: Array<() => void>
  disconnectCallbacks: Array<() => void>
  reconnectTimer?: ReturnType<typeof setTimeout>
  removeDisconnectListener?: () => void
  // The connect step of the lifecycle while it runs
  connecting?: Promise<unknown>
  // Reconnect attempts that have not settled, the cleanup after a failure
  // included; an attempt may start while an earlier one still cleans up
  reconnects: Set<Promise<void>>
}

// ---------------------------------------------------------------------------
// LocalBLEProvider
// ---------------------------------------------------------------------------

interface WritableCharacteristic {
  writeValueWithResponse(value: Buffer): Promise<void>
  writeValueWithoutResponse(value: Buffer): Promise<void>
}

/**
 * Writes to a characteristic, acknowledged unless `withResponse` is false. An
 * acknowledged write is an ordinary write request: node-ble's plain
 * writeValue() defaults to a "reliable" (prepared) write, which many
 * peripherals reject with ATT error 0x0e.
 */
const noop = () => undefined

function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref()
  })
  return Promise.race([promise.then(noop, noop), timeout]).finally(() =>
    clearTimeout(timer)
  )
}

function writeCharacteristic(
  char: WritableCharacteristic,
  data: Buffer,
  withResponse?: boolean
): Promise<void> {
  return withResponse === false
    ? char.writeValueWithoutResponse(data)
    : char.writeValueWithResponse(data)
}

export class LocalBLEProvider {
  private adapter: any
  private bluetooth: any
  private destroy: (() => void) | null = null
  private advCallbacks: Set<(adv: BLEAdvertisement) => void> = new Set()
  private sessions: Map<string, LocalGATTSession> = new Map() // MAC → session
  private maxGATTSlots: number
  private connectQueue = new ConnectionQueue()
  private deviceListeners: Map<string, () => void> = new Map() // MAC → cleanup
  private lastRssi: Map<string, number> = new Map() // MAC → last known RSSI
  private watcherTimer?: ReturnType<typeof setInterval>
  private rawConnections = 0
  // Whether discovery should be running; see pauseDiscovery() for when it is
  // held off regardless
  private scanning = false
  private discoveryPauses = 0
  // Whether the pauses have actually been applied, which trails
  // discoveryPauses by the calls still queued on discoveryCalls
  private discoveryHeld = false
  // Discovery calls to BlueZ, one at a time in the order they were made: each
  // takes a D-Bus round trip, and a resume overtaken by the next pause would
  // leave discovery running through that pause
  private discoveryCalls: Promise<void> = Promise.resolve()
  // Set when bluetoothd exits while scanning: its successor has to be asked
  // for discovery again
  private discoveryLost = false
  // One per live GATT link, run when the link is lost
  private linkLostHandlers: Set<() => void> = new Set()
  private adapterReady = false

  readonly providerId: string

  constructor(
    private adapterName: string = 'hci0',
    maxSlots: number = 3,
    providerId?: string
  ) {
    this.providerId = providerId ?? `_localBLE:${adapterName}`
    this.maxGATTSlots = maxSlots
  }

  async init(): Promise<void> {
    try {
      const bt = createBluetoothSafe()
      this.bluetooth = bt.bluetooth
      this.destroy = bt.destroy
      this.adapter = await this.bluetooth.getAdapter(this.adapterName)

      const powered = await this.adapter.isPowered()
      if (!powered) {
        debug.enabled &&
          debug(
            `Adapter ${this.adapterName} not powered — local provider unavailable`
          )
        throw new Error(`Adapter ${this.adapterName} not powered`)
      }

      await bt.onBluetoothdExit(() => this.handleBluetoothdExit())

      this.adapterReady = true
      debug.enabled &&
        debug(`Local BLE provider initialized on ${this.adapterName}`)
    } catch (e: any) {
      debug.enabled && debug(`Failed to initialize local BLE: ${e.message}`)
      throw e
    }
  }

  shutdown() {
    this.scanning = false
    this.clearWatcherTimer()
    for (const [mac, session] of this.sessions) {
      this.closeSession(session)
      this.sessions.delete(mac)
    }
    for (const cleanup of this.deviceListeners.values()) {
      cleanup()
    }
    this.deviceListeners.clear()
    this.lastRssi.clear()
    if (this.destroy) {
      try {
        this.destroy()
      } catch (_e) {
        // ignore
      }
    }
  }

  // -------------------------------------------------------------------------
  // BLEProviderMethods implementation
  // -------------------------------------------------------------------------

  getMethods(): BLEProviderMethods {
    return {
      pluginId: this.providerId,
      startDiscovery: () => this.startDiscovery(),
      stopDiscovery: () => this.stopDiscovery(),
      getDevices: () => this.getDevices(),
      onAdvertisement: (cb) => this.onAdvertisement(cb),
      supportsGATT: () => this.supportsGATT(),
      totalGATTSlots: () => this.maxGATTSlots,
      availableGATTSlots: () => this.availableGATTSlots(),
      subscribeGATT: (desc, cb) => this.subscribeGATT(desc, cb),
      connectGATT: (mac) => this.connectGATT(mac)
    }
  }

  // bluetoothd takes every GATT link and the running discovery down with it,
  // and is not around to say so. The provider's proxies stay valid for its
  // successor: same bus name, same object paths.
  private handleBluetoothdExit() {
    debug.enabled && debug('bluetoothd left the bus')
    this.discoveryLost = this.scanning
    for (const linkLost of [...this.linkLostHandlers]) {
      linkLost()
    }
  }

  private async beginDiscovery(): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Variant } = require('@jellybrick/dbus-next')
    await this.adapter.helper.callMethod('SetDiscoveryFilter', {
      Transport: new Variant('s', 'le'),
      DuplicateData: new Variant('b', true)
    })
    await this.adapter.helper.callMethod('StartDiscovery')
  }

  private discoveryCall<T>(call: () => Promise<T>): Promise<T> {
    const result = this.discoveryCalls.then(call)
    this.discoveryCalls = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  async startDiscovery(): Promise<void> {
    if (!this.adapterReady || this.scanning) return
    await this.discoveryCall(async () => {
      // A paused discovery begins once the last pause is released
      if (!this.discoveryHeld) {
        await this.beginDiscovery()
      }
      this.scanning = true
    })
    debug('Discovery started')

    // Set up adapter-level InterfacesAdded listener for new devices
    this.startDeviceWatcher()
  }

  async stopDiscovery(): Promise<void> {
    if (!this.scanning) return
    await this.discoveryCall(async () => {
      if (!this.discoveryHeld) {
        try {
          await this.adapter.helper.callMethod('StopDiscovery')
        } catch (e: any) {
          debug.enabled && debug(`Error stopping discovery: ${e.message}`)
        }
      }
      this.scanning = false
    })
    this.discoveryLost = false
    this.clearWatcherTimer()
    for (const cleanup of this.deviceListeners.values()) {
      cleanup()
    }
    this.deviceListeners.clear()
    this.lastRssi.clear()
    debug('Discovery stopped')
  }

  /**
   * Holds discovery off until the returned release is called, or
   * DISCOVERY_PAUSE_MAX_MS has passed. When the kernel creates an LE
   * connection it stops the scan, and bluetoothd restarts it straight away for
   * the provider's discovery session; that scan competes with the new link, and
   * some peripherals then drop it or refuse it outright
   * (le-connection-abort-by-local). `scanning` keeps saying whether discovery
   * should run, and it resumes once the last pause is released.
   */
  private async pauseDiscovery(): Promise<() => Promise<void>> {
    this.discoveryPauses++
    let released = false
    const release = () => {
      if (released) return this.discoveryCalls
      released = true
      clearTimeout(limit)
      this.discoveryPauses--
      return this.discoveryCall(() => this.applyDiscoveryPauses())
    }
    const limit = setTimeout(release, DISCOVERY_PAUSE_MAX_MS)
    limit.unref?.()
    await this.discoveryCall(() => this.applyDiscoveryPauses())
    return release
  }

  private async applyDiscoveryPauses(): Promise<void> {
    const hold = this.discoveryPauses > 0
    if (hold === this.discoveryHeld) return
    this.discoveryHeld = hold
    if (!this.scanning) return
    if (hold) {
      try {
        await this.adapter.helper.callMethod('StopDiscovery')
      } catch (e: any) {
        // BlueZ refuses when it has no discovery of ours to stop, as after a
        // bluetoothd restart, or when the adapter is down; neither leaves a
        // scan to compete with the link, so the connection goes ahead
        debug.enabled && debug(`Error pausing discovery: ${e.message}`)
      }
      return
    }
    try {
      await this.beginDiscovery()
      this.discoveryLost = false
    } catch (e: any) {
      // The device watcher retries a lost discovery on its next tick
      this.discoveryLost = true
      debug.enabled && debug(`Error resuming discovery: ${e.message}`)
    }
  }

  async getDevices(): Promise<string[]> {
    if (!this.adapterReady) return []
    try {
      return await this.adapter.devices()
    } catch (_e) {
      return []
    }
  }

  onAdvertisement(callback: (adv: BLEAdvertisement) => void): () => void {
    this.advCallbacks.add(callback)
    return () => {
      this.advCallbacks.delete(callback)
    }
  }

  supportsGATT(): boolean {
    return this.adapterReady
  }

  availableGATTSlots(): number {
    return Math.max(
      0,
      this.maxGATTSlots - this.sessions.size - this.rawConnections
    )
  }

  // -------------------------------------------------------------------------
  // Advertisement watching
  // -------------------------------------------------------------------------

  private async startDeviceWatcher() {
    // Poll adapter.devices() periodically and attach property listeners
    // to new devices. This is the same pattern bt-sensors uses.
    const watchDevices = async () => {
      if (!this.scanning) return
      try {
        if (this.discoveryLost) {
          // Fails, and is retried on the next tick, until the new bluetoothd
          // has its adapter up
          await this.discoveryCall(async () => {
            if (!this.discoveryLost || this.discoveryHeld) return
            await this.beginDiscovery()
            this.discoveryLost = false
            debug.enabled && debug('Discovery resumed')
          })
        }
        const macs: string[] = await this.adapter.devices()
        // BlueZ forgets a device it has stopped hearing, and phones with
        // random addresses keep bringing new ones, so a subscription kept
        // for every device ever seen would pile up on the bus for good
        const listed = new Set(macs)
        for (const [mac, release] of this.deviceListeners) {
          if (!listed.has(mac)) {
            release()
            this.deviceListeners.delete(mac)
            this.lastRssi.delete(mac)
          }
        }
        for (const mac of macs) {
          if (!this.deviceListeners.has(mac)) {
            this.attachDeviceListener(mac)
          }
        }
      } catch (_e) {
        // adapter gone, ignore
      }
    }

    // Initial scan + periodic check for new devices
    await watchDevices()
    // Discovery may have been stopped while the initial scan awaited
    if (!this.scanning) return
    if (this.watcherTimer) clearInterval(this.watcherTimer)
    this.watcherTimer = setInterval(watchDevices, DEVICE_WATCH_INTERVAL_MS)
    this.watcherTimer.unref()
  }

  private clearWatcherTimer() {
    if (this.watcherTimer) {
      clearInterval(this.watcherTimer)
      this.watcherTimer = undefined
    }
  }

  private async attachDeviceListener(mac: string) {
    // Reserve the slot before the await chain so concurrent watchDevices()
    // iterations don't both kick off an attach for the same MAC.
    const reservation = () => {}
    this.deviceListeners.set(mac, reservation)
    try {
      const device = await this.adapter.waitDevice(
        mac,
        DEVICE_ATTACH_TIMEOUT_MS
      )
      await device.helper._prepare()
      // Discovery may have been stopped, or the device dropped, while the
      // awaits above ran — registering now would leave a subscription that
      // nothing releases
      if (!this.scanning || this.deviceListeners.get(mac) !== reservation) {
        device.helper.removeListeners()
        if (this.deviceListeners.get(mac) === reservation) {
          this.deviceListeners.delete(mac)
        }
        return
      }
      this.emitDeviceAdvertisement(device, mac)

      const handler = (props: any) => {
        this.emitDeviceAdvertisement(device, mac, props)
      }
      device.helper.on('PropertiesChanged', handler)

      // removeListeners() also drops node-ble's own PropertiesChanged
      // listener on the device, which is what holds its D-Bus match rule
      this.deviceListeners.set(mac, () => {
        device.helper.removeListeners()
      })
    } catch (_e) {
      if (this.deviceListeners.get(mac) === reservation) {
        this.deviceListeners.delete(mac)
      }
    }
  }

  private async emitDeviceAdvertisement(
    device: any,
    mac: string,
    changedProps?: any
  ) {
    if (this.advCallbacks.size === 0) return

    try {
      let name: string | undefined
      let rssi = -127
      let manufacturerData: Record<number, string> | undefined
      let serviceData: Record<string, string> | undefined
      let serviceUuids: string[] | undefined

      if (changedProps) {
        if (changedProps.Name) {
          name = this.unwrapVariant(changedProps.Name)
        }
        if (changedProps.RSSI !== undefined) {
          rssi = this.unwrapVariant(changedProps.RSSI)
          this.lastRssi.set(mac, rssi)
        } else {
          rssi = this.lastRssi.get(mac) ?? -127
        }
        if (changedProps.ManufacturerData) {
          manufacturerData = this.convertManufacturerData(
            this.unwrapVariant(changedProps.ManufacturerData)
          )
        }
        if (changedProps.ServiceData) {
          serviceData = this.convertServiceData(
            this.unwrapVariant(changedProps.ServiceData)
          )
        }
        if (changedProps.UUIDs) {
          serviceUuids = this.unwrapVariant(changedProps.UUIDs)
        }
      } else {
        // Initial full read
        try {
          const allProps = await device.helper.props()
          name = this.unwrapVariant(allProps?.Name)
          rssi = this.unwrapVariant(allProps?.RSSI) ?? -127
          if (rssi !== -127) this.lastRssi.set(mac, rssi)
          if (allProps?.ManufacturerData) {
            manufacturerData = this.convertManufacturerData(
              this.unwrapVariant(allProps.ManufacturerData)
            )
          }
          if (allProps?.ServiceData) {
            serviceData = this.convertServiceData(
              this.unwrapVariant(allProps.ServiceData)
            )
          }
          if (allProps?.UUIDs) {
            serviceUuids = this.unwrapVariant(allProps.UUIDs)
          }
        } catch (_e) {
          return // Can't read props, skip
        }
      }

      if (rssi === -127 && !manufacturerData && !serviceData) return

      const adv: BLEAdvertisement = {
        mac: mac.toUpperCase(),
        name,
        rssi,
        manufacturerData,
        serviceData,
        serviceUuids,
        providerId: this.providerId,
        timestamp: Date.now(),
        connectable: true // local adapter devices are generally connectable
      }

      for (const cb of this.advCallbacks) {
        try {
          cb(adv)
        } catch (e: any) {
          debug.enabled && debug(`Advertisement callback error: ${e.message}`)
        }
      }
    } catch (e: any) {
      debug.enabled &&
        debug(`Advertisement read error for ${mac}: ${e?.message ?? e}`)
    }
  }

  // -------------------------------------------------------------------------
  // GATT subscribeGATT — declarative lifecycle
  // -------------------------------------------------------------------------

  async subscribeGATT(
    descriptor: GATTSubscriptionDescriptor,
    callback: (charUuid: string, data: Buffer) => void
  ): Promise<GATTSubscriptionHandle> {
    const mac = descriptor.mac.toUpperCase()

    if (this.sessions.has(mac)) {
      throw new Error(`Local provider already has GATT session for ${mac}`)
    }

    const session: LocalGATTSession = {
      descriptor,
      callback,
      device: null,
      gattServer: null,
      connected: false,
      closed: false,
      pollTimers: [],
      periodicWriteTimers: [],
      connectCallbacks: [],
      disconnectCallbacks: [],
      reconnects: new Set()
    }

    this.sessions.set(mac, session)

    try {
      await this.executeGATTLifecycle(session)
    } catch (e: any) {
      // A caller that tries again at once must not meet the old link
      await this.endFailedAttempt(session, mac)
      this.closeSession(session)
      this.sessions.delete(mac)
      throw e
    }

    const handle: GATTSubscriptionHandle = {
      read: async (charUuid: string) => {
        if (!session.gattServer || !session.connected) {
          throw new Error('GATT not connected')
        }
        const service = await session.gattServer.getPrimaryService(
          descriptor.service
        )
        const char = await service.getCharacteristic(charUuid)
        return await char.readValue()
      },
      write: async (charUuid: string, data: Buffer, withResponse?: boolean) => {
        if (!session.gattServer || !session.connected) {
          throw new Error('GATT not connected')
        }
        const service = await session.gattServer.getPrimaryService(
          descriptor.service
        )
        const char = await service.getCharacteristic(charUuid)
        await writeCharacteristic(char, data, withResponse)
      },
      // Resolves once the device is free for another provider: an attempt
      // to connect has settled and the link is down, or the wait ran out
      close: async () => {
        session.closed = true
        const disconnecting = this.closeSession(session)
        this.sessions.delete(mac)
        await settleWithin(
          Promise.allSettled([
            disconnecting,
            session.connecting,
            ...session.reconnects
          ]),
          CLOSE_SETTLE_TIMEOUT_MS
        )
        session.device?.helper.removeListeners()
      },
      get connected() {
        return session.connected
      },
      onDisconnect: (cb: () => void) => {
        session.disconnectCallbacks.push(cb)
      },
      onConnect: (cb: () => void) => {
        session.connectCallbacks.push(cb)
      }
    }

    return handle
  }

  private async executeGATTLifecycle(session: LocalGATTSession) {
    const mac = session.descriptor.mac.toUpperCase()
    const descriptor = session.descriptor

    // Held from just before Connect until services have resolved, see
    // pauseDiscovery()
    let resumeDiscovery: (() => Promise<void>) | undefined
    const resume = () => void resumeDiscovery?.()

    const connecting = this.connectQueue.enqueue(async () => {
      if (session.closed) return undefined

      debug.enabled && debug(`GATT connecting to ${mac}`)

      // 1. Find device. BlueZ may have to rediscover it, so a resume still on
      // its way from an earlier connection lands first
      await this.discoveryCalls
      const device = await this.adapter.waitDevice(mac, GATT_CONNECT_TIMEOUT_MS)
      session.device = device

      // 2. Connect — node-ble only emits 'disconnect' for a device connected
      // through connect()
      resumeDiscovery = await this.pauseDiscovery()
      if (session.closed) {
        resume()
        return undefined
      }
      // Bounded: a Connect call BlueZ never answers would otherwise hold
      // this queue, and every session waiting behind it, forever
      const connectingDevice = device.connect()
      try {
        await this.withSetupDeadline(connectingDevice, `connecting to ${mac}`)
      } catch (e) {
        // Once given up on, the call's own outcome no longer matters
        connectingDevice.catch(() => undefined)
        resume()
        // Makes BlueZ abandon the pending Connect
        await this.abandonDevice(device, mac)
        throw e
      }
      if (session.closed) {
        resume()
        // closeSession() only disconnects a link it knows to be up, and this
        // one came up after it ran
        await this.abandonDevice(device, mac)
        return undefined
      }
      session.connected = true
      // Before anything else is awaited, so that a link lost during setup
      // does not go unnoticed
      const lost = this.watchSessionLink(session, device)
      debug.enabled && debug(`GATT connected to ${mac}`)

      // Wrapped: enqueue() would otherwise adopt, and wait on, the promise
      return { lost }
    })
    session.connecting = connecting
    const link = await connecting.finally(() => {
      if (session.connecting === connecting) session.connecting = undefined
    })

    if (!link || session.closed) {
      resume()
      return
    }

    // 4. Discover service — node-ble waits for ServicesResolved without a
    // timeout, which never comes once the link is gone, nor from a device
    // that stays connected but never finishes service discovery
    const gattServer = await this.resolveServices(
      session.device,
      link.lost,
      mac
    ).finally(resume)
    session.gattServer = gattServer
    const service = await gattServer.getPrimaryService(descriptor.service)

    // 5. Execute init writes
    if (descriptor.init) {
      for (const initWrite of descriptor.init) {
        const char = await service.getCharacteristic(initWrite.uuid)
        await writeCharacteristic(
          char,
          Buffer.from(initWrite.data, 'hex'),
          initWrite.withResponse
        )
      }
    }

    // 6. Subscribe to notification characteristics
    if (descriptor.notify) {
      for (const charUuid of descriptor.notify) {
        const char = await service.getCharacteristic(charUuid)
        await char.startNotifications()
        char.on('valuechanged', (buffer: Buffer) => {
          session.callback(charUuid, buffer)
        })
      }
    }

    // BlueZ serves steps 4-6 from its cache, so they can succeed on a link
    // that has gone in the meantime
    if (!session.connected) {
      throw new Error(`GATT link to ${mac} lost during setup`)
    }

    // 7. Set up poll intervals
    if (descriptor.poll) {
      for (const pollEntry of descriptor.poll) {
        const timer = setInterval(async () => {
          if (!session.connected || session.closed) return
          try {
            const char = await service.getCharacteristic(pollEntry.uuid)
            if (pollEntry.writeBeforeRead) {
              await writeCharacteristic(
                char,
                Buffer.from(pollEntry.writeBeforeRead, 'hex')
              )
            }
            const value = await char.readValue()
            session.callback(pollEntry.uuid, value)
          } catch (e: any) {
            debug.enabled &&
              debug(`Poll error for ${pollEntry.uuid}: ${e.message}`)
          }
        }, pollEntry.intervalMs)
        session.pollTimers.push(timer)
      }
    }

    // 8. Set up periodic writes
    if (descriptor.periodicWrite) {
      for (const pw of descriptor.periodicWrite) {
        const timer = setInterval(async () => {
          if (!session.connected || session.closed) return
          try {
            const char = await service.getCharacteristic(pw.uuid)
            await writeCharacteristic(
              char,
              Buffer.from(pw.data, 'hex'),
              pw.withResponse
            )
          } catch (e: any) {
            debug.enabled &&
              debug(`Periodic write error for ${pw.uuid}: ${e.message}`)
          }
        }, pw.intervalMs)
        session.periodicWriteTimers.push(timer)
      }
    }

    for (const cb of session.connectCallbacks) {
      try {
        cb()
      } catch (_e) {
        // ignore
      }
    }
  }

  // Reports a lost link to the session's plugin and starts reconnecting. The
  // returned promise rejects on that loss, for setup steps that would wait on
  // the dead link indefinitely.
  private watchSessionLink(
    session: LocalGATTSession,
    device: any
  ): Promise<never> {
    const mac = session.descriptor.mac.toUpperCase()
    let failSetup: (e: Error) => void = () => undefined
    const lost = new Promise<never>((_resolve, reject) => {
      failSetup = reject
    })
    // Once setup is over nobody awaits it
    lost.catch(() => undefined)

    const onDisconnect = () => {
      if (session.closed) return
      this.linkLostHandlers.delete(onDisconnect)
      // The reconnect gets a new Device object for the same D-Bus path; this
      // one must stop listening or it reports the next link loss as well
      device.helper.removeListeners()
      session.connected = false
      failSetup(new Error(`GATT link to ${mac} lost`))
      debug.enabled && debug(`GATT disconnected from ${mac}`)
      for (const cb of session.disconnectCallbacks) {
        try {
          cb()
        } catch (_e) {
          // ignore callback errors
        }
      }
      this.clearSessionTimers(session)
      const attemptReconnect = (attempt: number) => {
        const delay = Math.min(
          RECONNECT_BACKOFF_BASE_MS * Math.pow(2, attempt - 1),
          RECONNECT_BACKOFF_MAX_MS
        )
        // Only one reconnect chain may be active per session
        if (session.reconnectTimer) {
          clearTimeout(session.reconnectTimer)
        }
        session.reconnectTimer = setTimeout(() => {
          if (session.closed) return
          const reconnecting = reconnect(attempt)
          session.reconnects.add(reconnecting)
          void reconnecting.finally(() => {
            session.reconnects.delete(reconnecting)
          })
        }, delay)
      }
      const reconnect = async (attempt: number): Promise<void> => {
        debug.enabled &&
          debug(`GATT reconnecting to ${mac} (attempt ${attempt})`)
        try {
          // executeGATTLifecycle fires connectCallbacks itself on success
          await this.executeGATTLifecycle(session)
        } catch (e: any) {
          debug.enabled &&
            debug(`GATT reconnect failed for ${mac}: ${e.message}`)
          await this.endFailedAttempt(session, mac)
          if (!session.closed) {
            const nextDelay = Math.min(
              RECONNECT_BACKOFF_BASE_MS * Math.pow(2, attempt),
              RECONNECT_BACKOFF_MAX_MS
            )
            debug.enabled && debug(`GATT retry ${mac} in ${nextDelay / 1000}s`)
            attemptReconnect(attempt + 1)
          }
        }
      }
      attemptReconnect(1)
    }
    // Bound to this device instance: a reconnect gets a different one, and the
    // previous listener has to come off the device it was put on
    session.removeDisconnectListener?.()
    device.on('disconnect', onDisconnect)
    this.linkLostHandlers.add(onDisconnect)
    session.removeDisconnectListener = () => {
      this.linkLostHandlers.delete(onDisconnect)
      device.removeListener('disconnect', onDisconnect)
    }
    return lost
  }

  private clearSessionTimers(session: LocalGATTSession) {
    for (const timer of session.pollTimers) {
      clearInterval(timer)
    }
    session.pollTimers = []
    for (const timer of session.periodicWriteTimers) {
      clearInterval(timer)
    }
    session.periodicWriteTimers = []
  }

  /** @returns when the disconnect it started has settled */
  private closeSession(session: LocalGATTSession): Promise<void> {
    session.closed = true
    this.clearSessionTimers(session)
    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer)
    }
    if (session.removeDisconnectListener) {
      session.removeDisconnectListener()
      session.removeDisconnectListener = undefined
    }
    let disconnecting = Promise.resolve()
    if (session.device && session.connected) {
      try {
        // device.disconnect() may return a promise that rejects asynchronously
        disconnecting = Promise.resolve(session.device.disconnect()).catch(
          (e: any) => {
            debug.enabled &&
              debug(`device.disconnect() failed: ${e?.message ?? e}`)
          }
        )
      } catch (e: any) {
        debug.enabled && debug(`device.disconnect() threw: ${e?.message ?? e}`)
      }
    }
    session.connected = false
    return disconnecting
  }

  // -------------------------------------------------------------------------
  // connectGATT — raw escape hatch
  // -------------------------------------------------------------------------

  async connectGATT(mac: string): Promise<BLEGattConnection> {
    mac = mac.toUpperCase()

    // Reserve slot before async connect to prevent concurrent oversubscription
    this.rawConnections++
    let slotHeld = true
    const releaseSlot = () => {
      if (!slotHeld) return
      slotHeld = false
      this.rawConnections = Math.max(0, this.rawConnections - 1)
    }
    // Held from just before Connect until services have resolved, see
    // pauseDiscovery()
    let resumeDiscovery: (() => Promise<void>) | undefined

    let connected = false
    const disconnectCallbacks: Array<() => void> = []
    let failSetup: (e: Error) => void = () => undefined
    // Rejects when the link is lost, for setup steps that would wait on the
    // dead link indefinitely
    const lost = new Promise<never>((_resolve, reject) => {
      failSetup = reject
    })
    // Once setup is over nobody awaits it
    lost.catch(() => undefined)
    const linkLostHandlers = this.linkLostHandlers
    // Detaches the link-loss handler once this connection is over, however
    // it ends
    let unwatchLink: () => void = () => undefined

    // Phase timings, to show where a slow or failed setup spent its time
    const phaseNames = ['queue', 'waitDevice', 'Connect', 'services']
    const started = Date.now()
    let mark = started
    const phases: string[] = []
    const endPhase = () => {
      const now = Date.now()
      phases.push(`${phaseNames[phases.length]} ${now - mark}ms`)
      mark = now
    }
    const logPhases = (outcome: 'ready' | 'failed') => {
      if (!debug.enabled) return
      if (outcome === 'failed') {
        phases.push(
          `${phaseNames[phases.length]} ${Date.now() - mark}ms unfinished`
        )
      }
      debug(
        `connectGATT ${mac} ${outcome} after ${Date.now() - started}ms: ${phases.join(', ')}`
      )
    }

    let device: any
    try {
      device = await this.connectQueue.enqueue(async () => {
        endPhase()
        // BlueZ may have to rediscover the device, so a resume still on its
        // way from an earlier connection lands first
        await this.discoveryCalls
        const dev = await this.adapter.waitDevice(mac, GATT_CONNECT_TIMEOUT_MS)
        endPhase()
        resumeDiscovery = await this.pauseDiscovery()
        // node-ble only emits 'disconnect' for a device connected through
        // connect(). Bounded: a Connect call BlueZ never answers would
        // otherwise hold this queue, and the device's reservation, forever.
        const connecting = dev.connect()
        try {
          await this.withSetupDeadline(connecting, `connecting to ${mac}`)
        } catch (e) {
          // Once given up on, the call's own outcome no longer matters
          connecting.catch(() => undefined)
          // Makes BlueZ abandon the pending Connect
          await this.abandonDevice(dev, mac)
          throw e
        }
        endPhase()
        connected = true
        // Before anything else is awaited, so that a link lost during setup
        // does not go unnoticed
        const onLinkLost = () => {
          unwatchLink()
          // A later connectGATT() to the same device gets its own Device
          // object; this one must not report that connection's link loss too
          dev.helper.removeListeners()
          connected = false
          releaseSlot()
          failSetup(new Error(`GATT link to ${mac} lost`))
          for (const cb of disconnectCallbacks) {
            try {
              cb()
            } catch (_e) {
              // ignore
            }
          }
        }
        dev.on('disconnect', onLinkLost)
        linkLostHandlers.add(onLinkLost)
        unwatchLink = () => {
          linkLostHandlers.delete(onLinkLost)
          dev.removeListener('disconnect', onLinkLost)
        }
        return dev
      })
    } catch (e) {
      void resumeDiscovery?.()
      releaseSlot()
      logPhases('failed')
      throw e
    }

    let gattServer: any
    try {
      // node-ble waits for ServicesResolved without a timeout, which never
      // comes once the link is gone - nor from a device that stays connected
      // but never finishes service discovery
      gattServer = await this.resolveServices(device, lost, mac)
      endPhase()
    } catch (e) {
      void resumeDiscovery?.()
      unwatchLink()
      connected = false
      releaseSlot()
      await this.abandonDevice(device, mac)
      logPhases('failed')
      throw e
    }
    logPhases('ready')
    void resumeDiscovery?.()

    const conn: BLEGattConnection = {
      async read(serviceUuid: string, charUuid: string): Promise<Buffer> {
        const service = await gattServer.getPrimaryService(serviceUuid)
        const char = await service.getCharacteristic(charUuid)
        return char.readValue()
      },

      async write(
        serviceUuid: string,
        charUuid: string,
        data: Buffer,
        withResponse?: boolean
      ): Promise<void> {
        const service = await gattServer.getPrimaryService(serviceUuid)
        const char = await service.getCharacteristic(charUuid)
        await writeCharacteristic(char, data, withResponse)
      },

      async startNotifications(
        serviceUuid: string,
        charUuid: string,
        callback: (data: Buffer) => void
      ): Promise<void> {
        const service = await gattServer.getPrimaryService(serviceUuid)
        const char = await service.getCharacteristic(charUuid)
        await char.startNotifications()
        char.on('valuechanged', callback)
      },

      async stopNotifications(
        serviceUuid: string,
        charUuid: string
      ): Promise<void> {
        const service = await gattServer.getPrimaryService(serviceUuid)
        const char = await service.getCharacteristic(charUuid)
        try {
          if (await char.isNotifying()) {
            await char.stopNotifications()
          }
        } catch (_e) {
          // ignore
        }
        char.removeAllListeners('valuechanged')
      },

      async discoverServices(): Promise<BLEGattService[]> {
        const serviceUuids = await gattServer.services()
        const result: BLEGattService[] = []
        for (const uuid of serviceUuids) {
          const service = await gattServer.getPrimaryService(uuid)
          const charUuids = await service.characteristics()
          const chars = []
          for (const charUuid of charUuids) {
            const char = await service.getCharacteristic(charUuid)
            const flags = await char.getFlags()
            chars.push({ uuid: charUuid, properties: flags })
          }
          result.push({ uuid, characteristics: chars })
        }
        return result
      },

      async disconnect(): Promise<void> {
        // BlueZ can signal the disconnect before its reply to the call, and
        // an intended close is not a lost link
        unwatchLink()
        try {
          await device.disconnect()
        } catch (_e) {
          // ignore
        }
        if (connected) {
          connected = false
          releaseSlot()
        }
      },

      get connected() {
        return connected
      },

      onDisconnect(callback: () => void) {
        disconnectCallbacks.push(callback)
      }
    }

    return conn
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  // Waits for ServicesResolved on the Device's own helper, whose listeners the
  // provider already manages, because the wait device.gatt() starts when it
  // finds the services unresolved cannot be cancelled
  private async resolveServices(
    device: any,
    lost: Promise<never>,
    mac: string
  ): Promise<any> {
    let onChange: (props: any) => void = () => undefined
    const resolved = new Promise<void>((resolve) => {
      onChange = (props: any) => {
        if (props.ServicesResolved?.value === true) resolve()
      }
    })
    device.helper.on('PropertiesChanged', onChange)
    let givenUp = false
    try {
      return await this.withSetupDeadline(
        Promise.race([
          (async () => {
            if (!(await device.helper.prop('ServicesResolved'))) {
              await resolved
            }
            // A read answered after setup was given up on describes a device
            // that has since been disconnected, whose services device.gatt()
            // would find unresolved and wait for
            if (givenUp) return undefined
            return device.gatt()
          })(),
          lost
        ]),
        `resolving services of ${mac}`
      )
    } finally {
      givenUp = true
      device.helper.removeListener('PropertiesChanged', onChange)
    }
  }

  // Who lets go of a session's device: while the session is open, the path
  // that ends an attempt disconnects it. Once the session is closed only
  // closeSession() does, or, for a link that comes up after close, the
  // connect step inside the connect queue: any later Disconnect could take
  // down a new session's link to the same device. node-ble drops a Device's
  // listeners only once a Disconnect is answered, so whoever lets go of the
  // device drops them after the bounded wait.
  private async endFailedAttempt(
    session: LocalGATTSession,
    mac: string
  ): Promise<void> {
    // A failed attempt may leave a partial connection behind (connected flag
    // set, poll timers armed). A link that never came up, or went, was let
    // go already.
    const linkUp = session.connected
    session.connected = false
    this.clearSessionTimers(session)
    // Disconnecting a link that is still up is not a link loss to report,
    // nor a reason for a second reconnect chain
    session.removeDisconnectListener?.()
    session.removeDisconnectListener = undefined
    const device = session.device
    if (!device) return
    if (linkUp && !session.closed) await this.abandonDevice(device, mac)
    device.helper.removeListeners()
  }

  // Cleanup after a failed setup, bounded as well: it runs while the connect
  // queue, or the caller's reservation of the device, is still held
  private async abandonDevice(device: any, mac: string): Promise<void> {
    const disconnecting = device.disconnect()
    try {
      await this.withSetupDeadline(disconnecting, `disconnecting ${mac}`)
    } catch (_e) {
      disconnecting.catch(() => undefined)
      // node-ble drops these only once Disconnect is answered
      device.helper.removeListeners()
    }
  }

  private withSetupDeadline<T>(step: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(`${what} timed out after ${GATT_SETUP_TIMEOUT_MS}ms`)
          ),
        GATT_SETUP_TIMEOUT_MS
      )
    })
    return Promise.race([step, deadline]).finally(() => clearTimeout(timer))
  }

  private unwrapVariant(v: any): any {
    if (v === undefined || v === null) return v
    if (v && typeof v === 'object' && 'value' in v) return v.value
    return v
  }

  private convertManufacturerData(
    md: Record<number, any> | undefined
  ): Record<number, string> | undefined {
    if (!md) return undefined
    const result: Record<number, string> = {}
    for (const [id, val] of Object.entries(md)) {
      const buf = this.unwrapVariant(val)
      if (Buffer.isBuffer(buf)) {
        result[Number(id)] = buf.toString('hex')
      } else if (typeof buf === 'string') {
        result[Number(id)] = buf
      }
    }
    return Object.keys(result).length > 0 ? result : undefined
  }

  private convertServiceData(
    sd: Record<string, any> | undefined
  ): Record<string, string> | undefined {
    if (!sd) return undefined
    const result: Record<string, string> = {}
    for (const [uuid, val] of Object.entries(sd)) {
      const buf = this.unwrapVariant(val)
      if (Buffer.isBuffer(buf)) {
        result[uuid] = buf.toString('hex')
      } else if (typeof buf === 'string') {
        result[uuid] = buf
      }
    }
    return Object.keys(result).length > 0 ? result : undefined
  }
}
