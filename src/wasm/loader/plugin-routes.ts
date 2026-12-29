/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-require-imports */
/* eslint-disable @typescript-eslint/no-unused-vars */
/**
 * WASM Plugin HTTP Route Handlers
 *
 * Handles HTTP route registration and request handling for WASM plugins.
 * Includes custom endpoint routing, log streaming, and basic REST API endpoints.
 */

import * as path from 'path'
import * as express from 'express'
import { IRouter, Request, Response } from 'express'
import { spawn } from 'child_process'
import * as readline from 'readline'
import Debug from 'debug'
import { RouteAccessLevel, RoutePermission } from '@signalk/server-api'
import { WasmHttpEndpoint, WasmPlugin } from './types'
import { PluginRoutePermission, WithSecurityStrategy } from '../../security'
import { WasmPluginInstance } from '../wasm-runtime'
import { getWasmRuntime } from '../wasm-runtime'
import {
  cleanupResourceProviders,
  updateResourceProviderInstance
} from '../bindings/resource-provider'
import {
  cleanupWeatherProviders,
  updateWeatherProviderInstance
} from '../bindings/weather-provider'
import {
  cleanupRadarProviders,
  updateRadarProviderInstance
} from '../bindings/radar-provider'
import {
  getPluginStoragePaths,
  initializePluginVfs,
  readPluginConfig,
  writePluginConfig
} from '../wasm-storage'
import { SERVERROUTESPREFIX } from '../../constants'
import {
  callBufferAbi,
  METADATA_BUFFER_BYTES,
  RESPONSE_BUFFER_BYTES
} from '../utils/buffer-abi'

const debug = Debug('signalk:wasm:loader')

/**
 * Helper to support both prefixed and non-prefixed routes
 */
export function backwardsCompat(url: string) {
  return [`${SERVERROUTESPREFIX}${url}`, url]
}

const pluginLoads = new Map<string, Promise<void>>()

/**
 * Run a plugin's loads one after another, so two saves cannot both load a
 * binary and leave one instance running that was never started. Each load
 * acts on the plugin's settings as they are when it runs.
 */
function queueLoad(pluginId: string, load: () => Promise<void>): Promise<void> {
  const queued = (pluginLoads.get(pluginId) ?? Promise.resolve()).then(load)
  const settled = queued.catch(() => undefined)
  pluginLoads.set(pluginId, settled)
  void settled.then(() => {
    if (pluginLoads.get(pluginId) === settled) {
      pluginLoads.delete(pluginId)
    }
  })
  return queued
}

/**
 * Show why a plugin's binary did not load as its error in Plugin Config
 */
export function reportLoadFailure(
  app: any,
  plugin: WasmPlugin,
  error: unknown
): void {
  const reason = error instanceof Error ? error.message : String(error)
  // The runtime's own errors already say what failed to load
  const message = reason.startsWith('Failed to load')
    ? reason
    : `Failed to load: ${reason}`
  plugin.status = 'error'
  plugin.state = 'error'
  plugin.errorMessage = message
  plugin.loadError = message
  plugin.serverError = true
  app.setPluginError?.(plugin.id, message)
}

/**
 * Handle /api/logs request directly in Node.js (for signalk-logviewer plugin)
 * Reading the logs means spawning journalctl or tail, which a WASM plugin
 * cannot do, and the up to 50000 lines can exceed the response size a WASM
 * handler may return (MAX_BUFFER_ABI_RESPONSE_BYTES)
 */
export async function handleLogViewerRequest(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const lines = parseInt(req.query.lines as string) || 2000
    const maxLines = Math.min(lines, 50000) // Cap at 50000 lines

    debug(`[logviewer] Fetching ${maxLines} log lines via Node.js streaming`)

    // Try journalctl first
    const p = spawn('journalctl', [
      '-u',
      'signalk',
      '-n',
      maxLines.toString(),
      '--output=short-iso',
      '--no-pager'
    ])

    const logLines: string[] = []
    let hasError = false
    let errorOutput = ''

    // Stream lines using readline
    const rl = readline.createInterface({
      input: p.stdout,
      crlfDelay: Infinity
    })

    rl.on('line', (line) => {
      if (line.trim().length > 0) {
        logLines.push(line)
      }
    })

    p.stderr.on('data', (data) => {
      errorOutput += data.toString()
    })

    p.on('error', (err) => {
      debug(`[logviewer] journalctl spawn error: ${err.message}`)
      hasError = true
    })

    // Wait for process to complete
    await new Promise<void>((resolve) => {
      p.on('close', (code) => {
        debug(`[logviewer] journalctl exited with code ${code}`)
        if (code !== 0) {
          hasError = true
        }
        resolve()
      })
    })

    if (hasError || logLines.length === 0) {
      debug(`[logviewer] journalctl failed, trying file-based logs`)

      // Fallback to reading from file
      try {
        const tailP = spawn('tail', [
          '-n',
          maxLines.toString(),
          '/var/log/syslog'
        ])
        logLines.length = 0 // Clear array

        const tailRl = readline.createInterface({
          input: tailP.stdout,
          crlfDelay: Infinity
        })

        tailRl.on('line', (line) => {
          if (line.trim().length > 0) {
            logLines.push(line)
          }
        })

        await new Promise<void>((resolve) => {
          tailP.on('close', () => resolve())
        })
      } catch (tailErr) {
        debug(`[logviewer] tail also failed: ${tailErr}`)
      }
    }

    if (logLines.length === 0) {
      res.status(404).json({
        error: 'Could not find logs',
        message: 'Tried journalctl and file-based logs'
      })
      return
    }

    debug(
      `[logviewer] Retrieved ${logLines.length} log lines, sending response`
    )

    // Send response
    res.json({
      lines: logLines,
      count: logLines.length,
      source: 'journalctl',
      format: 'short-iso'
    })
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    debug(`[logviewer] Error handling request: ${errorMsg}`)
    res.status(500).json({ error: errorMsg })
  }
}

const ROUTE_ACCESS_LEVELS: ReadonlySet<string> = new Set<RouteAccessLevel>([
  'readonly',
  'readwrite'
])

/**
 * The access level one WASM endpoint declares, mirroring `router.access()`
 * for Node plugins. Endpoints without a recognised level stay admin-only.
 */
function toRoutePermission(endpoint: WasmHttpEndpoint): PluginRoutePermission {
  const method = endpoint.method.toUpperCase() as RoutePermission['method']
  const { access, path } = endpoint
  if (access !== undefined && ROUTE_ACCESS_LEVELS.has(access)) {
    return { method, path, permission: access }
  }
  if (access !== undefined) {
    debug(
      `Ignoring unknown access level "${access}" for ${endpoint.method} ${path}, route stays admin-only`
    )
  }
  return { method, path, permission: 'admin' }
}

interface EndpointRoutes {
  router: IRouter
  // Every endpoint in registration order: the access gate takes the first
  // entry matching a request, which must be the route that handles it
  permissions: PluginRoutePermission[]
}

/**
 * Serve the endpoints of the loaded binary and replace the access levels
 * recorded for the previous one, so a level the new binary drops or
 * changes no longer applies
 */
function installEndpointRoutes(
  app: WithSecurityStrategy,
  plugin: WasmPlugin,
  routes: EndpointRoutes | undefined
): void {
  // Absent when security is disabled, where every route is reachable anyway
  app.securityStrategy.replacePluginRoutePermissions?.(
    plugin.id,
    routes?.permissions ?? []
  )
  plugin.endpointRouter = routes?.router
}

/**
 * (Re)build the router for the HTTP endpoints the loaded binary declares,
 * replacing the endpoints of any previously loaded binary, and record each
 * endpoint's declared access level with the security strategy. Returns
 * false when the declaration cannot be read; the plugin then serves no
 * endpoints.
 */
export function setupPluginSpecificRoutes(
  app: WithSecurityStrategy,
  plugin: WasmPlugin
): boolean {
  installEndpointRoutes(app, plugin, undefined)
  if (!plugin.instance) {
    debug(`No instance for ${plugin.id}`)
    return true
  }
  try {
    installEndpointRoutes(
      app,
      plugin,
      buildEndpointRoutes(plugin, plugin.instance)
    )
    return true
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    debug(`Failed to register HTTP endpoints: ${errorMsg}`)
    return false
  }
}

/**
 * Build the router and access levels for the HTTP endpoints `instance`
 * declares. Throws if the declaration cannot be read. Handlers call into
 * `plugin.instance` at request time, so the router belongs with the
 * instance it was built from.
 */
function buildEndpointRoutes(
  plugin: WasmPlugin,
  instance: WasmPluginInstance
): EndpointRoutes | undefined {
  // Check for http_endpoints in either AssemblyScript loader or raw WASM exports
  const hasAsEndpoints =
    instance.asLoader &&
    typeof instance.asLoader.exports.http_endpoints === 'function'
  const hasRustEndpoints =
    instance.instance &&
    typeof (instance.instance.exports as any).http_endpoints === 'function'

  if (!hasAsEndpoints && !hasRustEndpoints) {
    debug(`No custom HTTP endpoints for ${plugin.id}`)
    return undefined
  }

  const router = express.Router()

  let endpointsJson: string

  // Check if this is an AssemblyScript or Rust plugin
  const asLoader = instance.asLoader
  if (asLoader && typeof asLoader.exports.http_endpoints === 'function') {
    // AssemblyScript: http_endpoints() returns a string pointer
    const ptr = asLoader.exports.http_endpoints()
    endpointsJson = asLoader.exports.__getString(ptr)
    debug(
      `Got http_endpoints from AssemblyScript: ${endpointsJson.substring(0, 200)}`
    )
  } else {
    // Rust: http_endpoints(out_ptr, out_max_len) -> written_len
    const rawExports = instance.instance.exports as any
    if (
      typeof rawExports.allocate === 'function' &&
      typeof rawExports.http_endpoints === 'function'
    ) {
      endpointsJson = callBufferAbi(
        rawExports,
        'http_endpoints',
        rawExports.http_endpoints,
        METADATA_BUFFER_BYTES
      )
      debug(`Got http_endpoints from Rust: ${endpointsJson.substring(0, 200)}`)
    } else {
      debug(
        `http_endpoints export exists but plugin type unknown for ${plugin.id}`
      )
      return undefined
    }
  }

  const endpoints: WasmHttpEndpoint[] = JSON.parse(endpointsJson)
  debug(`Registering ${endpoints.length} HTTP endpoints for ${plugin.id}`)
  const permissions: PluginRoutePermission[] = []

  for (const endpoint of endpoints) {
    const { method, path: endpointPath, handler } = endpoint
    const routeMethod = method.toLowerCase() as
      'get' | 'post' | 'put' | 'delete'

    if (!['get', 'post', 'put', 'delete'].includes(routeMethod)) {
      debug(`Skipping unsupported method: ${method}`)
      continue
    }

    debug(`Registering ${method} ${endpointPath} -> ${handler}`)
    permissions.push(toRoutePermission(endpoint))

    router[routeMethod](endpointPath, async (req: Request, res: Response) => {
      // Set a timeout to catch hangs (declare outside try so catch can access it)
      let timeout: NodeJS.Timeout | null = null

      try {
        debug(
          `HTTP ${method} ${endpointPath} called - req.path: ${req.path}, req.url: ${req.url}`
        )

        // SPECIAL CASE: Handle /api/logs directly in Node.js for signalk-logviewer
        if (
          plugin.id === 'signalk-logviewer' &&
          endpointPath === '/api/logs' &&
          method === 'GET'
        ) {
          debug(`Intercepting /api/logs for logviewer - handling in Node.js`)
          return handleLogViewerRequest(req, res)
        }

        // Build request context for WASM plugin
        const requestContext = JSON.stringify({
          method: req.method,
          path: req.path,
          query: req.query,
          params: req.params,
          body: req.body,
          headers: req.headers
        })

        debug(
          `Calling WASM handler ${handler} with context: ${requestContext.substring(0, 200)}`
        )

        // Use AssemblyScript loader if available (handles strings automatically)
        const asLoader = plugin.instance!.asLoader
        let responseJson: string

        // Set a timeout to catch hangs
        // Note: We cannot actually interrupt WASM execution, but we can detect hangs
        let handlerTimedOut = false
        timeout = setTimeout(() => {
          handlerTimedOut = true
          debug(
            `ERROR: Handler ${handler} exceeded 10 second timeout - responding with error`
          )
          debug(
            `WARNING: WASM execution cannot be interrupted, server may remain partially blocked`
          )
          // Send error response even though handler is still running
          if (!res.headersSent) {
            res.status(504).json({
              error: 'Plugin handler timeout',
              message:
                'The WASM plugin took too long to respond. This indicates a performance issue in the plugin code.'
            })
          }
        }, 10000) // 10 second hard timeout

        if (asLoader) {
          // AssemblyScript plugin with loader - strings handled automatically!
          debug(`Using AssemblyScript loader for handler ${handler}`)

          const handlerFunc = asLoader.exports[handler]
          if (typeof handlerFunc !== 'function') {
            debug(`Handler function ${handler} not found in WASM exports`)
            if (timeout) clearTimeout(timeout)
            return res
              .status(500)
              .json({ error: `Handler function ${handler} not found` })
          }

          // Create an AssemblyScript string in WASM memory using __newString
          const requestPtr = asLoader.exports.__newString(requestContext)
          const requestLen = requestContext.length

          debug(
            `Calling handler with string ptr=${requestPtr}, len=${requestLen}`
          )

          // Call handler - it returns an AssemblyScript string pointer
          let asStringPtr: number
          try {
            debug(`About to call handler function...`)
            asStringPtr = handlerFunc(requestPtr, requestLen)
            debug(
              `Handler function call completed, returned pointer: ${asStringPtr}`
            )
          } catch (handlerError) {
            const handlerErrMsg =
              handlerError instanceof Error
                ? handlerError.message
                : String(handlerError)
            debug(`ERROR: Handler function threw exception: ${handlerErrMsg}`)
            debug(
              `Stack: ${handlerError instanceof Error ? handlerError.stack : 'N/A'}`
            )
            throw new Error(`WASM handler crashed: ${handlerErrMsg}`)
          }

          // Check if we already sent timeout response
          if (handlerTimedOut) {
            debug(`Handler completed after timeout - discarding result`)
            return
          }

          // Use __getString to decode the AssemblyScript string
          try {
            debug(`About to decode string from pointer ${asStringPtr}...`)
            responseJson = asLoader.exports.__getString(asStringPtr)
            debug(`String decoded successfully, length: ${responseJson.length}`)
            debug(
              `WASM handler returned (via loader): ${responseJson.substring(0, 500)}`
            )
          } catch (decodeError) {
            const decodeErrMsg =
              decodeError instanceof Error
                ? decodeError.message
                : String(decodeError)
            debug(`ERROR: Failed to decode response string: ${decodeErrMsg}`)
            throw new Error(`Failed to decode WASM response: ${decodeErrMsg}`)
          }
        } else {
          // Rust plugins use buffer-based string passing
          debug(`Using raw exports for handler ${handler} (Rust buffer-based)`)
          const rawExports = plugin.instance!.instance.exports as any
          const handlerFunc = rawExports[handler]

          if (typeof handlerFunc !== 'function') {
            debug(`Handler function ${handler} not found in WASM exports`)
            if (timeout) clearTimeout(timeout)
            return res
              .status(500)
              .json({ error: `Handler function ${handler} not found` })
          }

          // Check if this is a Rust plugin with allocate/deallocate
          if (typeof rawExports.allocate === 'function') {
            responseJson = callBufferAbi(
              rawExports,
              handler,
              handlerFunc,
              RESPONSE_BUFFER_BYTES,
              requestContext
            )
            debug(
              `Rust handler returned ${responseJson.length} chars: ${responseJson.substring(0, 200)}`
            )
          } else {
            // Fallback for unknown plugin types - try direct call
            responseJson = handlerFunc(requestContext)
          }
        }

        const response = JSON.parse(responseJson)

        // Set status code and headers
        res.status(response.statusCode || 200)
        if (response.headers) {
          Object.entries(response.headers).forEach(([key, value]) => {
            res.setHeader(key, value as string)
          })
        }

        // Send body - try to parse as JSON if it's a string, otherwise send as-is
        let body = response.body
        if (typeof body === 'string') {
          const contentType = res.getHeader('content-type')
          if (
            typeof contentType === 'string' &&
            contentType.includes('application/json')
          ) {
            try {
              // Try to parse the string as JSON - if it's double-escaped, this will fix it
              body = JSON.parse(body)
            } catch (e) {
              // If parsing fails, send the string as-is (might be plain text)
              debug(
                `Warning: Could not parse body as JSON, sending as string: ${e}`
              )
            }
          }
        }

        if (timeout) clearTimeout(timeout)
        debug(`Handler completed successfully, sending response`)
        res.send(body)
      } catch (error) {
        if (timeout) clearTimeout(timeout)
        const errorMsg = error instanceof Error ? error.message : String(error)
        const stack = error instanceof Error ? error.stack : 'N/A'
        debug(`Error in HTTP endpoint ${method} ${endpointPath}: ${errorMsg}`)
        debug(`Stack trace: ${stack}`)
        res.status(500).json({ error: errorMsg })
      }
    })
  }

  debug(`Added plugin-specific routes for ${plugin.id}`)
  return { router, permissions }
}

/**
 * Set up REST API routes for a WASM plugin
 */
export function setupWasmPluginRoutes(
  app: any,
  plugin: WasmPlugin,
  configPath: string,
  updateWasmPluginConfig: (
    app: any,
    pluginId: string,
    configuration: any,
    configPath: string,
    options?: { restart?: boolean }
  ) => Promise<void>,
  startWasmPlugin: (app: any, pluginId: string) => Promise<void>,
  unloadWasmPlugin: (app: any, pluginId: string) => Promise<void>,
  stopWasmPlugin: (pluginId: string) => Promise<void>
): void {
  const router = express.Router()

  // GET /plugins/:id - Get plugin info
  router.get('/', (req: Request, res: Response) => {
    res.json({
      enabled: plugin.enabled,
      enabledByDefault: false,
      id: plugin.id,
      name: plugin.name,
      version: plugin.version
    })
  })

  /**
   * Load the binary afresh and start it, so a rebuilt plugin.wasm takes
   * effect without restarting the server
   */
  async function loadAndStart(): Promise<void> {
    debug(`Loading WASM binary for ${plugin.id}...`)

    // Every failure from here until the binary has described itself is a
    // failed load, reported as one
    let instance: WasmPluginInstance | undefined
    let pluginName: string
    let schema: object
    let endpointRoutes: EndpointRoutes | undefined
    try {
      const packageJson = require(
        path.join(plugin.packageLocation, plugin.packageName, 'package.json')
      )
      const wasmPath = path.join(
        plugin.packageLocation,
        plugin.packageName,
        packageJson.wasmManifest
      )
      const storagePaths = getPluginStoragePaths(
        configPath,
        plugin.id,
        plugin.packageName
      )
      // A plugin disabled at boot never got its VFS directories
      initializePluginVfs(storagePaths)

      instance = await getWasmRuntime().loadPlugin(
        plugin.packageName,
        wasmPath,
        storagePaths.vfsRoot,
        plugin.metadata.capabilities,
        app
      )
      pluginName = instance.exports.name()
      const schemaJson = instance.exports.schema()
      schema = schemaJson ? JSON.parse(schemaJson) : {}
      endpointRoutes = buildEndpointRoutes(plugin, instance)
    } catch (error) {
      // loadPlugin already pointed the live providers at the
      // replacement, so hand them back to the instance still in use
      if (instance && plugin.instance) {
        updateResourceProviderInstance(plugin.packageName, plugin.instance)
        updateWeatherProviderInstance(plugin.packageName, plugin.instance)
        updateRadarProviderInstance(plugin.packageName, plugin.instance)
      }
      reportLoadFailure(app, plugin, error)
      throw error
    }

    // Providers register in start(), so the old binary's go before the
    // new one decides which it registers. Only once the new binary has
    // loaded and described itself, so a failure leaves the old
    // registrations alone.
    if (plugin.instance) {
      cleanupResourceProviders(plugin.packageName, app)
      cleanupWeatherProviders(plugin.packageName, app)
      cleanupRadarProviders(plugin.packageName, app)
    }
    plugin.instance = instance
    plugin.loadError = undefined
    plugin.errorMessage = undefined
    plugin.status = 'stopped'
    plugin.state = 'stopped'
    if (plugin.serverError) {
      plugin.serverError = false
      app.setPluginStatus?.(plugin.id, 'Loaded')
    }

    plugin.name = pluginName
    plugin.schema = schema
    installEndpointRoutes(app, plugin, endpointRoutes)

    debug(`Successfully loaded WASM binary for ${plugin.id}`)

    // Disabled while the binary was loading
    if (!plugin.enabled) {
      return
    }
    debug(`Plugin enabled, starting...`)
    try {
      await startWasmPlugin(app, plugin.id)
    } catch (error) {
      plugin.serverError = true
      app.setPluginError?.(
        plugin.id,
        `Failed to start: ${error instanceof Error ? error.message : String(error)}`
      )
      throw error
    }
  }

  // POST /plugins/:id/config - Save plugin configuration
  router.post('/config', async (req: Request, res: Response) => {
    try {
      debug(`POST /config received for WASM plugin: ${plugin.id}`)
      debug.enabled && debug(`Request body: ${JSON.stringify(req.body)}`)

      const newConfig = req.body

      debug.enabled &&
        debug(
          `Current plugin state - enabled: ${plugin.enabled}, enableDebug: ${plugin.enableDebug}, configuration: ${JSON.stringify(plugin.configuration)}`
        )

      const { enabled: wasEnabled, enableDebug: hadDebug } = plugin
      if (typeof newConfig.enableDebug === 'boolean') {
        plugin.enableDebug = newConfig.enableDebug
      }

      const enabledChanged =
        typeof newConfig.enabled === 'boolean' &&
        newConfig.enabled !== plugin.enabled
      if (enabledChanged) {
        debug(`Updating enabled from ${plugin.enabled} to ${newConfig.enabled}`)
        plugin.enabled = newConfig.enabled
      }
      // Saving an enabled plugin whose binary did not load tries it again
      const load = plugin.enabled && (enabledChanged || !!plugin.loadError)

      // Saved before any load, start or restart, so a disable reaches the
      // disk at once, even while an earlier save is still starting the plugin
      try {
        await updateWasmPluginConfig(
          app,
          plugin.id,
          newConfig.configuration,
          configPath,
          { restart: false }
        )
      } catch (saveError) {
        // Not stored, so not applied either
        plugin.enabled = wasEnabled
        plugin.enableDebug = hadDebug
        throw saveError
      }

      if (plugin.enabled) {
        await queueLoad(plugin.id, async () => {
          if (!plugin.enabled) {
            return
          }
          if (load) {
            // An enable reads the binary from disk even if an earlier save
            // has meanwhile started the plugin from an older one
            if (plugin.status === 'running') {
              await stopWasmPlugin(plugin.id)
            }
            await loadAndStart()
          } else if (plugin.status === 'running') {
            // Restarted here rather than on saving, so a save that arrives
            // while an earlier one is starting the plugin is still applied
            await stopWasmPlugin(plugin.id)
            await startWasmPlugin(app, plugin.id)
            plugin.statusMessage = 'Configuration updated'
          }
          // Disabled while it was loading or starting
          if (!plugin.enabled && plugin.status === 'running') {
            await stopWasmPlugin(plugin.id)
          }
        })
      } else if (plugin.status === 'running') {
        debug(`Plugin disabled, stopping...`)
        await stopWasmPlugin(plugin.id)
      }

      debug(
        `Final plugin state - enabled: ${plugin.enabled}, status: ${plugin.status}`
      )

      res.json(`Saved configuration for plugin ${plugin.id}`)
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error)
      const stack = error instanceof Error ? error.stack : ''
      debug(`ERROR saving WASM plugin config: ${errorMsg}`)
      debug(`Stack trace: ${stack}`)
      console.error(`Error saving WASM plugin config:`, error)
      res.status(500).json({ error: errorMsg })
    }
  })

  // GET /plugins/:id/config - Get plugin configuration
  router.get('/config', (req: Request, res: Response) => {
    const storagePaths = getPluginStoragePaths(
      configPath,
      plugin.id,
      plugin.packageName
    )
    const config = readPluginConfig(storagePaths.configFile)

    res.json({
      enabled: plugin.enabled,
      enableDebug: plugin.enableDebug,
      configuration: plugin.configuration,
      ...config
    })
  })

  // Register the router for this plugin
  app.use(backwardsCompat(`/plugins/${plugin.id}`), router)

  // Store router in plugin object for later removal
  plugin.router = router

  // Delegate per request, so endpoints follow the currently loaded binary.
  // A disabled plugin, or one whose start() failed, keeps its instance but
  // must not answer requests
  router.use((req, res, next) =>
    plugin.enabled && plugin.status === 'running' && plugin.endpointRouter
      ? plugin.endpointRouter(req, res, next)
      : next()
  )
  setupPluginSpecificRoutes(app, plugin)

  debug(`Set up REST API routes for WASM plugin: ${plugin.id}`)
}
