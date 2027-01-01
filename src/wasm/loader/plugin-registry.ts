/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * WASM Plugin Registration and Management
 *
 * Manages the global plugin registry and handles plugin registration.
 * Maintains the plugin map and provides lookup functions.
 */

import * as path from 'path'
import * as fs from 'fs'
import Debug from 'debug'
import { serveStaticFiles } from '../../staticfiles'
import { WasmPlugin } from './types'
import { getWasmRuntime, WasmCapabilities } from '../wasm-runtime'
import {
  getPluginStoragePaths,
  initializePluginVfs,
  readPluginConfig,
  writePluginConfig
} from '../wasm-storage'
import { reportLoadFailure, setupWasmPluginRoutes } from './plugin-routes'
import { updateResourceProviderInstance } from '../bindings/resource-provider'
import { updateWeatherProviderInstance } from '../bindings/weather-provider'
import { updateRadarProviderInstance } from '../bindings/radar-provider'
import { derivePluginId } from '../../pluginid'

const debug = Debug('signalk:wasm:loader')

// Global plugin registry
export const wasmPlugins: Map<string, WasmPlugin> = new Map()

// Crash recovery timers
export const restartTimers: Map<string, NodeJS.Timeout> = new Map()

// Forward declarations for circular dependency resolution
let _startWasmPlugin: (app: any, pluginId: string) => Promise<void>
let _updateWasmPluginConfig: (
  app: any,
  pluginId: string,
  configuration: any,
  configPath: string,
  options?: { restart?: boolean }
) => Promise<void>
let _unloadWasmPlugin: (app: any, pluginId: string) => Promise<void>
let _stopWasmPlugin: (pluginId: string) => Promise<void>

/**
 * Initialize lifecycle function references (called from index.ts to resolve circular dependencies)
 */
export function initializeLifecycleFunctions(
  startWasmPlugin: (app: any, pluginId: string) => Promise<void>,
  updateWasmPluginConfig: (
    app: any,
    pluginId: string,
    configuration: any,
    configPath: string,
    options?: { restart?: boolean }
  ) => Promise<void>,
  unloadWasmPlugin: (app: any, pluginId: string) => Promise<void>,
  stopWasmPlugin: (pluginId: string) => Promise<void>
) {
  _startWasmPlugin = startWasmPlugin
  _updateWasmPluginConfig = updateWasmPluginConfig
  _unloadWasmPlugin = unloadWasmPlugin
  _stopWasmPlugin = stopWasmPlugin
}

/**
 * Helper to update plugin status and sync state property
 */
export function setPluginStatus(
  plugin: WasmPlugin,
  status: WasmPlugin['status']
) {
  plugin.status = status
  plugin.state = status
}

/**
 * Add Node.js plugin compatibility properties to WASM plugin
 * This allows WASM plugins to be used interchangeably with Node.js plugins
 */
function addNodejsPluginCompat(plugin: WasmPlugin, pluginId: string): void {
  // Add 'started' getter for Node.js plugin compatibility
  Object.defineProperty(plugin, 'started', {
    get() {
      return this.status === 'running'
    },
    enumerable: true,
    configurable: true
  })

  // Add 'stop' method for Node.js plugin compatibility
  ;(plugin as any).stop = async function () {
    if (_stopWasmPlugin) {
      await _stopWasmPlugin(pluginId)
    }
  }
}

/**
 * Serve a WASM plugin's `public/` directory under its package name, so a
 * plugin can ship icons, images and pages without returning them from its
 * HTTP handlers. Only a plugin with the signalk-webapp keyword is also
 * listed as a webapp; it is served from the package root when it has no
 * `public/` directory.
 */
function mountWasmStaticFiles(
  app: any,
  packageName: string,
  packageJson: any,
  location: string
): void {
  const keywords = packageJson.keywords || []
  const isWebapp = keywords.includes('signalk-webapp')

  const packagePath = path.join(location, packageName)
  const publicPath = path.join(packagePath, 'public')
  const staticPath = fs.existsSync(publicPath)
    ? publicPath
    : isWebapp
      ? packagePath
      : undefined
  if (staticPath) {
    debug(`Serving WASM plugin files /${packageName}: ${staticPath}`)
    app.use('/' + packageName, serveStaticFiles(staticPath))
  }

  if (!isWebapp) {
    return
  }

  // Create webapp metadata for admin UI
  const webappMetadata = {
    name: packageName,
    version: packageJson.version,
    description: packageJson.description || '',
    keywords: keywords,
    signalk: packageJson.signalk || {}
  }

  // Register with app.webapps
  if (!app.webapps) {
    app.webapps = []
  }
  // Avoid duplicates
  if (!app.webapps.find((w: any) => w.name === packageName)) {
    app.webapps.push(webappMetadata)
    debug(`Registered WASM webapp: ${packageName}`)
  }

  // Also register as embeddable webapp if it has that keyword
  if (keywords.includes('signalk-embeddable-webapp')) {
    if (!app.embeddablewebapps) {
      app.embeddablewebapps = []
    }
    if (!app.embeddablewebapps.find((w: any) => w.name === packageName)) {
      app.embeddablewebapps.push(webappMetadata)
      debug(`Registered WASM embeddable webapp: ${packageName}`)
    }
  }
}

/**
 * Register a WASM plugin from package metadata
 */
export async function registerWasmPlugin(
  app: any,
  packageName: string,
  metadata: any,
  location: string,
  configPath: string
): Promise<WasmPlugin> {
  debug(`Registering WASM plugin: ${packageName} from ${location}`)

  // Derive plugin ID from npm package name (not from WASM exports)
  // This ensures uniqueness via npm registry and prevents ID conflicts
  const pluginId = derivePluginId(packageName)

  try {
    // Read package.json to get WASM metadata
    const packageJson = require(
      path.join(location, packageName, 'package.json')
    )

    if (!packageJson.wasmManifest) {
      throw new Error('Missing wasmManifest in package.json')
    }

    const wasmPath = path.join(location, packageName, packageJson.wasmManifest)

    mountWasmStaticFiles(app, packageName, packageJson, location)

    const capabilities = readCapabilities(packageJson)
    const storagePaths = getPluginStoragePaths(
      configPath,
      pluginId,
      packageName
    )
    const savedConfig = readPluginConfig(storagePaths.configFile)
    const isDisabled = savedConfig.enabled === false

    // A disabled plugin is loaded only to read its name and schema, so it
    // gets a throwaway preopen. Any other plugin keeps this instance, and
    // node:wasi binds the preopen at load time, so it must be the real VFS.
    const tempVfsRoot = path.join(
      configPath,
      'plugin-config-data',
      '.temp-' + pluginId
    )
    if (!isDisabled) {
      initializePluginVfs(storagePaths)
    }

    const runtime = getWasmRuntime()
    const tempInstance = await runtime.loadPlugin(
      packageName,
      wasmPath,
      isDisabled ? tempVfsRoot : storagePaths.vfsRoot,
      capabilities,
      app
    )

    // Plugin display name from WASM exports, fallback to package name
    const pluginName = tempInstance.exports.name?.() || packageName
    const schemaJson = tempInstance.exports.schema()
    const schema = schemaJson ? JSON.parse(schemaJson) : {}

    // Update the plugin instance reference for providers
    updateResourceProviderInstance(pluginId, tempInstance)
    updateWeatherProviderInstance(pluginId, tempInstance)
    updateRadarProviderInstance(pluginId, tempInstance)

    // If plugin is disabled, create minimal plugin object and return early
    if (isDisabled) {
      debug(
        `Plugin ${packageName} is disabled, schema already extracted from WASM`
      )

      // Do NOT write config file here - UI shows "Configure" button when no config file exists
      // Config file will be created when user actually configures the plugin

      // Create a minimal plugin object without keeping WASM loaded
      const plugin: WasmPlugin = {
        id: pluginId,
        name: pluginName,
        type: 'wasm',
        packageName,
        version: metadata.version || packageJson.version,
        enabled: false,
        enableDebug: savedConfig.enableDebug || false,
        keywords: packageJson.keywords || [],
        packageLocation: location,
        configPath,
        metadata: {
          id: pluginId,
          name: pluginName,
          packageName,
          version: metadata.version || packageJson.version,
          wasmManifest: packageJson.wasmManifest,
          capabilities,
          packageLocation: location
        },
        instance: null as any, // Instance was destroyed
        status: 'stopped',
        schema, // Schema extracted from temp load
        configuration: savedConfig.configuration, // Keep undefined/null for UI "Configure" button logic
        crashCount: 0,
        restartBackoff: 1000,
        description: packageJson.description || '',
        state: 'stopped',
        format: tempInstance.format // Preserve format from temp instance
      }

      // Add Node.js plugin compatibility properties
      addNodejsPluginCompat(plugin, pluginId)

      // Register minimal plugin in global map
      wasmPlugins.set(pluginId, plugin)

      // Add to app.plugins array
      if (app.plugins) {
        app.plugins.push(plugin)
      }

      // Add to app.pluginsMap
      if (app.pluginsMap) {
        app.pluginsMap[pluginId] = plugin
      }

      // Set up basic REST API routes even though plugin is disabled
      // This allows Plugin Config UI to read/write config and enable the plugin
      setupWasmPluginRoutes(
        app,
        plugin,
        configPath,
        _updateWasmPluginConfig,
        _startWasmPlugin,
        _unloadWasmPlugin,
        _stopWasmPlugin
      )

      debug(
        `Registered disabled WASM plugin: ${pluginId} (${pluginName}) - schema available, instance not loaded`
      )
      return plugin
    }

    // Plugin is enabled - proceed with full load
    debug(`Plugin ${packageName} is enabled, preparing for startup`)

    // Remove a temp VFS left over from a boot while the plugin was disabled
    if (fs.existsSync(tempVfsRoot)) {
      fs.rmSync(tempVfsRoot, { recursive: true, force: true })
    }

    // Write initial config file if it doesn't exist
    if (!fs.existsSync(storagePaths.configFile)) {
      debug(`Creating initial config file for ${packageName}`)
      writePluginConfig(storagePaths.configFile, savedConfig)
    }

    // Use the instance we already loaded
    const instance = tempInstance

    // Create plugin object
    const plugin: WasmPlugin = {
      id: pluginId,
      name: pluginName,
      type: 'wasm',
      packageName,
      version: metadata.version || packageJson.version,
      enabled: savedConfig.enabled || false,
      enableDebug: savedConfig.enableDebug || false,
      keywords: packageJson.keywords || [],
      packageLocation: location,
      configPath,
      metadata: {
        id: pluginId,
        name: pluginName,
        packageName,
        version: metadata.version || packageJson.version,
        wasmManifest: packageJson.wasmManifest,
        capabilities,
        packageLocation: location
      },
      instance,
      status: 'stopped',
      schema,
      configuration: savedConfig.configuration, // Keep undefined/null for UI "Configure" button logic
      crashCount: 0,
      restartBackoff: 1000, // Start with 1 second
      description: packageJson.description || '',
      state: 'stopped',
      format: instance.format // WASM binary format (wasi-p1 or component-model)
    }

    // Add Node.js plugin compatibility properties
    addNodejsPluginCompat(plugin, pluginId)

    // Register in global map
    wasmPlugins.set(pluginId, plugin)

    // Add to app.plugins array for unified plugin management
    if (app.plugins) {
      app.plugins.push(plugin)
    }

    // Add to app.pluginsMap for plugin API compatibility
    if (app.pluginsMap) {
      app.pluginsMap[pluginId] = plugin
    }

    // Set up REST API routes for this plugin
    setupWasmPluginRoutes(
      app,
      plugin,
      configPath,
      _updateWasmPluginConfig,
      _startWasmPlugin,
      _unloadWasmPlugin,
      _stopWasmPlugin
    )

    debug(`Registered WASM plugin: ${pluginId} (${pluginName})`)

    // Auto-start if enabled
    if (plugin.enabled) {
      await _startWasmPlugin(app, pluginId)
    }

    return plugin
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    debug(`Failed to register WASM plugin ${packageName}: ${errorMsg}`)
    if (wasmPlugins.has(pluginId)) {
      throw new Error(`Failed to register WASM plugin: ${errorMsg}`)
    }
    return registerUnloadablePlugin(
      app,
      pluginId,
      packageName,
      metadata,
      location,
      configPath,
      error
    )
  }
}

function readCapabilities(packageJson: any): WasmCapabilities {
  return {
    network: packageJson.wasmCapabilities?.network || false,
    storage: packageJson.wasmCapabilities?.storage || 'vfs-only',
    dataRead: packageJson.wasmCapabilities?.dataRead !== false, // default true
    dataWrite: packageJson.wasmCapabilities?.dataWrite !== false, // default true
    serialPorts: packageJson.wasmCapabilities?.serialPorts || false,
    putHandlers: packageJson.wasmCapabilities?.putHandlers || false,
    httpEndpoints: packageJson.wasmCapabilities?.httpEndpoints || false,
    resourceProvider: packageJson.wasmCapabilities?.resourceProvider || false,
    weatherProvider: packageJson.wasmCapabilities?.weatherProvider || false,
    radarProvider: packageJson.wasmCapabilities?.radarProvider || false,
    rawSockets: packageJson.wasmCapabilities?.rawSockets || false,
    bluetooth: packageJson.wasmCapabilities?.bluetooth || false
  }
}

/**
 * List a plugin whose binary could not be loaded, with the reason as its
 * error, so it does not vanish from Plugin Config. Enabling it loads the
 * binary from disk again, so a fixed plugin.wasm needs no server restart.
 */
function registerUnloadablePlugin(
  app: any,
  pluginId: string,
  packageName: string,
  metadata: any,
  location: string,
  configPath: string,
  error: unknown
): WasmPlugin {
  const storagePaths = getPluginStoragePaths(configPath, pluginId, packageName)
  const savedConfig = readPluginConfig(storagePaths.configFile)
  const name = metadata.signalk?.displayName || packageName
  const plugin: WasmPlugin = {
    id: pluginId,
    name,
    type: 'wasm',
    packageName,
    version: metadata.version,
    enabled: savedConfig.enabled || false,
    enableDebug: savedConfig.enableDebug || false,
    keywords: metadata.keywords || [],
    packageLocation: location,
    configPath,
    metadata: {
      id: pluginId,
      name,
      packageName,
      version: metadata.version,
      wasmManifest: metadata.wasmManifest,
      capabilities: readCapabilities(metadata),
      packageLocation: location
    },
    status: 'stopped',
    schema: {},
    configuration: savedConfig.configuration,
    crashCount: 0,
    restartBackoff: 1000,
    description: metadata.description || '',
    state: 'stopped'
  }

  addNodejsPluginCompat(plugin, pluginId)
  wasmPlugins.set(pluginId, plugin)
  if (app.plugins) {
    app.plugins.push(plugin)
  }
  if (app.pluginsMap) {
    app.pluginsMap[pluginId] = plugin
  }
  setupWasmPluginRoutes(
    app,
    plugin,
    configPath,
    _updateWasmPluginConfig,
    _startWasmPlugin,
    _unloadWasmPlugin,
    _stopWasmPlugin
  )
  reportLoadFailure(app, plugin, error)
  console.error(`WASM plugin ${packageName}: ${plugin.errorMessage}`)
  return plugin
}

/**
 * Get all WASM plugins
 */
export function getAllWasmPlugins(): WasmPlugin[] {
  return Array.from(wasmPlugins.values())
}

/**
 * Get a WASM plugin by ID
 */
export function getWasmPlugin(pluginId: string): WasmPlugin | undefined {
  return wasmPlugins.get(pluginId)
}
