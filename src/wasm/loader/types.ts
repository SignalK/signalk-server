/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * WASM Plugin Type Definitions
 *
 * Shared types and interfaces for WASM plugin system
 */

import { IRouter } from 'express'
import { RouteAccessLevel } from '@signalk/server-api'
import {
  WasmPluginInstance,
  WasmCapabilities,
  WasmFormat
} from '../wasm-runtime'

/**
 * Plugin metadata extracted from package.json and manifest
 */
export interface WasmPluginMetadata {
  id: string
  name: string
  packageName: string
  version: string
  wasmManifest: string
  capabilities: WasmCapabilities
  packageLocation: string
}

/**
 * Runtime plugin instance with state and configuration
 */
export interface WasmPlugin {
  id: string
  name: string
  type: 'wasm'
  packageName: string
  version: string
  enabled: boolean
  enableDebug: boolean
  keywords: string[]
  packageLocation: string
  configPath: string // Signal K config path for VFS/storage
  metadata: WasmPluginMetadata
  instance?: WasmPluginInstance
  router?: IRouter // Express router for plugin routes
  endpointRouter?: IRouter // HTTP endpoints declared by the loaded binary
  status: 'stopped' | 'starting' | 'running' | 'error' | 'crashed'
  statusMessage?: string
  errorMessage?: string
  loadError?: string // Why the binary last failed to load, until one loads
  // Whether the provider status shows a load or start error the server
  // published, which the next successful load replaces
  serverError?: boolean
  schema?: any
  configuration?: any
  crashCount: number
  lastCrash?: Date
  restartBackoff: number // milliseconds
  description?: string
  state?: string
  format?: WasmFormat // Binary format: wasi-p1 or component-model
}

/**
 * One entry of the JSON array a plugin's `http_endpoints` export returns.
 * Without `access` the route is admin-only, like an undeclared Node plugin route.
 */
export interface WasmHttpEndpoint {
  method: string
  path: string
  handler: string
  access?: RouteAccessLevel
}
