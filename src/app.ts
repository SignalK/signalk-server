/* eslint-disable @typescript-eslint/no-explicit-any */
import { Delta, ServerAPI, SKVersion, FullSignalK } from '@signalk/server-api'
import { EventEmitter } from 'node:events'
import type { Server } from 'node:http'

import { Config } from './config/config'
import DeltaCache from './deltacache'
import { StalenessEnforcer } from './staleness'
import { WithCrossSiteGuard } from './crossSite'

export interface ServerApp extends ServerAPI, WithCrossSiteGuard {
  started: boolean
  interfaces: { [key: string]: any }
  intervals: NodeJS.Timeout[]
  providers: any[]
  pipedProviders: {
    start: () => any[]
    createPipedProvider: (config: any) => any
    stopProvider: (id: string) => void
    restartProvider: (id: string) => void
  }
  server: any
  secondaryServer?: Server
  // Set only while plain HTTP is served alongside SSL
  plainHttpServer?: Server
  deltaCache: DeltaCache
  stalenessEnforcer?: StalenessEnforcer
  getMaxFailoverTimeoutMs?: (path: string) => number
  getProviderStatus: () => any
  lastServerEvents: { [key: string]: any }
  clients: number
}

export interface SignalKMessageHub extends EventEmitter {
  signalk: FullSignalK
  handleMessage: (
    id: string,
    delta: Partial<Delta>,
    skVersion?: SKVersion
  ) => void
}

export interface WithConfig {
  config: Config
}
