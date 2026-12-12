import { useStore, type SignalKStore } from '../store'
import { sanitizeGnssConfig } from '../store/slices/gnssPositionSlice'
import { fetchAllData } from '../dataFetching'

export type WebSocketStatus =
  'initial' | 'connecting' | 'open' | 'closed' | 'error'

export type DeltaMessageHandler = (message: unknown) => void
export type StatusChangeHandler = (status: WebSocketStatus) => void
export type ServerEventHandler = (data: unknown) => void

// Known server event names: the handleServerEvent switch cases plus
// events delivered only through addServerEventHandler subscriptions.
export type ServerEventType =
  | 'SERVERSTATISTICS'
  | 'PROVIDERSTATUS'
  | 'DEBUG_SETTINGS'
  | 'LOG'
  | 'ACCESS_REQUEST'
  | 'RECEIVE_LOGIN_STATUS'
  | 'DISCOVERY_CHANGED'
  | 'PRIORITYOVERRIDES'
  | 'PRIORITYGROUPS'
  | 'PRIORITYDEFAULTS'
  | 'SOURCEALIASES'
  | 'MULTISOURCEPATHS'
  | 'RECONCILEDGROUPS'
  | 'LIVEPREFERREDSOURCES'
  | 'SOURCEEVICTED'
  | 'SOURCESTATUS'
  | 'HISTORYPROVIDERS'
  | 'N2KDEVICESTATUS'
  | 'POSITION_SOURCES'
  | 'GNSS_SENSORS'
  | 'RESTORESTATUS'
  | 'VESSEL_INFO'
  | 'SOURCEPRIORITIES'
  | 'RECEIVE_APPSTORE_LIST'
  | 'APP_STORE_CHANGED'
  | 'PLUGINS_CHANGED'
  | 'DEVICE_STATUS_CHANGE'

interface WebSocketServiceState {
  status: WebSocketStatus
  skSelf: string | null
  ws: WebSocket | null
}

type Listener = () => void
type ZustandStateSetter = (
  partial:
    Partial<SignalKStore> | ((state: SignalKStore) => Partial<SignalKStore>)
) => void

export class WebSocketService {
  private state: WebSocketServiceState = {
    status: 'initial',
    skSelf: null,
    ws: null
  }

  private listeners = new Set<Listener>()
  private deltaHandlers = new Set<DeltaMessageHandler>()
  private statusHandlers = new Set<StatusChangeHandler>()
  private serverEventHandlers = new Map<
    ServerEventType,
    Set<ServerEventHandler>
  >()
  private reconnectTimer: ReturnType<typeof setInterval> | null = null
  private reconnectAttempts = 0
  private maxReconnectAttempts = Infinity
  private reconnectInterval = 5000
  private zustandSetState: ZustandStateSetter | null = null
  // Last hello.serverStartId we saw, used to detect that the server has
  // been restarted between connections. On change, the client's
  // signalkData mirror is wiped so paths the new server instance no
  // longer publishes don't linger as ghost rows in the Data Browser.
  private lastServerStartId: string | null = null

  setZustandState(setState: ZustandStateSetter): void {
    this.zustandSetState = setState
  }

  connect(isReconnect = false): void {
    if (this.state.ws?.readyState === WebSocket.OPEN) {
      return
    }

    const proto = window.location.protocol === 'https:' ? 'wss' : 'ws'
    // The metadata editor needs to tell a path-specific unit override from a
    // unit that comes from the applied preset, and the server reports the
    // override only when asked.
    const url =
      proto +
      '://' +
      window.location.host +
      `/signalk/v1/stream?serverevents=all&subscribe=none&sendMeta=all&displayUnitsOverride=true`

    this.updateState({ status: 'connecting' })

    const ws = new WebSocket(url)

    ws.onopen = () => {
      console.log('connected')
      this.reconnectAttempts = 0
      this.stopReconnectTimer()
      this.updateState({ status: 'open', ws })

      if (isReconnect) {
        fetchAllData()
        const store = useStore.getState()
        const wasRestarting = store.restarting
        store.setRestarting(false)
        // Only clear the settings restart banner when this reconnect
        // followed an actual restart; a transient disconnect must not
        // hide a still-pending restart reminder.
        if (wasRestarting) {
          store.setRestartRequired(false)
        }
      }
    }

    ws.onmessage = (event: MessageEvent) => {
      const message = JSON.parse(event.data)
      this.handleMessage(message)
    }

    ws.onclose = () => {
      console.log('closed')
      this.updateState({ status: 'closed', ws: null })
      this.startReconnectTimer()
    }

    ws.onerror = () => {
      this.updateState({ status: 'error' })
    }

    this.state.ws = ws
  }

  close(skipReconnect = false): void {
    if (skipReconnect) {
      this.stopReconnectTimer()
      if (this.state.ws) {
        this.state.ws.onclose = null
      }
    }
    this.state.ws?.close()
    this.updateState({ status: 'closed', ws: null })
  }

  reconnect(): void {
    this.close(true)
    this.connect()
  }

  getWebSocket(): WebSocket | null {
    return this.state.ws
  }

  getSkSelf(): string | null {
    return this.state.skSelf
  }

  getStatus(): WebSocketStatus {
    return this.state.status
  }

  // useSyncExternalStore support
  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): WebSocketServiceState => {
    return this.state
  }

  getServerSnapshot = (): WebSocketServiceState => {
    return this.state
  }

  addDeltaHandler(handler: DeltaMessageHandler): () => void {
    this.deltaHandlers.add(handler)
    return () => {
      this.deltaHandlers.delete(handler)
    }
  }

  addStatusHandler(handler: StatusChangeHandler): () => void {
    this.statusHandlers.add(handler)
    return () => {
      this.statusHandlers.delete(handler)
    }
  }

  addServerEventHandler(
    eventType: ServerEventType,
    handler: ServerEventHandler
  ): () => void {
    let handlers = this.serverEventHandlers.get(eventType)
    if (!handlers) {
      handlers = new Set()
      this.serverEventHandlers.set(eventType, handlers)
    }
    handlers.add(handler)
    return () => {
      const current = this.serverEventHandlers.get(eventType)
      if (current) {
        current.delete(handler)
        if (current.size === 0) {
          this.serverEventHandlers.delete(eventType)
        }
      }
    }
  }

  private handleMessage(message: unknown): void {
    const msg = message as Record<string, unknown>

    if (msg.$backpressure) {
      const bp = msg.$backpressure as {
        accumulated: number
        duration: number
      }
      if (this.zustandSetState) {
        this.zustandSetState({
          backpressureWarning: {
            accumulated: bp.accumulated,
            duration: bp.duration,
            timestamp: Date.now()
          }
        } as Partial<SignalKStore>)
        setTimeout(() => {
          if (this.zustandSetState) {
            this.zustandSetState({
              backpressureWarning: null
            } as Partial<SignalKStore>)
          }
        }, 10000)
      }
    }

    if (msg.type) {
      this.handleServerEvent(msg)
      return
    }

    // Hello message — extract skSelf and check for server restart
    if (msg.name) {
      const serverStartId =
        typeof msg.serverStartId === 'string' ? msg.serverStartId : null
      // A different serverStartId than last seen means the server
      // process has restarted; the new instance has none of the old
      // delta cache, so wipe our mirror to drop paths it will never
      // re-publish. First hello on a freshly-loaded page just records
      // the id (no clear, there is nothing cached yet).
      if (
        serverStartId &&
        this.lastServerStartId &&
        serverStartId !== this.lastServerStartId
      ) {
        useStore.getState().clearData()
      }
      if (serverStartId) {
        this.lastServerStartId = serverStartId
      }
      this.updateState({ skSelf: msg.self as string })
      return
    }

    this.dispatchDelta(message)
  }

  private dispatchDelta(message: unknown): void {
    this.deltaHandlers.forEach((handler) => {
      try {
        handler(message)
      } catch (e) {
        console.error('Delta handler error:', e)
      }
    })
  }

  private handleServerEvent(msg: Record<string, unknown>): void {
    const eventType = msg.type as string
    const data = msg.data as Record<string, unknown> | undefined

    // Dispatch to addServerEventHandler subscriptions before the store
    // guard so they receive events even when zustand is not wired yet.
    // eventType is an arbitrary wire string here; unknown names simply
    // find no subscription.
    const handlers = this.serverEventHandlers.get(eventType as ServerEventType)
    if (handlers) {
      handlers.forEach((handler) => {
        try {
          handler(data)
        } catch (e) {
          console.error('Server event handler error:', e)
        }
      })
    }

    if (!this.zustandSetState) return

    switch (eventType) {
      case 'SERVERSTATISTICS':
        this.zustandSetState({
          serverStatistics: data
        } as Partial<SignalKStore>)
        break
      case 'WEBSOCKET_CLIENTS':
        this.zustandSetState({
          websocketClients: msg.data ?? null
        } as Partial<SignalKStore>)
        break
      case 'PROVIDERSTATUS':
        this.zustandSetState({ providerStatus: data } as Partial<SignalKStore>)
        break
      case 'DEBUG_SETTINGS':
        this.zustandSetState((state) => ({
          log: {
            ...state.log,
            debugEnabled:
              (data as { debugEnabled?: string })?.debugEnabled ?? '',
            rememberDebug:
              (data as { rememberDebug?: boolean })?.rememberDebug ?? false
          }
        }))
        break
      case 'LOG': {
        const logData = msg.data as {
          isError?: boolean
          ts: string
          row: string
        }
        useStore.getState().addLogEntry(logData)
        break
      }
      case 'LOG_CLEARED':
        useStore.getState().clearLogEntries()
        break
      case 'ACCESS_REQUEST':
        this.zustandSetState({ accessRequests: data } as Partial<SignalKStore>)
        break
      case 'RECEIVE_LOGIN_STATUS':
        this.zustandSetState({ loginStatus: data } as Partial<SignalKStore>)
        break
      case 'DISCOVERY_CHANGED':
        this.zustandSetState({
          discoveredProviders: data
        } as Partial<SignalKStore>)
        break
      case 'PRIORITYOVERRIDES': {
        const overrides = (data ?? {}) as Record<
          string,
          { sourceRef: string; timeout: string | number }[]
        >
        const store = useStore.getState()
        store.setSourcePrioritiesFromServer(overrides)
        // Override-paths list is implicit in the per-path map under the
        // group-aware engine: every path with an entry is an override.
        store.setPriorityOverridesFromServer(Object.keys(overrides))
        break
      }
      case 'PRIORITYGROUPS':
        useStore
          .getState()
          .setPriorityGroupsFromServer(
            (data ?? []) as unknown as Parameters<
              SignalKStore['setPriorityGroupsFromServer']
            >[0]
          )
        break
      case 'PRIORITYDEFAULTS':
        useStore
          .getState()
          .setPriorityDefaultsFromServer(
            (data ?? {}) as Parameters<
              SignalKStore['setPriorityDefaultsFromServer']
            >[0]
          )
        break
      case 'SOURCEALIASES':
        useStore
          .getState()
          .setSourceAliases((data ?? {}) as Record<string, string>)
        break
      case 'MULTISOURCEPATHS':
        useStore
          .getState()
          .setMultiSourcePaths((data ?? {}) as Record<string, string[]>)
        break
      case 'RECONCILEDGROUPS':
        useStore
          .getState()
          .setReconciledGroups(
            (data ?? []) as Parameters<SignalKStore['setReconciledGroups']>[0]
          )
        break
      case 'LIVEPREFERREDSOURCES':
        useStore
          .getState()
          .mergeLivePreferredSources((data ?? {}) as Record<string, string>)
        break
      case 'SOURCEEVICTED': {
        // Server cleared a source from its cache (priority-group trash
        // / N2K device removal). Drop matching leaves from this
        // client's signalkData mirror so the Data Browser stops
        // showing zombie rows for the evicted source.
        const payload = (data ?? {}) as { sourceRef?: string }
        if (payload.sourceRef) {
          useStore.getState().evictSource(payload.sourceRef)
        }
        break
      }
      case 'SOURCESTATUS':
        useStore
          .getState()
          .setSourceStatus(
            (data ?? []) as Parameters<SignalKStore['setSourceStatus']>[0]
          )
        break
      case 'HISTORYPROVIDERS':
        useStore.getState().setHistoryProviders(
          (data ?? {
            ids: [],
            defaultId: undefined,
            configuredId: undefined,
            configuredAvailable: false
          }) as unknown as Parameters<SignalKStore['setHistoryProviders']>[0]
        )
        break
      case 'N2KDEVICESTATUS':
        // Server pushes the same payload shape as GET /n2kDeviceStatus
        // whenever pgnDataInstances / pgnSourceKeys actually change.
        // Without this the conflict-detection badge in SourceDiscovery
        // is frozen at page-mount state — devices that start or stop
        // publishing a path don't flip the conflict state until the
        // user reloads the page.
        useStore
          .getState()
          .setN2kDeviceStatus(
            (data ?? {}) as Parameters<SignalKStore['setN2kDeviceStatus']>[0]
          )
        break
      case 'POSITION_SOURCES':
        useStore
          .getState()
          .setPositionSources(
            Array.isArray(data)
              ? data.filter((item): item is string => typeof item === 'string')
              : []
          )
        break
      case 'GNSS_SENSORS': {
        useStore.getState().setGnssSensors(sanitizeGnssConfig(data))
        break
      }
      case 'RESTORESTATUS':
        this.zustandSetState({ restoreStatus: data } as Partial<SignalKStore>)
        break
      case 'VESSEL_INFO':
        useStore
          .getState()
          .setVesselInfo(
            (data ?? {}) as Parameters<SignalKStore['setVesselInfo']>[0]
          )
        break
      case 'SOURCEPRIORITIES':
        useStore
          .getState()
          .setSourcePriorities(
            data as Parameters<SignalKStore['setSourcePriorities']>[0]
          )
        break
      case 'RECEIVE_APPSTORE_LIST':
      case 'APP_STORE_CHANGED':
        useStore
          .getState()
          .setAppStore(
            data as unknown as Parameters<SignalKStore['setAppStore']>[0]
          )
        break
      case 'PLUGINS_CHANGED':
        useStore
          .getState()
          .setPlugins(
            data as unknown as Parameters<SignalKStore['setPlugins']>[0]
          )
        break
      default:
        console.debug('Unhandled server event:', eventType)
    }
  }

  private updateState(updates: Partial<WebSocketServiceState>): void {
    const prevStatus = this.state.status
    this.state = { ...this.state, ...updates }

    this.listeners.forEach((listener) => listener())

    if (updates.status && updates.status !== prevStatus) {
      this.statusHandlers.forEach((handler) => {
        try {
          handler(this.state.status)
        } catch (e) {
          console.error('Status handler error:', e)
        }
      })
    }

    if (this.zustandSetState) {
      const zustandUpdates: Record<string, unknown> = {}
      if (updates.status !== undefined) {
        zustandUpdates.wsStatus = updates.status
      }
      if (updates.skSelf !== undefined) {
        zustandUpdates.skSelf = updates.skSelf
      }
      if (updates.ws !== undefined) {
        zustandUpdates.ws = updates.ws
      }
      if (Object.keys(zustandUpdates).length > 0) {
        this.zustandSetState(zustandUpdates as Partial<SignalKStore>)
      }
    }
  }

  private startReconnectTimer(): void {
    if (this.reconnectTimer) return

    this.reconnectTimer = setInterval(() => {
      if (this.reconnectAttempts >= this.maxReconnectAttempts) {
        this.stopReconnectTimer()
        return
      }
      console.log('retry...')
      this.reconnectAttempts++
      this.connect(true)
    }, this.reconnectInterval)
  }

  private stopReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearInterval(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }
}

export const webSocketService = new WebSocketService()

export default webSocketService
