import { createDebug } from '../../debug'
const debug = createDebug('signalk-server:api:ble:remote')

import cookie from 'cookie'
import { IRouter, Request, Response } from 'express'
import { rejectCrossSiteWebSocket, WithCrossSiteGuard } from '../../crossSite'
import WebSocket from 'ws'
import { Value } from '@sinclair/typebox/value'
import {
  BLEAdvertisement,
  BLEGatewayAdvertisementBatch,
  BLEProvider,
  GATTSubscriptionDescriptor,
  GATTSubscriptionHandle
} from '@signalk/server-api'
import {
  BLEGatewayAdvertisementBatchSchema,
  BLEGatewayDeviceSchema,
  BLEGatewayHello,
  BLEGatewayInboundMessageSchema,
  BLEGatewayInfo,
  BLEGatewayStatus,
  BLEGattSessionEvent
} from '@signalk/server-api/typebox'

// How long to keep a recently-disconnected gateway in the list
const OFFLINE_SNAPSHOT_MS = 60_000

// Devices not reported by a gateway for this long stop counting as seen.
// Matches the BLE API's own device-table staleness window; without this
// the per-gateway MAC set grows without bound under BLE MAC randomization.
const DEVICE_SEEN_TTL_MS = 120_000

// Ping interval for WebSocket keepalive
const PING_INTERVAL_MS = 30_000

// ---------------------------------------------------------------------------
// BLE AD type constants (Bluetooth Core Supplement, Part A)
// ---------------------------------------------------------------------------

const AD_TYPE_INCOMPLETE_16_UUID = 0x02
const AD_TYPE_COMPLETE_16_UUID = 0x03
const AD_TYPE_INCOMPLETE_32_UUID = 0x04
const AD_TYPE_COMPLETE_32_UUID = 0x05
const AD_TYPE_INCOMPLETE_128_UUID = 0x06
const AD_TYPE_COMPLETE_128_UUID = 0x07
const AD_TYPE_SHORTENED_LOCAL_NAME = 0x08
const AD_TYPE_COMPLETE_LOCAL_NAME = 0x09
const AD_TYPE_SERVICE_DATA_16 = 0x16
const AD_TYPE_SERVICE_DATA_32 = 0x20
const AD_TYPE_SERVICE_DATA_128 = 0x21
const AD_TYPE_TX_POWER = 0x0a
const AD_TYPE_MANUFACTURER_DATA = 0xff

// Connectability cannot be derived from the raw AD payload — it lives in
// the advertisement PDU type (ADV_IND vs ADV_NONCONN_IND), which the
// scanner reports separately.  Callers resolve it from the gateway's
// explicit `connectable` field instead.
export interface ParsedAdv {
  name?: string
  manufacturerData?: Record<number, string>
  serviceData?: Record<string, string>
  serviceUuids?: string[]
  txPower?: number
}

/**
 * Parse raw BLE advertisement bytes (AD structures) into typed fields.
 *
 * The input is a hex string encoding the raw advertisement payload as
 * received by the ESP32 scanner.  Each AD structure is:
 *   [length: 1 byte] [type: 1 byte] [data: length-1 bytes]
 */
export function parseAdvData(hex: string): ParsedAdv {
  const buf = Buffer.from(hex, 'hex')
  const result: ParsedAdv = {}
  let offset = 0

  while (offset < buf.length) {
    const len = buf[offset]
    if (len === 0 || offset + len >= buf.length) break
    const adType = buf[offset + 1]
    const data = buf.subarray(offset + 2, offset + 1 + len)

    switch (adType) {
      case AD_TYPE_SHORTENED_LOCAL_NAME: {
        // A complete name (0x09) wins over a shortened one (0x08)
        if (result.name === undefined) {
          result.name = data.toString('utf8')
        }
        break
      }

      case AD_TYPE_COMPLETE_LOCAL_NAME: {
        result.name = data.toString('utf8')
        break
      }

      case AD_TYPE_MANUFACTURER_DATA: {
        if (data.length >= 2) {
          const companyId = data.readUInt16LE(0)
          const payload = data.subarray(2).toString('hex')
          if (!result.manufacturerData) result.manufacturerData = {}
          result.manufacturerData[companyId] = payload
        }
        break
      }

      case AD_TYPE_SERVICE_DATA_16: {
        if (data.length >= 2) {
          const uuid = formatUuid16(data.readUInt16LE(0))
          const payload = data.subarray(2).toString('hex')
          if (!result.serviceData) result.serviceData = {}
          result.serviceData[uuid] = payload
        }
        break
      }

      case AD_TYPE_SERVICE_DATA_32: {
        if (data.length >= 4) {
          const uuid = formatUuid32(data.readUInt32LE(0))
          const payload = data.subarray(4).toString('hex')
          if (!result.serviceData) result.serviceData = {}
          result.serviceData[uuid] = payload
        }
        break
      }

      case AD_TYPE_SERVICE_DATA_128: {
        if (data.length >= 16) {
          const uuid = formatUuid128(data.subarray(0, 16))
          const payload = data.subarray(16).toString('hex')
          if (!result.serviceData) result.serviceData = {}
          result.serviceData[uuid] = payload
        }
        break
      }

      case AD_TYPE_INCOMPLETE_16_UUID:
      case AD_TYPE_COMPLETE_16_UUID: {
        if (!result.serviceUuids) result.serviceUuids = []
        for (let i = 0; i + 1 < data.length; i += 2) {
          result.serviceUuids.push(formatUuid16(data.readUInt16LE(i)))
        }
        break
      }

      case AD_TYPE_INCOMPLETE_32_UUID:
      case AD_TYPE_COMPLETE_32_UUID: {
        if (!result.serviceUuids) result.serviceUuids = []
        for (let i = 0; i + 3 < data.length; i += 4) {
          result.serviceUuids.push(formatUuid32(data.readUInt32LE(i)))
        }
        break
      }

      case AD_TYPE_INCOMPLETE_128_UUID:
      case AD_TYPE_COMPLETE_128_UUID: {
        if (!result.serviceUuids) result.serviceUuids = []
        for (let i = 0; i + 15 < data.length; i += 16) {
          result.serviceUuids.push(formatUuid128(data.subarray(i, i + 16)))
        }
        break
      }

      case AD_TYPE_TX_POWER: {
        if (data.length >= 1) {
          result.txPower = data.readInt8(0)
        }
        break
      }
    }

    offset += 1 + len
  }

  return result
}

/** Expand a 16-bit UUID to the full 128-bit Bluetooth Base UUID string. */
function formatUuid16(short: number): string {
  return `0000${short.toString(16).padStart(4, '0')}-0000-1000-8000-00805f9b34fb`
}

/** Expand a 32-bit UUID to the full 128-bit Bluetooth Base UUID string. */
function formatUuid32(val: number): string {
  return `${(val >>> 0).toString(16).padStart(8, '0')}-0000-1000-8000-00805f9b34fb`
}

/** Format a 128-bit UUID from a 16-byte little-endian buffer. */
function formatUuid128(buf: Buffer): string {
  // BLE transmits UUIDs in little-endian order; reverse to standard big-endian
  const bytes = Array.from(buf).reverse()
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SessionState {
  descriptor: GATTSubscriptionDescriptor
  callback: (charUuid: string, data: Buffer) => void
  connected: boolean
  connectCallbacks: Array<() => void>
  disconnectCallbacks: Array<() => void>
}

interface GatewaySnapshot {
  gatewayId: string
  ipAddress: string | null
  mac: string | null
  hostname: string | null
  firmware: string | null
  maxSlots: number
  connectedAt: number
  disconnectedAt: number
  lastUptime: number
  lastFreeHeap: number
}

// ---------------------------------------------------------------------------
// RemoteGATTSession — one per connected ESP32
// ---------------------------------------------------------------------------

export class RemoteGATTSession {
  readonly gatewayId: string
  readonly ws: WebSocket
  ipAddress: string | null = null
  mac: string | null = null
  hostname: string | null = null
  firmware: string | null = null
  maxSlots = 0
  activeSlots = 0
  uptime = 0
  freeHeap = 0
  readonly connectedAt: number

  private sessions = new Map<string, SessionState>()
  private nextSessionId = 1

  constructor(gatewayId: string, ws: WebSocket) {
    this.gatewayId = gatewayId
    this.ws = ws
    this.connectedAt = Date.now()
  }

  handleHello(msg: BLEGatewayHello) {
    this.maxSlots = msg.max_gatt_connections ?? 0
    this.activeSlots = msg.active_gatt_connections ?? 0
    this.firmware = msg.firmware ?? null
    this.mac = msg.mac ?? null
    this.hostname = msg.hostname ?? null
    debug.enabled &&
      debug(
        `[${this.gatewayId}] hello: ${this.maxSlots} max slots, fw=${this.firmware}, mac=${this.mac}`
      )
  }

  handleMessage(msg: BLEGattSessionEvent | BLEGatewayStatus) {
    if (msg.type === 'status') {
      this.activeSlots = msg.active_gatt_connections ?? 0
      this.maxSlots = msg.max_gatt_connections ?? this.maxSlots
      this.uptime = msg.uptime ?? 0
      this.freeHeap = msg.free_heap ?? 0
      return
    }
    const sessionId = msg.session_id
    switch (msg.type) {
      case 'gatt_connected': {
        const session = this.sessions.get(sessionId)
        if (!session) return
        session.connected = true
        for (const cb of session.connectCallbacks) {
          try {
            cb()
          } catch {
            /* ignore */
          }
        }
        debug.enabled &&
          debug(
            `[${this.gatewayId}] session ${sessionId} connected to ${msg.mac}`
          )
        break
      }
      case 'gatt_data': {
        const session = this.sessions.get(sessionId)
        if (!session?.callback) return
        try {
          session.callback(msg.uuid, Buffer.from(msg.data, 'hex'))
        } catch (e: unknown) {
          debug.enabled &&
            debug(
              `[${this.gatewayId}] data callback error: ${(e as Error).message}`
            )
        }
        break
      }
      case 'gatt_disconnected': {
        const session = this.sessions.get(sessionId)
        if (!session) return
        session.connected = false
        // Released before the callbacks run, so a handle.close() from one
        // finds the session gone and does not release the slot again
        this.sessions.delete(sessionId)
        this.activeSlots = Math.max(0, this.activeSlots - 1)
        for (const cb of session.disconnectCallbacks) {
          try {
            cb()
          } catch {
            /* ignore */
          }
        }
        debug.enabled &&
          debug(
            `[${this.gatewayId}] session ${sessionId} disconnected: ${msg.reason}`
          )
        break
      }
      case 'gatt_error': {
        const session = this.sessions.get(sessionId)
        if (!session) return
        session.connected = false
        this.sessions.delete(sessionId)
        this.activeSlots = Math.max(0, this.activeSlots - 1)
        for (const cb of session.disconnectCallbacks) {
          try {
            cb()
          } catch {
            /* ignore */
          }
        }
        debug.enabled &&
          debug(`[${this.gatewayId}] session ${sessionId} error: ${msg.error}`)
        break
      }
    }
  }

  availableGATTSlots(): number {
    return Math.max(0, this.maxSlots - this.activeSlots)
  }

  async subscribeGATT(
    descriptor: GATTSubscriptionDescriptor,
    callback: (charUuid: string, data: Buffer) => void
  ): Promise<GATTSubscriptionHandle> {
    if (this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(
        `Gateway ${this.gatewayId} WebSocket is not open — cannot subscribe`
      )
    }
    const sessionId = `s${this.nextSessionId++}`

    const cmd: Record<string, unknown> = {
      type: 'gatt_subscribe',
      session_id: sessionId,
      mac: descriptor.mac,
      service: descriptor.service
    }
    if (descriptor.notify) cmd.notify = descriptor.notify
    if (descriptor.poll) {
      cmd.poll = descriptor.poll.map((p) => ({
        uuid: p.uuid,
        interval_ms: p.intervalMs,
        ...(p.writeBeforeRead !== undefined && {
          write_before_read: p.writeBeforeRead
        })
      }))
    }
    if (descriptor.init) {
      cmd.init = descriptor.init.map((i) => ({
        uuid: i.uuid,
        data: i.data,
        ...(i.withResponse !== undefined && { with_response: i.withResponse })
      }))
    }
    if (descriptor.periodicWrite) {
      cmd.periodic_write = descriptor.periodicWrite.map((pw) => ({
        uuid: pw.uuid,
        data: pw.data,
        interval_ms: pw.intervalMs,
        ...(pw.withResponse !== undefined && { with_response: pw.withResponse })
      }))
    }

    this.ws.send(JSON.stringify(cmd))

    const session: SessionState = {
      descriptor,
      callback,
      connected: false,
      connectCallbacks: [],
      disconnectCallbacks: []
    }
    this.sessions.set(sessionId, session)
    this.activeSlots++

    const fireDisconnect = () => {
      session.connected = false
      for (const cb of session.disconnectCallbacks) {
        try {
          cb()
        } catch {
          /* ignore */
        }
      }
    }

    const handle: GATTSubscriptionHandle & { _fireDisconnect: () => void } = {
      read: async (_charUuid: string) => {
        // Remote gateways don't currently support ad-hoc reads;
        // fall back to connectGATT for sensors that need this.
        throw new Error(
          'Ad-hoc GATT read not supported on remote gateways — use connectGATT'
        )
      },
      write: async (charUuid: string, data: Buffer, withResponse?: boolean) => {
        if (this.ws.readyState !== WebSocket.OPEN) {
          throw new Error(
            `Gateway ${this.gatewayId} WebSocket is not open (session=${sessionId})`
          )
        }
        this.ws.send(
          JSON.stringify({
            type: 'gatt_write',
            session_id: sessionId,
            uuid: charUuid,
            data: data.toString('hex'),
            ...(withResponse !== undefined && { with_response: withResponse })
          })
        )
      },
      close: async () => {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(
            JSON.stringify({ type: 'gatt_close', session_id: sessionId })
          )
        }
        // The handle's connected getter reads the session — report
        // false after close, matching LocalBLEProvider
        session.connected = false
        // A session the gateway reported disconnected has given back its slot
        if (this.sessions.delete(sessionId)) {
          this.activeSlots = Math.max(0, this.activeSlots - 1)
        }
      },
      get connected() {
        return session.connected
      },
      onDisconnect: (cb) => {
        session.disconnectCallbacks.push(cb)
      },
      onConnect: (cb) => {
        session.connectCallbacks.push(cb)
      },
      _fireDisconnect: fireDisconnect
    }

    debug.enabled &&
      debug(
        `[${this.gatewayId}] subscribeGATT session=${sessionId} mac=${descriptor.mac}`
      )
    return handle
  }

  handleDisconnect() {
    debug.enabled &&
      debug(
        `[${this.gatewayId}] WS disconnected, cleaning up ${this.sessions.size} sessions`
      )
    for (const session of this.sessions.values()) {
      // Skip callbacks if already fired by releaseGATTClaimsForProvider
      const wasConnected = session.connected
      session.connected = false
      if (!wasConnected) continue
      for (const cb of session.disconnectCallbacks) {
        try {
          cb()
        } catch {
          /* ignore */
        }
      }
    }
    this.sessions.clear()
    this.activeSlots = 0
  }
}

// ---------------------------------------------------------------------------
// RemoteGatewayProvider — owns all ESP32 gateway connections
// ---------------------------------------------------------------------------

type RegisterFn = (id: string, provider: BLEProvider) => void
type UnregisterFn = (id: string) => void
type ReleaseGATTClaimsFn = (providerId: string) => void

// The methods this provider uses from the security strategy. The shared
// SecurityStrategy type in src/security.ts does not declare the WS
// authorization methods — they are attached by token/dummy security —
// so type just the subset needed here, optional for structural
// compatibility with SecurityStrategy.
interface GatewaySecurityStrategy {
  // Shared with SecurityStrategy so the two types stay structurally
  // compatible (all-optional interfaces need a property in common)
  isDummy?: () => boolean
  canAuthorizeWS?: () => boolean
  authorizeWS?: (req: {
    token?: string
    query?: Record<string, string>
    headers?: Record<string, string>
    cookies?: Record<string, string>
  }) => void
}

interface RemoteGatewayApp extends IRouter, WithCrossSiteGuard {
  server?: import('http').Server
  config?: { settings?: { security?: unknown } }
  securityStrategy?: GatewaySecurityStrategy
}

export class RemoteGatewayProvider {
  private sessions = new Map<string, RemoteGATTSession>()
  private snapshots = new Map<string, GatewaySnapshot>()

  // Per-gateway: MAC → Set of advertisement callbacks
  private advCallbacks = new Map<string, Set<(adv: BLEAdvertisement) => void>>()
  // Per-gateway: MAC → last-seen timestamp (ms)
  private seenMacs = new Map<string, Map<string, number>>()
  // Per-gateway: timestamp of last HTTP POST (ms)
  private lastPostTime = new Map<string, number>()
  // Per-gateway: metadata from HTTP POST body (for HTTP-only gateways like C5)
  private httpGatewayMeta = new Map<
    string,
    {
      ipAddress: string | null
      mac: string | null
      hostname: string | null
      firmware: string | null
      uptime: number | null
      freeHeap: number | null
      firstSeen: number
    }
  >()
  private httpPruneTimer?: ReturnType<typeof setInterval>

  constructor(
    private readonly app: RemoteGatewayApp,
    private readonly registerProvider: RegisterFn,
    private readonly unregisterProvider: UnregisterFn,
    private readonly releaseGATTClaims: ReleaseGATTClaimsFn
  ) {}

  attach(router: IRouter) {
    // Guard against duplicate routes, upgrade listeners, and timers if
    // a future caller attaches twice
    if (this.httpPruneTimer) return
    const GW_PATH = `/signalk/v2/api/ble`

    // Prune independently of POST traffic so the last HTTP-only gateway
    // releases its provider and callbacks once it goes quiet, and so
    // per-gateway device sets age out under BLE MAC randomization
    this.httpPruneTimer = setInterval(() => {
      this._pruneStaleHttpGateways()
      this._pruneSeenMacs()
    }, OFFLINE_SNAPSHOT_MS)
    this.httpPruneTimer.unref()

    router.get(`${GW_PATH}/gateways`, (_req: Request, res: Response) => {
      res.json(this.getGatewayInfo())
    })

    router.post(
      `${GW_PATH}/gateway/advertisements`,
      (req: Request, res: Response) => {
        this._handleAdvertisementPost(req, res)
      }
    )

    this._attachWebSocket()
  }

  private _handleAdvertisementPost(req: Request, res: Response) {
    const strategy = this.app.securityStrategy
    if (strategy?.canAuthorizeWS?.()) {
      // Same credential sources as the WebSocket upgrade: let the
      // strategy probe query, headers, and cookies for the token
      const query: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.query)) {
        if (typeof value === 'string') query[key] = value
      }
      const headers: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === 'string') headers[key] = value
        else if (Array.isArray(value) && value.length > 0)
          headers[key] = value[0]
      }
      const cookies = req.headers.cookie ? cookie.parse(req.headers.cookie) : {}
      try {
        if (!strategy.authorizeWS) throw new Error('authorizeWS unavailable')
        strategy.authorizeWS({ query, headers, cookies })
      } catch {
        res.status(401).json({ error: 'Unauthorized' })
        return
      }
    }

    if (
      !Value.Check(
        BLEGatewayAdvertisementBatchSchema,
        [BLEGatewayDeviceSchema],
        req.body
      )
    ) {
      const first = Value.Errors(
        BLEGatewayAdvertisementBatchSchema,
        [BLEGatewayDeviceSchema],
        req.body
      ).First()
      res.status(400).json({
        error: first
          ? `Invalid gateway POST body at ${first.path}: ${first.message}`
          : 'Invalid gateway POST body'
      })
      return
    }
    const body = req.body as BLEGatewayAdvertisementBatch
    const gatewayId = body.gateway_id

    // Store metadata from HTTP POST for gateways without a WebSocket
    // (e.g. ESP32-C5 with limited RAM). The IP comes from the request
    // itself; firmware, mac, hostname, and uptime are optional body fields.
    if (!this.sessions.has(gatewayId)) {
      const existing = this.httpGatewayMeta.get(gatewayId)
      this.httpGatewayMeta.set(gatewayId, {
        ipAddress: req.ip ?? null,
        mac: body.mac ?? null,
        hostname: body.hostname ?? gatewayId,
        firmware: body.firmware ?? null,
        uptime: body.uptime ?? null,
        freeHeap: body.free_heap ?? null,
        firstSeen: existing?.firstSeen ?? Date.now()
      })
    }

    if (!this.sessions.has(gatewayId) && !this.seenMacs.has(gatewayId)) {
      this._registerGatewayProvider(gatewayId)
    }

    const macs = this.seenMacs.get(gatewayId) ?? new Map<string, number>()
    const callbacks = this.advCallbacks.get(gatewayId) ?? new Set()
    const providerId = `ble:gateway:${gatewayId}`

    for (const dev of body.devices) {
      const mac = dev.mac.toUpperCase()
      macs.set(mac, Date.now())

      let name: string | undefined
      let manufacturerData: Record<number, string> | undefined
      let serviceData: Record<string, string> | undefined
      let serviceUuids: string[] | undefined
      let txPower: number | undefined
      let connectable: boolean | undefined

      // Scan-response AD structures extend the advertisement; parse both
      // payloads the same way and merge the scan response over the base
      for (const raw of [dev.adv_data, dev.scan_rsp_data]) {
        if (!raw) continue
        const parsed = parseAdvData(raw)
        if (parsed.name !== undefined) name = parsed.name
        if (parsed.manufacturerData) {
          manufacturerData = { ...manufacturerData, ...parsed.manufacturerData }
        }
        if (parsed.serviceData) {
          serviceData = { ...serviceData, ...parsed.serviceData }
        }
        if (parsed.serviceUuids) {
          serviceUuids = [
            ...new Set([...(serviceUuids ?? []), ...parsed.serviceUuids])
          ]
        }
        if (parsed.txPower !== undefined) txPower = parsed.txPower
      }

      if (dev.manufacturer_data) {
        if (!manufacturerData) manufacturerData = {}
        for (const [id, hex] of Object.entries(dev.manufacturer_data)) {
          manufacturerData[parseInt(id)] = hex
        }
      }
      if (dev.service_data) {
        if (!serviceData) serviceData = {}
        for (const [uuid, hex] of Object.entries(dev.service_data)) {
          serviceData[uuid] = hex
        }
      }
      if (dev.service_uuids) {
        serviceUuids = dev.service_uuids
      }
      if (dev.connectable !== undefined) {
        connectable = dev.connectable
      }
      if (dev.tx_power !== undefined) {
        txPower = dev.tx_power
      }

      const adv: BLEAdvertisement = {
        mac,
        name: dev.name ?? name,
        rssi: dev.rssi,
        manufacturerData,
        serviceData,
        serviceUuids,
        txPower,
        connectable,
        addressType: dev.address_type,
        providerId,
        timestamp: Date.now()
      }

      for (const cb of callbacks) {
        try {
          cb(adv)
        } catch (e: unknown) {
          debug.enabled && debug(`adv callback error: ${(e as Error).message}`)
        }
      }
    }

    this.seenMacs.set(gatewayId, macs)
    this.lastPostTime.set(gatewayId, Date.now())
    this._pruneStaleHttpGateways()
    res.json({ ok: true })
  }

  private _registerGatewayProvider(gatewayId: string) {
    debug.enabled &&
      debug(`Registering provider for gateway: ble:gateway:${gatewayId}`)

    if (!this.advCallbacks.has(gatewayId)) {
      this.advCallbacks.set(gatewayId, new Set())
    }
    if (!this.seenMacs.has(gatewayId)) {
      this.seenMacs.set(gatewayId, new Map())
    }

    const provider: BLEProvider = {
      name: `BLE Gateway: ${gatewayId}`,
      methods: {
        startDiscovery: async () => {},
        stopDiscovery: async () => {},
        getDevices: async () =>
          Array.from(this.seenMacs.get(gatewayId)?.keys() ?? []),
        onAdvertisement: (cb) => {
          const callbacks = this.advCallbacks.get(gatewayId)!
          callbacks.add(cb)
          return () => callbacks.delete(cb)
        },
        supportsGATT: () => {
          const session = this.sessions.get(gatewayId)
          return session ? session.maxSlots > 0 : false
        },
        totalGATTSlots: () => {
          const session = this.sessions.get(gatewayId)
          return session ? session.maxSlots : 0
        },
        availableGATTSlots: () => {
          const session = this.sessions.get(gatewayId)
          return session ? session.availableGATTSlots() : 0
        },
        subscribeGATT: async (descriptor, callback) => {
          const session = this.sessions.get(gatewayId)
          if (!session) {
            throw new Error(
              `Gateway ${gatewayId} has no active WebSocket connection`
            )
          }
          return session.subscribeGATT(descriptor, callback)
        }
      }
    }

    this.registerProvider(`ble:gateway:${gatewayId}`, provider)
  }

  private _unregisterGatewayProvider(gatewayId: string) {
    const providerId = `ble:gateway:${gatewayId}`
    this.unregisterProvider(providerId)
    // Keep advCallbacks and seenMacs so HTTP POST can still re-register
  }

  private _attachWebSocket() {
    const wsPath = `/signalk/v2/api/ble/gateway/ws`
    const wss = new WebSocket.Server({ noServer: true })

    wss.on(
      'connection',
      (ws: WebSocket, request: import('http').IncomingMessage) => {
        debug('Gateway WebSocket connected')
        const gatewayIp: string | null = request.socket?.remoteAddress ?? null

        const strategy = this.app.securityStrategy
        if (strategy?.canAuthorizeWS?.()) {
          // Build a WSConnection-shaped object from the upgrade request and
          // let the security strategy probe for the token in the query,
          // Authorization header, or cookie — same as the main WS endpoint.
          const reqUrl = new URL(
            request.url ?? '/',
            `http://${request.headers.host ?? 'localhost'}`
          )
          const query = Object.fromEntries(reqUrl.searchParams.entries())
          // IncomingHttpHeaders values may be string arrays; the security
          // strategy expects plain strings, so take the first value
          const headers: Record<string, string> = {}
          for (const [key, value] of Object.entries(request.headers)) {
            if (typeof value === 'string') headers[key] = value
            else if (Array.isArray(value) && value.length > 0)
              headers[key] = value[0]
          }
          const cookies = request.headers.cookie
            ? cookie.parse(request.headers.cookie)
            : {}
          try {
            if (!strategy.authorizeWS)
              throw new Error('authorizeWS unavailable')
            strategy.authorizeWS({ query, headers, cookies })
          } catch {
            debug('Gateway WS: unauthorized — closing')
            ws.close(4401, 'Unauthorized')
            return
          }
        }

        let session: RemoteGATTSession | null = null
        let pongReceived = true
        let pingTimer: ReturnType<typeof setInterval> | null = null

        ws.on('pong', () => {
          pongReceived = true
        })

        ws.on('message', (raw: Buffer) => {
          let parsed: unknown
          try {
            parsed = JSON.parse(raw.toString())
          } catch {
            debug('Gateway WS: invalid JSON')
            return
          }
          // Same contract the AsyncAPI spec publishes: frames that don't
          // match the protocol schemas are dropped, not guessed at
          if (!Value.Check(BLEGatewayInboundMessageSchema, parsed)) {
            if (debug.enabled) {
              const first = Value.Errors(
                BLEGatewayInboundMessageSchema,
                parsed
              ).First()
              debug.enabled &&
                debug(
                  `Gateway WS: dropping invalid frame${
                    first ? ` (${first.path}: ${first.message})` : ''
                  }`
                )
            }
            return
          }
          const msg = parsed

          if (msg.type === 'hello' && !session) {
            const gatewayId = msg.gateway_id

            // Close any stale session for same gateway or same IP
            const existing = this.sessions.get(gatewayId)
            if (existing) {
              existing.handleDisconnect()
              this.sessions.delete(gatewayId)
              try {
                existing.ws.terminate()
              } catch {
                /* ignore */
              }
            }
            // Same IP → different gateway_id (reflash with new name)
            for (const [oldId, oldSession] of this.sessions) {
              if (oldSession.ipAddress === gatewayIp && oldId !== gatewayId) {
                debug.enabled &&
                  debug(
                    `Closing stale gateway ${oldId} (same IP as ${gatewayId})`
                  )
                oldSession.handleDisconnect()
                this.sessions.delete(oldId)
                this._unregisterGatewayProvider(oldId)
                try {
                  oldSession.ws.terminate()
                } catch {
                  /* ignore */
                }
              }
            }

            session = new RemoteGATTSession(gatewayId, ws)
            if (gatewayIp) session.ipAddress = gatewayIp
            session.handleHello(msg)
            this.sessions.set(gatewayId, session)
            this.snapshots.delete(gatewayId)

            // Register provider if not yet known (WS-first, before any HTTP POST)
            if (!this.advCallbacks.has(gatewayId)) {
              this._registerGatewayProvider(gatewayId)
            }

            // Send acknowledgement — firmware will close stale GATT sessions on WS reconnect
            ws.send(
              JSON.stringify({ type: 'hello_ack', server_time: Date.now() })
            )
            debug.enabled &&
              debug(`Gateway ${gatewayId} registered via WebSocket`)

            // Keepalive
            pingTimer = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return
              if (!pongReceived) {
                debug.enabled &&
                  debug(`No pong from ${gatewayId} — terminating`)
                ws.terminate()
                return
              }
              pongReceived = false
              ws.ping()
            }, PING_INTERVAL_MS)
          } else if (session && msg.type !== 'hello') {
            session.handleMessage(msg)
          }
        })

        ws.on('close', () => {
          if (pingTimer) clearInterval(pingTimer)
          if (!session) return

          const { gatewayId } = session
          debug.enabled && debug(`Gateway ${gatewayId} WebSocket closed`)

          this.snapshots.set(gatewayId, {
            gatewayId,
            ipAddress: session.ipAddress,
            mac: session.mac,
            hostname: session.hostname,
            firmware: session.firmware,
            maxSlots: session.maxSlots,
            connectedAt: session.connectedAt,
            disconnectedAt: Date.now(),
            lastUptime: session.uptime,
            lastFreeHeap: session.freeHeap
          })
          setTimeout(
            () => this.snapshots.delete(gatewayId),
            OFFLINE_SNAPSHOT_MS
          ).unref()

          // Release GATT claims held through this gateway before firing disconnect callbacks,
          // so plugins can immediately re-claim via another provider.
          this.releaseGATTClaims(`ble:gateway:${gatewayId}`)
          session.handleDisconnect()
          this.sessions.delete(gatewayId)
          // Don't unregister provider — keeps it in the providers list with 0 slots
          // so the UI shows it as offline rather than disappearing entirely
        })

        ws.on('error', (err) => {
          debug.enabled && debug(`Gateway WS error: ${err.message}`)
        })
      }
    )

    const tryAttach = () => {
      const server = this.app.server
      if (!server) {
        setTimeout(tryAttach, 1000).unref()
        return
      }
      server.on(
        'upgrade',
        (
          request: import('http').IncomingMessage,
          socket: import('net').Socket,
          head: Buffer
        ) => {
          // A malformed Host header must not throw in the upgrade listener
          let url: URL
          try {
            url = new URL(
              request.url ?? '/',
              `http://${request.headers.host ?? 'localhost'}`
            )
          } catch {
            socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
            socket.destroy()
            return
          }
          if (url.pathname === wsPath) {
            if (rejectCrossSiteWebSocket(this.app, request, socket)) return
            wss.handleUpgrade(request, socket, head, (ws: WebSocket) => {
              wss.emit('connection', ws, request)
            })
          }
        }
      )
      debug.enabled && debug(`Gateway WebSocket endpoint ready at ${wsPath}`)
    }
    tryAttach()
  }

  /** An HTTP-only gateway is fresh while a POST arrived within the TTL. */
  private _isHttpGatewayFresh(gatewayId: string): boolean {
    const lastPost = this.lastPostTime.get(gatewayId) ?? 0
    return Date.now() - lastPost <= OFFLINE_SNAPSHOT_MS
  }

  /** Drop per-gateway device entries not reported within the TTL. */
  private _pruneSeenMacs() {
    const cutoff = Date.now() - DEVICE_SEEN_TTL_MS
    for (const macs of this.seenMacs.values()) {
      for (const [mac, lastSeen] of macs) {
        if (lastSeen < cutoff) macs.delete(mac)
      }
    }
  }

  /**
   * Remove state for HTTP-only gateways that haven't POSTed within the
   * snapshot TTL.  Runs on a periodic timer and from the POST handler —
   * keeping `getGatewayInfo` a pure read.
   */
  private _pruneStaleHttpGateways() {
    for (const [gatewayId] of this.seenMacs) {
      if (this.sessions.has(gatewayId) || this.snapshots.has(gatewayId))
        continue
      if (!this._isHttpGatewayFresh(gatewayId)) {
        this.seenMacs.delete(gatewayId)
        this.lastPostTime.delete(gatewayId)
        this.httpGatewayMeta.delete(gatewayId)
        this.advCallbacks.delete(gatewayId)
        this._unregisterGatewayProvider(gatewayId)
      }
    }
  }

  getGatewayInfo(): BLEGatewayInfo[] {
    const result: BLEGatewayInfo[] = []

    for (const [gatewayId, session] of this.sessions) {
      result.push({
        gatewayId,
        providerId: `ble:gateway:${gatewayId}`,
        online: true,
        ipAddress: session.ipAddress,
        mac: session.mac,
        hostname: session.hostname,
        firmware: session.firmware,
        connectedAt: session.connectedAt,
        uptime: session.uptime,
        freeHeap: session.freeHeap,
        gattSlots: {
          total: session.maxSlots,
          available: session.availableGATTSlots()
        },
        deviceCount: this.seenMacs.get(gatewayId)?.size ?? 0
      })
    }

    for (const [gatewayId, snap] of this.snapshots) {
      if (this.sessions.has(gatewayId)) continue
      result.push({
        gatewayId,
        providerId: `ble:gateway:${gatewayId}`,
        online: false,
        ipAddress: snap.ipAddress,
        mac: snap.mac,
        hostname: snap.hostname,
        firmware: snap.firmware,
        connectedAt: snap.connectedAt,
        disconnectedAt: snap.disconnectedAt,
        uptime: snap.lastUptime,
        freeHeap: snap.lastFreeHeap,
        gattSlots: { total: snap.maxSlots, available: 0 },
        deviceCount: 0
      })
    }

    // Gateways posting via HTTP but not connected via WebSocket
    // (e.g. ESP32-C5 with no WS, or reconnecting after snapshot TTL).
    // Only shown if a POST arrived within the snapshot TTL window.
    for (const [gatewayId] of this.seenMacs) {
      if (this.sessions.has(gatewayId) || this.snapshots.has(gatewayId))
        continue
      if (!this._isHttpGatewayFresh(gatewayId)) continue
      const meta = this.httpGatewayMeta.get(gatewayId)
      result.push({
        gatewayId,
        providerId: `ble:gateway:${gatewayId}`,
        online: true,
        ipAddress: meta?.ipAddress ?? null,
        mac: meta?.mac ?? null,
        hostname: meta?.hostname ?? gatewayId,
        firmware: meta?.firmware ?? null,
        connectedAt: meta?.firstSeen ?? null,
        uptime: meta?.uptime ?? undefined,
        freeHeap: meta?.freeHeap ?? undefined,
        gattSlots: { total: 0, available: 0 },
        deviceCount: this.seenMacs.get(gatewayId)?.size ?? 0
      })
    }

    return result
  }
}
