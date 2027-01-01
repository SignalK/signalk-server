import { createDebug } from '../../debug'
import type { GATTSubscriptionHandle } from '@signalk/server-api'

const debug = createDebug('signalk-server:api:ble')

// A provider reconnects on its own with a backoff of up to a minute; give it
// that long before moving the device to another provider
export const FAILOVER_AFTER_MS = 60_000
// How often to look for a provider again while none can take the device
export const FAILOVER_RETRY_MS = 15_000

const NO_PROVIDERS: ReadonlySet<string> = new Set()

/** A provider failed to open the session */
export class GATTOpenError extends Error {
  constructor(
    readonly providerId: string,
    readonly reason: unknown
  ) {
    super(
      `BLE provider ${providerId} could not open the session: ${reason instanceof Error ? reason.message : String(reason)}`
    )
  }
}

/**
 * A provider's GATT session. Providers may attach `_fireDisconnect` so the
 * server can deliver disconnect callbacks when the underlying transport is
 * already dead and `close()` cannot fire them.
 */
export type ProviderGATTSession = GATTSubscriptionHandle & {
  _fireDisconnect?: () => void
}

export interface OpenedGATTSession {
  providerId: string
  session: ProviderGATTSession
}

export interface GATTFailoverOptions {
  mac: string
  /** Whether to move the device to another provider (descriptor `failover.enabled`) */
  failover: boolean
  /** Whether a provider not in `excluding` could take the device now */
  hasProvider: (excluding: ReadonlySet<string>) => boolean
  /**
   * Whether the session's own provider could take the device again once
   * the session has given back its slot
   */
  canReopenOn: (providerId: string) => boolean
  /**
   * Open a session on the best provider not in `excluding`, or resolve
   * undefined when none can take the device. A provider that fails rejects
   * with a GATTOpenError.
   */
  open: (
    excluding: ReadonlySet<string>,
    callback: (charUuid: string, data: Buffer) => void
  ) => Promise<OpenedGATTSession | undefined>
  /** Notifications are passed on only while this holds */
  accepts: () => boolean
  callback: (charUuid: string, data: Buffer) => void
  onProviderChange: (providerId: string) => void
  onClose: () => void
  failoverAfterMs?: number
  retryMs?: number
}

/**
 * The handle a plugin holds for a GATT subscription. It stays the same
 * while the subscription moves between providers: when the device has not
 * been connected for a while, or its provider is gone, the subscription is
 * opened again on another provider that sees the device, and the plugin's
 * notification, connect and disconnect callbacks carry on.
 */
export class GATTFailoverSubscription implements GATTSubscriptionHandle {
  private session: ProviderGATTSession | undefined
  private currentProviderId: string | undefined
  // Notifications are passed on from the current session and from one that
  // is being opened, as providers may notify before they return the session
  private currentSessionId = 0
  private openingSessionId = 0
  private nextSessionId = 1
  private closed = false
  private moving = false
  // A lost provider's session that is still closing; every attempt to move
  // waits for it, as the device may take one connection at a time
  private closingLostSession: Promise<void> | undefined
  private failoverTimer: ReturnType<typeof setTimeout> | undefined
  // The move in progress, which close() waits for so that a session it is
  // opening is closed before the device counts as released
  private moveTask: Promise<void> | undefined
  // Providers that failed to open the session since every provider was
  // last tried, so each gets its turn before any is asked again
  private readonly failedThisRound = new Set<string>()
  private readonly connectCallbacks: (() => void)[] = []
  private readonly disconnectCallbacks: (() => void)[] = []

  constructor(private readonly options: GATTFailoverOptions) {}

  get providerId(): string | undefined {
    return this.currentProviderId
  }

  /**
   * Open the first session.
   * @returns false when no provider can take the device
   */
  async start(): Promise<boolean> {
    let opened
    try {
      opened = await this.openSession(NO_PROVIDERS)
    } catch (e) {
      throw e instanceof GATTOpenError ? e.reason : e
    }
    if (!opened) return false
    this.adopt(opened.id, opened.result)
    return true
  }

  async read(charUuid: string): Promise<Buffer> {
    return this.requireSession().read(charUuid)
  }

  async write(
    charUuid: string,
    data: Buffer,
    withResponse?: boolean
  ): Promise<void> {
    return this.requireSession().write(charUuid, data, withResponse)
  }

  get connected(): boolean {
    return this.session?.connected ?? false
  }

  onConnect(callback: () => void): void {
    this.connectCallbacks.push(callback)
  }

  onDisconnect(callback: () => void): void {
    this.disconnectCallbacks.push(callback)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.clearFailoverTimer()
    const session = this.session
    this.session = undefined
    this.options.onClose()
    await session?.close()
    await this.moveTask
    await this.closingLostSession
  }

  /**
   * The current provider is gone. Its session is closed when the provider
   * can still be told, and the subscription moves to another provider.
   */
  providerLost(closeSession: boolean): void {
    if (this.closed) return
    const session = this.session
    const lostProviderId = this.currentProviderId
    this.session = undefined
    this.currentSessionId = 0
    if (session) {
      const wasConnected = session.connected
      session._fireDisconnect?.()
      if (closeSession) {
        const closing = session.close().catch(() => undefined)
        this.closingLostSession = closing
        void closing.then(() => {
          if (this.closingLostSession === closing) {
            this.closingLostSession = undefined
          }
        })
      }
      if (wasConnected) this.fire(this.disconnectCallbacks)
    }
    if (!this.options.failover) {
      this.close().catch(() => undefined)
      return
    }
    this.clearFailoverTimer()
    // A provider may still report free slots while it is being torn down,
    // so the first attempt leaves it out; later retries may take it again
    this.startMove(lostProviderId)
  }

  private requireSession(): ProviderGATTSession {
    if (!this.session) {
      throw new Error(`GATT subscription on ${this.options.mac} has no session`)
    }
    return this.session
  }

  private async openSession(
    excluding: ReadonlySet<string>
  ): Promise<{ id: number; result: OpenedGATTSession } | undefined> {
    const id = this.nextSessionId++
    this.openingSessionId = id
    try {
      const result = await this.options.open(excluding, (charUuid, data) => {
        if (
          !this.closed &&
          this.options.accepts() &&
          (id === this.currentSessionId || id === this.openingSessionId)
        ) {
          this.options.callback(charUuid, data)
        }
      })
      if (result) return { id, result }
      this.endOpening(id)
      return undefined
    } catch (e) {
      this.endOpening(id)
      throw e
    }
  }

  // An opened session keeps passing notifications on until adopt() or
  // dropOpened() takes over, as providers may notify in between
  private endOpening(id: number) {
    if (this.openingSessionId === id) this.openingSessionId = 0
  }

  private async dropOpened(id: number, session: ProviderGATTSession) {
    this.endOpening(id)
    await session.close()
  }

  private adopt(id: number, { providerId, session }: OpenedGATTSession) {
    this.session = session
    this.currentSessionId = id
    this.endOpening(id)
    this.currentProviderId = providerId
    this.options.onProviderChange(providerId)
    session.onConnect(() => {
      if (this.session !== session) return
      this.clearFailoverTimer()
      this.failedThisRound.clear()
      this.fire(this.connectCallbacks)
    })
    session.onDisconnect(() => {
      if (this.session !== session) return
      this.fire(this.disconnectCallbacks)
      this.scheduleFailover(this.options.failoverAfterMs ?? FAILOVER_AFTER_MS)
    })
    if (session.connected) {
      this.failedThisRound.clear()
      this.fire(this.connectCallbacks)
    } else {
      this.scheduleFailover(this.options.failoverAfterMs ?? FAILOVER_AFTER_MS)
    }
  }

  private scheduleFailover(delayMs: number) {
    if (!this.options.failover || this.closed) return
    this.clearFailoverTimer()
    this.failoverTimer = setTimeout(() => {
      this.failoverTimer = undefined
      this.startMove()
    }, delayMs)
    this.failoverTimer.unref?.()
  }

  private clearFailoverTimer() {
    if (this.failoverTimer) {
      clearTimeout(this.failoverTimer)
      this.failoverTimer = undefined
    }
  }

  private startMove(lostProviderId?: string) {
    if (this.moving) return
    const move = this.moveToAnotherProvider(lostProviderId)
    this.moveTask = move
    void move.finally(() => {
      if (this.moveTask === move) this.moveTask = undefined
    })
  }

  private async moveToAnotherProvider(lostProviderId?: string): Promise<void> {
    if (this.closed || this.moving) return
    if (this.session?.connected) return
    const retryMs = this.options.retryMs ?? FAILOVER_RETRY_MS
    // Another provider is preferred, one that has not just failed to open
    // the session first. Without one, a session that stays down is opened
    // again on its own provider: a gateway does not reconnect a session it
    // reported disconnected
    const left = this.session ? this.currentProviderId : lostProviderId
    // A session that stayed down counts as a failed try, as a gateway hands
    // the session back before it has connected
    if (this.session && this.currentProviderId) {
      this.failedThisRound.add(this.currentProviderId)
    }
    const others = new Set(left ? [left] : [])
    let excluding: ReadonlySet<string> = new Set([
      ...others,
      ...this.failedThisRound
    ])
    if (!this.options.hasProvider(excluding)) {
      this.failedThisRound.clear()
      excluding = others
    }
    if (!this.options.hasProvider(excluding)) {
      if (
        !this.session ||
        !this.currentProviderId ||
        !this.options.canReopenOn(this.currentProviderId)
      ) {
        this.scheduleFailover(retryMs)
        return
      }
      excluding = NO_PROVIDERS
    }
    this.moving = true
    try {
      // Most devices take one connection at a time, so the old session is
      // closed before another provider connects
      const old = this.session
      if (old) {
        this.session = undefined
        this.currentSessionId = 0
        await old.close().catch(() => undefined)
      }
      await this.closingLostSession
      if (this.closed) return
      const opened = await this.openSession(excluding)
      if (this.closed) {
        if (opened) await this.dropOpened(opened.id, opened.result.session)
        return
      }
      if (!opened) {
        this.scheduleFailover(retryMs)
        return
      }
      debug.enabled &&
        debug(
          `GATT failover: ${this.options.mac} from ${left ?? 'lost provider'} to ${opened.result.providerId}`
        )
      this.adopt(opened.id, opened.result)
    } catch (e) {
      if (e instanceof GATTOpenError) {
        this.failedThisRound.add(e.providerId)
      }
      debug.enabled &&
        debug(
          `GATT failover for ${this.options.mac} failed: ${e instanceof Error ? e.message : String(e)}`
        )
      this.scheduleFailover(retryMs)
    } finally {
      this.moving = false
    }
  }

  private fire(callbacks: (() => void)[]) {
    for (const callback of callbacks) {
      try {
        callback()
      } catch (e) {
        debug.enabled &&
          debug(
            `GATT callback error: ${e instanceof Error ? e.message : String(e)}`
          )
      }
    }
  }
}
