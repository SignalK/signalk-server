/* eslint-disable @typescript-eslint/no-explicit-any */
import { ServerAPI, WithContext, FullSignalK } from '@signalk/server-api'
import { SecurityStrategy } from './security'
import type { StalenessEnforcer } from './staleness'

export interface HelloMessage {
  name: string
  version: string
  self: string
  roles: string[]
  timestamp: Date
  /**
   * Unique identifier for this server-process start. A fresh value each
   * time the server starts lets reconnecting clients detect that
   * server-side state (delta cache, source registry) has been wiped and
   * drop their own mirrors of paths the new instance may never re-publish.
   */
  serverStartId: string
  /**
   * Protocol features clients can check for before relying on them:
   * - `subscriptionIds`: a subscribe may carry a `subscriptionId`, and an
   *   unsubscribe listing subscriptionIds ends just those subscriptions.
   *   Servers without it close the connection on any unsubscribe other
   *   than unsubscribe-all.
   */
  capabilities: readonly string[]
}

export type ICallback<T> = (error?: Error | null, result?: T) => void

export interface SignalKServer extends ServerAPI {
  config: { defaults: any }
  getHello: () => HelloMessage
  signalk: FullSignalK
  selfId: string
  selfType: string
  securityStrategy: SecurityStrategy
  stalenessEnforcer?: StalenessEnforcer
}

export class Interface {
  start?: () => void
  stop?: () => void
  mdns?: MdnsAdvertisement
}

export interface MdnsAdvertisement {
  name: string
  type: string
  port: number
}

export interface ContextMatcher {
  (_: WithContext): boolean
  literalContext?: string
}
