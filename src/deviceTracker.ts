import { EventEmitter } from 'events'
import { createDebug } from './debug'

const debug = createDebug('signalk-server:deviceTracker')

const HTTP_ACTIVITY_TIMEOUT_MS = 5 * 60 * 1000

export interface DeviceRuntimeState {
  clientId: string
  isConnected: boolean
  connectionCount: number
  lastSeen: string
  lastIp?: string
  userAgent?: string
  pluginData?: Record<string, Record<string, unknown>>
}

export interface DeviceStateEvent {
  clientId: string
  connected: boolean
  ip?: string
  userAgent?: string
  connectionType?: 'websocket' | 'http'
}

// What onConnect counted. A socket that outlives its device's removal
// holds the removed entry, so its end leaves a re-approved device alone.
export interface DeviceConnection {
  readonly clientId: string
  readonly state: DeviceRuntimeState
}

export class DeviceTracker extends EventEmitter {
  private devices = new Map<string, DeviceRuntimeState>()
  private lastHttpActivity = new Map<string, number>()
  private httpTimer: NodeJS.Timeout | undefined

  constructor(private emitAdminEvent: (event: unknown) => void) {
    super()
    this.httpTimer = setInterval(
      () => this.pruneHttpDevices(),
      HTTP_ACTIVITY_TIMEOUT_MS
    )
    this.httpTimer.unref?.()
  }

  onConnect(
    clientId: string,
    ip?: string,
    userAgent?: string
  ): DeviceConnection {
    const state = this.getOrCreate(clientId)
    const wasConnected = state.isConnected
    const previousUserAgent = state.userAgent
    const previousIp = state.lastIp
    state.connectionCount++
    state.isConnected = true
    state.lastSeen = new Date().toISOString()
    if (ip) {
      state.lastIp = ip
    }
    if (userAgent) {
      state.userAgent = userAgent
    }
    debug(
      'device connected: %s (connections: %d)',
      clientId,
      state.connectionCount
    )
    if (
      !wasConnected ||
      state.userAgent !== previousUserAgent ||
      state.lastIp !== previousIp
    ) {
      this.emitChange({
        clientId,
        connected: true,
        ip,
        userAgent,
        connectionType: 'websocket'
      })
    }
    return { clientId, state }
  }

  onDisconnect({ clientId, state }: DeviceConnection): void {
    if (this.devices.get(clientId) !== state) return
    state.connectionCount = Math.max(0, state.connectionCount - 1)
    state.isConnected =
      state.connectionCount > 0 || this.hasRecentHttpActivity(clientId)
    state.lastSeen = new Date().toISOString()
    debug(
      'device disconnected: %s (connections: %d)',
      clientId,
      state.connectionCount
    )
    if (!state.isConnected) {
      this.emitChange({
        clientId,
        connected: false,
        connectionType: 'websocket'
      })
    }
  }

  onActivity(clientId: string, ip?: string, userAgent?: string): void {
    const state = this.getOrCreate(clientId)
    state.lastSeen = new Date().toISOString()
    this.lastHttpActivity.set(clientId, Date.now())
    const ipChanged = !!ip && ip !== state.lastIp
    if (ip) {
      state.lastIp = ip
    }
    const userAgentChanged = !!userAgent && userAgent !== state.userAgent
    if (userAgent) {
      state.userAgent = userAgent
    }
    if (!state.isConnected || userAgentChanged || ipChanged) {
      state.isConnected = true
      this.emitChange({
        clientId,
        connected: true,
        ip,
        userAgent,
        connectionType: 'http'
      })
    }
  }

  onDeviceRemoved(clientId: string): void {
    const state = this.devices.get(clientId)
    this.devices.delete(clientId)
    this.lastHttpActivity.delete(clientId)
    this.onTokensRevoked(clientId)
    if (state?.isConnected) {
      this.emitChange({ clientId, connected: false })
    }
  }

  // Sockets authenticated with the device's earlier tokens listen for this
  // and close, so a revoked token stops at once rather than at its next
  // check.
  onTokensRevoked(clientId: string): void {
    this.emit('tokensRevoked', clientId)
  }

  getState(clientId: string): DeviceRuntimeState | undefined {
    return this.devices.get(clientId)
  }

  getAllStates(): ReadonlyMap<string, DeviceRuntimeState> {
    return new Map(this.devices)
  }

  setPluginData(
    pluginId: string,
    clientId: string,
    metadata: Record<string, unknown>
  ): void {
    const state = this.getOrCreate(clientId)
    if (!state.pluginData) {
      state.pluginData = {}
    }
    state.pluginData[pluginId] = metadata
    this.emitAdminEvent({
      type: 'DEVICE_STATUS_CHANGE',
      data: { clientId }
    })
  }

  getPluginData(
    pluginId: string,
    clientId: string
  ): Record<string, unknown> | undefined {
    return this.devices.get(clientId)?.pluginData?.[pluginId]
  }

  destroy(): void {
    if (this.httpTimer) {
      clearInterval(this.httpTimer)
      this.httpTimer = undefined
    }
  }

  private getOrCreate(clientId: string): DeviceRuntimeState {
    let state = this.devices.get(clientId)
    if (!state) {
      state = {
        clientId,
        isConnected: false,
        connectionCount: 0,
        lastSeen: new Date().toISOString()
      }
      this.devices.set(clientId, state)
    }
    return state
  }

  private hasRecentHttpActivity(clientId: string): boolean {
    const last = this.lastHttpActivity.get(clientId)
    return last !== undefined && Date.now() - last < HTTP_ACTIVITY_TIMEOUT_MS
  }

  private emitChange(event: DeviceStateEvent): void {
    this.emit('deviceStateChange', event)
    this.emitAdminEvent({
      type: 'DEVICE_STATUS_CHANGE',
      data: event
    })
  }

  private pruneHttpDevices(): void {
    for (const [clientId, state] of this.devices) {
      if (
        state.isConnected &&
        state.connectionCount === 0 &&
        !this.hasRecentHttpActivity(clientId)
      ) {
        state.isConnected = false
        debug('device http timeout: %s', state.clientId)
        this.emitChange({
          clientId: state.clientId,
          connected: false,
          connectionType: 'http'
        })
      }
    }
  }
}
