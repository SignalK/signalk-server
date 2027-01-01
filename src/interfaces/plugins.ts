/* eslint-disable @typescript-eslint/no-require-imports */
/* eslint-disable @typescript-eslint/no-explicit-any */
/*
 * Copyright 2016 Teppo Kurki <teppo.kurki@iki.fi>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
*/
import {
  Brand,
  Context,
  PointDestination,
  PropertyValues,
  PropertyValuesCallback,
  ResourceProvider,
  AutopilotProvider,
  ServerAPI,
  RouteDestination,
  WeatherProvider,
  WeatherApi,
  BLEProvider,
  Value,
  MetaValue,
  SignalKApiId,
  SourceRef,
  PluginConstructor,
  Plugin,
  PluginStopReason,
  Path,
  Delta,
  SubscribeCallback,
  SubscribeMessage,
  Unsubscribes,
  UnsubscribeMessage,
  NotificationId,
  AlarmRaiseOptions,
  AlarmUpdateOptions,
  AccessScopedRouter,
  PluginRouter,
  RouteAccessLevel,
  RoutePermission,
  PluginWebSocketServer,
  EnhancedDisplayUnits,
  SKVersion
} from '@signalk/server-api'
import { getLogger } from '@signalk/streams/logging'
import { PluginRoutePermission } from '../security'
import express, { IRouter, Request, RequestHandler, Response } from 'express'
import { serveStaticFiles } from '../staticfiles'
import fs from 'fs'
import { IncomingMessage } from 'http'
import { Duplex } from 'stream'
import { WebSocketServer } from 'ws'
import { deprecate } from 'util'
import _ from 'lodash'
import path from 'path'
import { AutopilotApi } from '../api/autopilot'
import { BLEApi } from '../api/ble'
import { CourseApi } from '../api/course'
import { ResourcesApi } from '../api/resources'
import { SERVERROUTESPREFIX } from '../constants'
import { createDebug } from '../debug'
import {
  PLUGIN_CONFIG_DATA_DIR,
  pluginConfigPath,
  pluginDataDir
} from '../plugin-paths'
import { listAllSerialPorts } from '../serialports'
const debug = createDebug('signalk-server:interfaces:plugins')

import { OpenApiDescription, OpenApiRecord } from '../api/swagger'
import {
  CONNECTION_WRITE_EVENT_NAME,
  ConnectionWriteEvent
} from '../deltastats'
import { EventsActorId } from '../events'
import {
  getNodeModulesNextToApp,
  importOrRequire,
  modulesWithKeyword,
  NpmPackageData
} from '../modules'

const put = require('../put')
const _putPath = put.putPath
const getModulePublic = require('../config/get').getModulePublic
import { queryRequest } from '../requestResponse'
import { getMetadata } from '@signalk/path-metadata'
import { HistoryProvider } from '@signalk/server-api/history'
import { HistoryApiHttpRegistry } from '../api/history'
import { TrackProvider } from '@signalk/server-api/tracks'
import { TrackApiHttpRegistry } from '../api/tracks'
import { derivePluginId } from '../pluginid'
import { atomicWriteOwnerOnlyFileSync } from '../atomicWrite'
import { writeBaseDeltasFile, ConfigApp } from '../config/config'
import DeltaEditor from '../deltaeditor'
import {
  convertWithDisplayUnits,
  PathUnitsMetadata,
  resolvePathDisplayUnits,
  validateCategoryAssignment
} from '../unitpreferences'

// #521 Returns path to load plugin-config assets.
const getPluginConfigPublic = getModulePublic('@signalk/plugin-config')

const DEFAULT_ENABLED_PLUGINS = process.env.DEFAULTENABLEDPLUGINS
  ? process.env.DEFAULTENABLEDPLUGINS.split(',')
  : []

export type PluginId = Brand<string, 'PluginId'>
export interface PluginManager {
  getPluginOpenApiRecords: () => OpenApiRecord[]
  setPluginOpenApi: (pluginId: PluginId, openApi: OpenApiDescription) => void
  getPluginOpenApi: (pluginId: PluginId) => OpenApiRecord | undefined
}

interface PluginInfo extends Plugin {
  enableLogging: any
  enableDebug: any
  packageName: any
  keywords: string[]
  packageLocation: string
  version: string
  state: string
  type?: string // 'wasm' for WASM plugins, undefined for Node.js plugins
  isWebapp?: boolean
  isEmbeddableWebapp?: boolean
  webappMounted?: boolean
}

function backwardsCompat(url: string) {
  return [`${SERVERROUTESPREFIX}${url}`, url]
}

// Resolve excludeSelf:true to the plugin's id and union it with any
// explicit excludeSources. Returns undefined when neither field is
// set so the existing "no excludes" fast path in subscriptionmanager
// is preserved.
function mergeExcludeSelf(
  excludeSources: SourceRef[] | undefined,
  excludeSelf: boolean | undefined,
  pluginId: string
): SourceRef[] | undefined {
  const hasList = Array.isArray(excludeSources) && excludeSources.length > 0
  if (!hasList && !excludeSelf) return undefined
  const merged = new Set<string>()
  if (hasList) {
    for (const ref of excludeSources!) {
      if (typeof ref === 'string' && ref.length > 0) merged.add(ref)
    }
  }
  if (excludeSelf) merged.add(pluginId)
  return merged.size > 0 ? (Array.from(merged) as SourceRef[]) : undefined
}

function selfDisplayUnits(
  skPath: string,
  username?: string
): EnhancedDisplayUnits | undefined {
  const metadata = getMetadata('vessels.self.' + skPath) as
    PathUnitsMetadata | undefined
  const resolved = resolvePathDisplayUnits(skPath, metadata ?? {}, username)
  if (!resolved) {
    return undefined
  }
  // Only an editor asks for the override, so plugins get the public shape.
  const { override: _override, ...displayUnits } = resolved
  return displayUnits
}

module.exports = (theApp: any) => {
  const onStopHandlers: any = {}
  // onStopHandlers gets an entry at registration, before the enabled check,
  // so it cannot distinguish a plugin that started from one that only
  // registered. stop() needs that distinction.
  const startedPlugins = new Set<string>()
  // A removal or a server stop must wait for a stop a configuration save has
  // started: until it settles the plugin is out of startedPlugins but still
  // shutting down.
  const stoppingPlugins = new Map<string, Promise<unknown>>()

  // A configuration save that stopped a plugin starts it again once that stop
  // settles, and another save may begin a new stop meanwhile. Resolves when no
  // stop of the plugin, or of any plugin without an id, is under way, so the
  // caller then sees in startedPlugins what the saves started. A failed stop
  // is the save's to report.
  async function pendingStopsSettled(id?: string) {
    const pending = () => {
      if (id === undefined) {
        return Array.from(stoppingPlugins.values())
      }
      const inFlight = stoppingPlugins.get(id)
      return inFlight ? [inFlight] : []
    }
    for (let inFlight = pending(); inFlight.length > 0; inFlight = pending()) {
      await Promise.all(inFlight.map((p) => p.catch(() => undefined)))
    }
  }
  const appNodeModules = path.join(theApp.config.appPath, 'node_modules/')
  const nodeModulesNextToApp = getNodeModulesNextToApp(theApp.config.appPath)
  const { dependencies = {}, optionalDependencies = {} } = require(
    path.resolve(theApp.config.appPath, 'package.json')
  )
  const declaredDependencies = new Set([
    ...Object.keys(dependencies),
    ...Object.keys(optionalDependencies)
  ])

  // Partitioned by plugin id so the dispatcher can tell a plugin that does
  // not use registerWebSocket at all (leave the upgrade event to other
  // listeners) apart from a registered plugin with an unknown path (404).
  const pluginWebSocketServers: Map<
    string,
    Map<string, WebSocketServer>
  > = new Map()
  let upgradeListenerInstalled = false

  function normalizeWebSocketPath(wsPath: string): string {
    const withLeadingSlash = wsPath.startsWith('/') ? wsPath : '/' + wsPath
    return withLeadingSlash.length > 1 && withLeadingSlash.endsWith('/')
      ? withLeadingSlash.slice(0, -1)
      : withLeadingSlash
  }

  function installUpgradeListenerOnce() {
    if (upgradeListenerInstalled || !theApp.server) {
      return
    }
    upgradeListenerInstalled = true
    debug('plugin WebSocket upgrade dispatcher installed on app.server')
    theApp.server.on(
      'upgrade',
      (request: IncomingMessage, socket: Duplex, head: Buffer) => {
        const match = (request.url ?? '').match(/^\/plugins\/([^/?#]+)([^?#]*)/)
        if (!match) {
          return
        }
        const [, pluginId, rest] = match
        const forPlugin = pluginWebSocketServers.get(pluginId)
        if (!forPlugin) {
          // The plugin does not use registerWebSocket — leave the event
          // for other upgrade listeners.
          return
        }
        // Log the plugin id + normalized path, not request.url — the query
        // string may carry credentials (?token=...).
        const wssPath = normalizeWebSocketPath(rest || '/')
        const wss = forPlugin.get(wssPath)
        if (!wss) {
          debug(
            'no WebSocket endpoint matches /plugins/%s%s',
            pluginId,
            wssPath
          )
          try {
            // end() flushes the 404 before closing; destroy() could drop it.
            socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
          } catch {
            // socket already gone
          }
          return
        }
        try {
          if (wss.listenerCount('upgrade') > 0) {
            // The plugin handles the upgrade entirely itself.
            wss.emit('upgrade', request, socket, head)
          } else {
            wss.handleUpgrade(request, socket, head, (ws) =>
              wss.emit('connection', ws, request)
            )
          }
        } catch (err) {
          console.error(
            `Error handling WebSocket upgrade for /plugins/${pluginId}${wssPath}: ${err}`
          )
          try {
            socket.destroy()
          } catch {
            // socket already gone
          }
        }
      }
    )
  }

  // Install the plugin upgrade dispatcher here, in the interface factory,
  // rather than in start(). Factories run synchronously as the interface
  // list is built, before any interface's start() is awaited — so the
  // dispatcher is attached before the ws interface's start() creates Primus,
  // which snapshots the server's existing 'upgrade' listeners. Doing this in
  // start() would make correctness depend on start() completion order, which
  // Promise.all does not guarantee.
  installUpgradeListenerOnce()

  return {
    async start() {
      ensureExists(path.join(theApp.config.configPath, PLUGIN_CONFIG_DATA_DIR))

      theApp.getPluginsList = async (enabled?: boolean) => {
        return await getPluginsList(enabled)
      }

      theApp.stopPlugin = async (id: string) => {
        await pendingStopsSettled(id)
        const plugin = theApp.plugins.find((p: PluginInfo) => p.id === id)
        if (!plugin) {
          return
        }
        if (plugin.type === 'wasm') {
          const { getWasmPlugin, stopWasmPlugin } = require('../wasm')
          if (getWasmPlugin(id)?.status === 'running') {
            await stopWasmPlugin(id)
          }
          return
        }
        if (startedPlugins.has(id)) {
          await stopPlugin(plugin)
        }
      }

      theApp.use(
        backwardsCompat('/plugins/configure'),
        serveStaticFiles(getPluginConfigPublic(theApp))
      )

      theApp.get(backwardsCompat('/plugins'), (req: Request, res: Response) => {
        getPluginResponseInfos()
          .then((json) => res.json(json))
          .catch((err) => {
            console.error(err)
            res.status(500)
            res.json(err)
          })
      })

      await startPlugins(theApp)
    },

    // Server.stop() calls stop() on each interface, so this is where a
    // server-wide stop reaches the plugins and lets them release the
    // subscriptions, timers and connections they opened in start().
    //
    // Errors are contained per plugin: a stop() that throws must not prevent
    // the remaining plugins from stopping.
    async stop() {
      if (!theApp.plugins) {
        return
      }
      await pendingStopsSettled()
      await Promise.all(
        theApp.plugins
          .filter((plugin: PluginInfo) => startedPlugins.has(plugin.id))
          .map((plugin: PluginInfo) =>
            Promise.resolve()
              .then(() => stopPlugin(plugin, 'shutdown'))
              .catch((err) => {
                console.error(`Error stopping plugin ${plugin.id}:`, err)
              })
          )
      )
    }
  }

  function getPluginResponseInfos() {
    const providerStatus = theApp.getProviderStatus()
    return Promise.all(
      _.sortBy(theApp.plugins, [
        (plugin: PluginInfo) => {
          return plugin.name
        }
      ]).map((plugin: PluginInfo) =>
        getPluginResponseInfo(plugin, providerStatus)
      )
    )
  }

  function emitPluginsChanged() {
    getPluginResponseInfos()
      .then((plugins) => {
        theApp.emit('serverevent', {
          type: 'PLUGINS_CHANGED',
          from: 'signalk-server',
          data: plugins
        })
      })
      .catch((err) => {
        console.error('Failed to emit PLUGINS_CHANGED:', err)
      })
  }

  function getPluginsList(enabled?: boolean) {
    return getPluginResponseInfos().then((pa) => {
      const res = pa.map((p: any) => {
        return {
          id: p.id,
          name: p.name,
          version: p.version,
          enabled: p.data.enabled ?? false
        }
      })

      if (typeof enabled === 'undefined') {
        return res
      } else {
        return res.filter((p: any) => {
          return p.enabled === enabled
        })
      }
    })
  }

  function isBundledPlugin(plugin: PluginInfo) {
    return (
      plugin.packageLocation === appNodeModules ||
      (plugin.packageLocation === nodeModulesNextToApp &&
        declaredDependencies.has(plugin.packageName))
    )
  }

  function getPluginResponseInfo(plugin: PluginInfo, providerStatus: any) {
    return new Promise((resolve, reject) => {
      let data: { enabled: boolean } | null = null
      try {
        data = getPluginOptions(plugin.id)
      } catch (e: any) {
        console.error(e.code + ' ' + e.path)
      }

      if (data && _.isUndefined(data.enabled) && plugin.enabledByDefault) {
        data.enabled = true
      }

      Promise.all([
        Promise.resolve(
          typeof plugin.schema === 'function'
            ? (() => {
                try {
                  return plugin.schema()
                } catch (e) {
                  console.error(e)
                  // return a fake schema to inform the user
                  // downside is that saving this may overwrite an existing configuration
                  return {
                    type: 'object',
                    required: ['error'],
                    properties: {
                      error: {
                        title:
                          'Error loading plugin configuration schema, check server log',
                        type: 'string'
                      }
                    }
                  }
                }
              })()
            : plugin.schema
        ),
        Promise.resolve(
          typeof plugin.uiSchema === 'function'
            ? plugin.uiSchema()
            : plugin.uiSchema
        )
      ])
        .then(([schema, uiSchema]) => {
          const status = providerStatus.find((p: any) => p.id === plugin.id)
          const statusMessage = status ? status.message : ''
          if (schema === undefined) {
            console.error(
              `Error: plugin ${plugin.id} is missing configuration schema`
            )
          }
          resolve({
            id: plugin.id,
            name: plugin.name,
            packageName: plugin.packageName,
            keywords: plugin.keywords,
            version: plugin.version,
            description: plugin.description,
            schema: schema || {},
            statusMessage,
            uiSchema,
            state: plugin.state,
            data,
            type: plugin.type, // Include type to identify WASM plugins in Admin UI
            bundled: isBundledPlugin(plugin)
          })
        })
        .catch((err) => {
          reject(err)
        })
    })
  }

  function ensureExists(dir: string) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir)
    }
  }

  function pathForPluginId(id: string) {
    return pluginConfigPath(theApp.config.configPath, id)
  }

  function dirForPluginId(id: string) {
    const dirName = pluginDataDir(theApp.config.configPath, id)
    ensureExists(dirName)
    return dirName
  }

  function savePluginOptions(
    pluginId: string,
    data: object,
    callback: (err: NodeJS.ErrnoException | null) => void
  ) {
    try {
      atomicWriteOwnerOnlyFileSync(
        pathForPluginId(pluginId),
        JSON.stringify(data, null, 2)
      )
      callback(null)
    } catch (err: any) {
      callback(err)
    }
  }

  function getPluginOptions(id: string) {
    let optionsAsString = '{}'
    try {
      optionsAsString = fs.readFileSync(pathForPluginId(id), 'utf8')
    } catch (_e) {
      debug(
        'Could not find options for plugin ' +
          id +
          ', returning empty options: '
      )
    }
    try {
      const options = JSON.parse(optionsAsString)
      if (optionsAsString === '{}' && DEFAULT_ENABLED_PLUGINS.includes(id)) {
        debug('Override enable for plugin ' + id)
        options.enabled = true
      }
      if (process.env.DISABLEPLUGINS) {
        debug('Plugins disabled by configuration')
        options.enabled = false
      }
      debug(optionsAsString)
      return options
    } catch (e: any) {
      console.error(
        'Could not parse JSON options:' + e.message + ' ' + optionsAsString
      )
      return {}
    }
  }

  async function startPlugins(app: any) {
    app.plugins = []
    app.pluginsMap = {}
    // Expose getPluginOptions for use by other modules (e.g., webapps.js)
    app.getPluginOptions = getPluginOptions

    // Discover both Node.js and WASM plugins
    const jsModules = modulesWithKeyword(
      app.config,
      'signalk-node-server-plugin'
    )
    const wasmModules = modulesWithKeyword(app.config, 'signalk-wasm-plugin')

    // Combine and deduplicate by module name (a plugin might have both keywords)
    const seenModules = new Set<string>()
    const modules = [...jsModules, ...wasmModules].filter((moduleData: any) => {
      if (seenModules.has(moduleData.module)) {
        return false
      }
      seenModules.add(moduleData.module)
      return true
    })

    await Promise.all(
      modules.map((moduleData: any) => {
        return registerPlugin(
          app,
          moduleData.module,
          moduleData.metadata,
          moduleData.location
        )
      })
    )
  }

  function handleMessageWrapper(app: any, id: string) {
    const pluginsLoggingEnabled =
      _.isUndefined(app.config.settings.enablePluginLogging) ||
      app.config.settings.enablePluginLogging
    return (providerId: string, data: any, skVersion?: SKVersion) => {
      const plugin = app.pluginsMap[id]
      if (
        !_.isUndefined(plugin) &&
        pluginsLoggingEnabled &&
        plugin.enableLogging
      ) {
        if (!plugin.logger) {
          plugin.logger = getLogger(app, providerId)
        }
        plugin.logger(data)
      }
      app.handleMessage(id, data, skVersion)
    }
  }

  function getSelfPath(aPath: string) {
    return _.get(theApp.signalk.self, aPath)
  }

  function getPath(aPath: string) {
    if (aPath === '/sources') {
      return {
        ...theApp.signalk.retrieve().sources,
        ...theApp.deltaCache.getSources()
      }
    } else {
      return _.get(theApp.signalk.retrieve(), aPath)
    }
  }

  function putSelfPath(
    aPath: string,
    value: any,
    updateCb: () => void,
    source: string
  ) {
    return _putPath(
      theApp,
      'vessels.self',
      aPath,
      { value, source },
      null,
      null,
      updateCb
    )
  }

  function putPath(
    aPath: string,
    value: any,
    updateCb: (err?: Error) => void,
    source: string
  ) {
    const parts = aPath.length > 0 ? aPath.split('.') : []

    if (parts.length <= 2) {
      updateCb(new Error(`Put path begin with a two part context:${aPath}`))
      return
    }

    const context = `${parts[0]}.${parts[1]}`
    const skpath = parts.slice(2).join('.')
    return _putPath(
      theApp,
      context,
      skpath,
      { value, source },
      null,
      null,
      updateCb
    )
  }

  function getSerialPorts() {
    return listAllSerialPorts()
  }

  async function registerPlugin(
    app: any,
    pluginName: string,
    metadata: NpmPackageData,
    location: string
  ) {
    debug('Registering plugin ' + pluginName)
    try {
      // Check if this is a WASM plugin (wasmManifest is now part of NpmPackageData)
      if (metadata.wasmManifest) {
        // This is a WASM plugin - check if WASM interface is enabled
        const wasmEnabled = app.config.settings.interfaces?.wasm !== false
        if (!wasmEnabled) {
          debug(
            `WASM plugin ${pluginName} discovered but WASM interface disabled - registering minimal entry`
          )
          // Create minimal plugin entry so it appears in Plugin Config with "No WASM" badge
          // Derive plugin ID from npm package name (@ → _, / → _)
          const pluginId = derivePluginId(pluginName)
          // Use signalk.displayName (standard SignalK convention) or fall back to package name
          const pluginDisplayName = metadata.signalk?.displayName || pluginName

          const minimalPlugin: any = {
            id: pluginId,
            name: pluginDisplayName,
            type: 'wasm',
            packageName: pluginName,
            version: metadata.version,
            description: metadata.description || '',
            keywords: metadata.keywords || [],
            packageLocation: location,
            enabled: false,
            state: 'disabled',
            statusMessage: () => 'WASM interface disabled',
            schema: () => ({}),
            uiSchema: () => ({}),
            start: () => {},
            stop: () => Promise.resolve(),
            enableLogging: false,
            enableDebug: false
          }

          app.plugins.push(minimalPlugin)
          app.pluginsMap[pluginId] = minimalPlugin
          debug(
            `Registered minimal WASM plugin entry: ${pluginId} (WASM disabled)`
          )
          return
        }
        // Route to WASM loader
        debug(`Detected WASM plugin: ${pluginName}`)
        const { registerWasmPlugin } = require('../wasm')
        await registerWasmPlugin(
          app,
          pluginName,
          metadata,
          location,
          theApp.config.configPath
        )
        return
      }

      // Standard Node.js plugin
      await doRegisterPlugin(app, pluginName, metadata, location)
    } catch (e) {
      console.error(e)
    }
  }

  // A caller that names no reason gets 'disable': the plugin releases what it
  // holds, and only a stop that knows the plugin comes back may say otherwise.
  function stopPlugin(
    plugin: PluginInfo,
    reason: PluginStopReason = 'disable'
  ): Promise<any> {
    debug('Stopping plugin ' + plugin.name)
    onStopHandlers[plugin.id].forEach((f: () => void) => {
      try {
        f()
      } catch (err) {
        console.error(err)
      }
    })
    onStopHandlers[plugin.id] = []
    startedPlugins.delete(plugin.id)
    // Not before stop(), which may still be talking to its devices, and
    // after a failed stop() too, which is the likeliest to leave them open
    const releaseGATTClaims = () =>
      theApp.bleApi.releaseGATTClaimsForPlugin(plugin.id)
    let result: Promise<any>
    try {
      result = Promise.resolve(plugin.stop({ reason }))
    } catch (e) {
      releaseGATTClaims()
      throw e
    }
    stoppingPlugins.set(plugin.id, result)
    const settled = () => {
      if (stoppingPlugins.get(plugin.id) === result) {
        stoppingPlugins.delete(plugin.id)
      }
    }
    result.then(settled, settled)
    result.then(
      () => {
        theApp.setPluginStatus(plugin.id, 'Stopped')
        debug('Stopped plugin ' + plugin.name)
        if (theApp.deltaCache) {
          theApp.deltaCache.removeSource(plugin.id)
        }
      },
      // A failed stop() is reported by the caller awaiting result.
      () => undefined
    )
    result.then(releaseGATTClaims, releaseGATTClaims)
    return result
  }

  function setPluginStartedMessage(plugin: PluginInfo) {
    const statusMessage =
      typeof plugin.statusMessage === 'function'
        ? plugin.statusMessage()
        : undefined
    if (
      _.isUndefined(statusMessage) &&
      _.isUndefined(theApp.providerStatus[plugin.id]) &&
      _.isUndefined(plugin.statusMessage)
    ) {
      theApp.setPluginStatus(plugin.id, 'Started')
    }
  }

  function doPluginStart(
    app: any,
    plugin: PluginInfo,
    location: string,
    configuration: any,
    restart: (newConfiguration: any) => void,
    applyDebugSetting = true
  ) {
    debug('Starting plugin %s from %s', plugin.name, location)
    try {
      app.setPluginStatus(plugin.id, null)

      if (applyDebugSetting) {
        if (plugin.enableDebug) {
          app.logging.addDebug(plugin.packageName)
        } else {
          app.logging.removeDebug(plugin.packageName)
        }
      }

      let safeConfiguration = configuration
      if (!safeConfiguration) {
        console.error(`${plugin.id}:no configuration data`)
        safeConfiguration = {}
      }
      const handlersBeforeStart = onStopHandlers[plugin.id].length
      onStopHandlers[plugin.id].push(() => {
        app.resourcesApi.unRegister(plugin.id)
        app.autopilotApi.unRegister(plugin.id)
        app.weatherApi.unRegister(plugin.id)
        app.bleApi.unRegister(plugin.id)
      })
      try {
        plugin.start(safeConfiguration, restart)
      } catch (e) {
        // Roll back anything the failed start() registered (e.g. a
        // WebSocket endpoint left in the dispatch registry), otherwise a
        // later restart re-registers it and throws on the duplicate.
        const added = onStopHandlers[plugin.id].splice(handlersBeforeStart)
        for (const f of added.reverse()) {
          try {
            f()
          } catch (cleanupErr) {
            console.error(cleanupErr)
          }
        }
        throw e
      }
      debug('Started plugin ' + plugin.name)
      startedPlugins.add(plugin.id)
      setPluginStartedMessage(plugin)
    } catch (e: any) {
      console.error('error starting plugin: ' + e)
      console.error(e.stack)
      app.setProviderError(plugin.id, `Failed to start: ${e.message}`)
    }
  }

  // Adds access() to the plugin's router: routes registered through the
  // returned registrar are recorded with the security strategy so the
  // /plugins gate lets readwrite/readonly users through to them, while
  // routes registered directly on the router keep the admin-only
  // default. With security disabled there is no strategy registry and
  // every route is reachable anyway.
  type PluginRouterRegistrationApp = {
    securityStrategy: {
      // Optional because the dummy strategy (security disabled) does not
      // implement it; the ?. call below is then a no-op, which is correct
      // since every route is reachable when security is off.
      registerPluginRoutePermissions?: (
        pluginId: string,
        permissions: PluginRoutePermission[]
      ) => void
    }
  }
  function asPluginRouter(
    app: PluginRouterRegistrationApp,
    router: IRouter,
    pluginId: string
  ): PluginRouter {
    const pluginRouter = router as PluginRouter
    const methods = ['get', 'post', 'put', 'patch', 'delete'] as const
    // Unwrapped methods, for routes that access() records with their own level.
    const direct = Object.fromEntries(
      methods.map((m) => [m, router[m].bind(router)])
    ) as unknown as Record<(typeof methods)[number], IRouter['get']>

    // Routes registered without access() are admin-only. They are recorded in
    // registration order because the gate uses the first recorded route that
    // matches a request, which is the route Express dispatches to.
    const recordAdminRoutes = (
      verbs: readonly (typeof methods)[number][],
      path: unknown,
      handlers: unknown[]
    ) => {
      if (handlers.flat(Infinity).length === 0) {
        return
      }
      const paths = Array.isArray(path) ? path : [path]
      const adminRoutes = paths
        .filter((p): p is string => typeof p === 'string')
        .flatMap((p) =>
          verbs.map((v) => ({
            method: v.toUpperCase() as RoutePermission['method'],
            path: p,
            permission: 'admin' as const
          }))
        )
      if (adminRoutes.length > 0) {
        app.securityStrategy.registerPluginRoutePermissions?.(
          pluginId,
          adminRoutes
        )
      }
    }

    for (const m of methods) {
      pluginRouter[m] = ((path: unknown, ...handlers: unknown[]) => {
        recordAdminRoutes([m], path, handlers)
        return (direct[m] as (...args: unknown[]) => unknown)(path, ...handlers)
      }) as unknown as PluginRouter['get']
    }

    const directAll = router.all.bind(router) as (...args: unknown[]) => unknown
    pluginRouter.all = ((path: unknown, ...handlers: unknown[]) => {
      recordAdminRoutes(methods, path, handlers)
      return directAll(path, ...handlers)
    }) as unknown as PluginRouter['all']

    const directRoute = router.route.bind(router)
    pluginRouter.route = ((path: string) => {
      const route = directRoute(path)
      for (const m of [...methods, 'all'] as const) {
        const original = route[m].bind(route) as (...args: unknown[]) => unknown
        route[m] = ((...handlers: unknown[]) => {
          recordAdminRoutes(m === 'all' ? methods : [m], path, handlers)
          return original(...handlers)
        }) as unknown as typeof route.get
      }
      return route
    }) as unknown as PluginRouter['route']

    pluginRouter.access = (level: RouteAccessLevel): AccessScopedRouter => {
      const register = (
        method: RoutePermission['method'],
        path: string,
        handlers: RequestHandler[]
      ): AccessScopedRouter => {
        app.securityStrategy.registerPluginRoutePermissions?.(pluginId, [
          { method, path, permission: level }
        ])
        direct[method.toLowerCase() as Lowercase<RoutePermission['method']>](
          path,
          ...handlers
        )
        return registrar
      }
      const registrar: AccessScopedRouter = {
        get: (path, ...handlers) => register('GET', path, handlers),
        post: (path, ...handlers) => register('POST', path, handlers),
        put: (path, ...handlers) => register('PUT', path, handlers),
        patch: (path, ...handlers) => register('PATCH', path, handlers),
        delete: (path, ...handlers) => register('DELETE', path, handlers)
      }
      return registrar
    }
    return pluginRouter
  }

  async function doRegisterPlugin(
    app: any,
    packageName: string,
    metadata: NpmPackageData,
    location: string
  ) {
    let plugin: PluginInfo
    const appCopy: ServerAPI = _.assign({}, app, {
      getSelfPath,
      getPath,
      putSelfPath,
      queryRequest,
      error: (msg: any) => {
        console.error(`${packageName}:${msg}`)
        if (msg instanceof Error) {
          console.error(msg.stack)
        }
      },
      debug: createDebug(packageName),
      registerDeltaInputHandler: (handler: Delta) => {
        onStopHandlers[plugin.id].push(app.registerDeltaInputHandler(handler))
      },
      setProviderStatus: deprecate((msg: string) => {
        app.setPluginStatus(plugin.id, msg)
      }, `[${packageName}] setProviderStatus() is deprecated, use setPluginStatus() instead`),
      setProviderError: deprecate((msg: string) => {
        app.setPluginError(plugin.id, msg)
      }, `[${packageName}] setProviderError() is deprecated, use setPluginError() instead`),
      setPluginStatus: (msg: string) => {
        app.setPluginStatus(plugin.id, msg)
      },
      setPluginError: (msg: string) => {
        app.setPluginError(plugin.id, msg)
      },
      emitPropertyValue(name: string, value: any) {
        const propValues = app.propertyValues as PropertyValues // just for typechecking
        propValues.emitPropertyValue({
          timestamp: Date.now(),
          setter: plugin.id,
          name,
          value
        })
      },
      onPropertyValues(name: string, cb: PropertyValuesCallback) {
        return (app.propertyValues as PropertyValues).onPropertyValues(name, cb)
      },
      getSerialPorts,
      supportsMetaDeltas: true,
      getMetadata,
      setDefaultMetadata: async (
        skPath: string,
        value: MetaValue
      ): Promise<boolean> => {
        const context = 'vessels.self'
        const existingMeta = app.config.baseDeltaEditor.getMeta(
          context,
          skPath
        ) as Record<string, unknown> | undefined

        const { hasNewFields, fieldsToSet, merged } =
          DeltaEditor.computeDefaultFields(
            existingMeta,
            value as unknown as Record<string, unknown>
          )

        if (!hasNewFields) {
          return false
        }

        const displayUnits = fieldsToSet.displayUnits as
          { category?: string } | undefined
        if (displayUnits?.category) {
          const schemaMeta = getMetadata('vessels.self.' + skPath) as Record<
            string,
            unknown
          > | null
          const pathSiUnit =
            (fieldsToSet.units as string | undefined) ??
            (existingMeta?.units as string | undefined) ??
            (schemaMeta?.units as string | undefined)
          const validationError = validateCategoryAssignment(
            pathSiUnit,
            displayUnits.category
          )
          if (validationError) {
            debug(
              `setDefaultMetadata: invalid category for ${skPath}: ${validationError}`
            )
            return false
          }
        }

        app.config.baseDeltaEditor.setMeta(context, skPath, merged)
        await writeBaseDeltasFile(app as unknown as ConfigApp)

        app.handleMessage(plugin.id, {
          context: 'vessels.self' as Context,
          updates: [
            {
              meta: [
                {
                  path: skPath as Path,
                  value: merged
                }
              ]
            }
          ]
        })

        return true
      },
      getDisplayUnits: selfDisplayUnits,
      convertToDisplayUnits: (
        skPath: string,
        value: number,
        username?: string
      ) => {
        const displayUnits = selfDisplayUnits(skPath, username)
        return displayUnits
          ? convertWithDisplayUnits(displayUnits, value)
          : undefined
      },
      reportOutputMessages: (count?: number) => {
        app.emit(CONNECTION_WRITE_EVENT_NAME, {
          providerId: plugin.id,
          count
        } as ConnectionWriteEvent)
      }
    })
    appCopy.putPath = putPath

    appCopy.subscriptionmanager = {
      subscribe: (
        command: SubscribeMessage,
        unsubscribes: Unsubscribes,
        errorCallback: (err: unknown) => void,
        callback: SubscribeCallback,
        user?: string
      ) => {
        const safeCallback: SubscribeCallback = (delta) => {
          try {
            callback(delta)
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err)
            console.error(
              `${packageName} subscription callback error: ${message}`
            )
            if (err instanceof Error && err.stack) {
              console.error(err.stack)
            }
            app.setPluginError(plugin.id, `Runtime error: ${message}`)
          }
        }
        // Honour command.sourcePolicy so a plugin can opt into the
        // unfiltered stream (every source) instead of the priority-resolved
        // preferred-only default. Without this, plugins whose use case is
        // per-source — historians writing all sources, calibrators pinning
        // a specific device — silently never see non-preferred deltas
        // because plugin subscriptions read streambundle.buses (the
        // post-toPreferredDelta bus). Same plumbing the WS interface uses.
        //
        // Resolve excludeSelf: true to [plugin.id] here so the engine
        // downstream only ever sees excludeSources. Plugins emitting
        // multiple labels (e.g. "myplugin.windFromPolars") should set
        // excludeSources explicitly; excludeSelf is the simple case
        // where the plugin's $source is plugin.id verbatim.
        const excludeSources = mergeExcludeSelf(
          command.excludeSources,
          command.excludeSelf,
          plugin.id
        )
        // Plugin subscriptions get live deltas unfiltered and plugins read
        // the whole model through getPath, so the cache bootstrap is
        // filtered only for a subscription made on behalf of a user.
        return app.subscriptionmanager.subscribe(
          command,
          unsubscribes,
          errorCallback,
          safeCallback,
          user,
          command.sourcePolicy,
          excludeSources,
          !user
        )
      },
      unsubscribe: (msg: UnsubscribeMessage, unsubscribes: Unsubscribes) => {
        app.subscriptionmanager.unsubscribe(msg, unsubscribes)
      }
    }

    const weatherApi: WeatherApi = app.weatherApi
    appCopy.registerWeatherProvider = (provider: WeatherProvider) => {
      weatherApi.register(plugin.id, provider)
    }

    const historyApiRegistry: HistoryApiHttpRegistry =
      app.historyApiHttpRegistry
    delete (appCopy as any).historyApiHttpRegistry // expose only the plugin-specific proxy
    appCopy.registerHistoryApiProvider = (provider: HistoryProvider) => {
      historyApiRegistry.registerHistoryApiProvider(plugin.id, provider)
      onStopHandlers[plugin.id].push(() => {
        historyApiRegistry.unregisterHistoryApiProvider(plugin.id)
      })
    }
    // Stopping the plugin already unregisters it, but a plugin that loses its
    // backing store may want to withdraw while staying loaded rather than
    // answer queries it cannot serve. The registry ignores an unknown id, so
    // the stop handler firing afterwards is a no-op.
    appCopy.unregisterHistoryApiProvider = () => {
      historyApiRegistry.unregisterHistoryApiProvider(plugin.id)
    }

    const trackApiRegistry: TrackApiHttpRegistry = app.trackApiHttpRegistry
    delete (appCopy as any).trackApiHttpRegistry // expose only the plugin-specific proxy
    appCopy.registerTrackApiProvider = (provider: TrackProvider) => {
      trackApiRegistry.registerTrackApiProvider(plugin.id, provider)
      onStopHandlers[plugin.id].push(() => {
        trackApiRegistry.unregisterTrackApiProvider(plugin.id)
      })
    }
    appCopy.unregisterTrackApiProvider = () => {
      trackApiRegistry.unregisterTrackApiProvider(plugin.id)
    }

    const resourcesApi: ResourcesApi = app.resourcesApi
    appCopy.registerResourceProvider = (provider: ResourceProvider) => {
      resourcesApi.register(plugin.id, provider)
    }

    const autopilotApi: AutopilotApi = app.autopilotApi
    appCopy.registerAutopilotProvider = (
      provider: AutopilotProvider,
      devices: string[]
    ) => {
      autopilotApi.register(plugin.id, provider, devices)
    }
    appCopy.autopilotUpdate = (
      deviceId: SourceRef,
      apInfo: { [k: string]: Value }
    ) => {
      autopilotApi.apUpdate(plugin.id, deviceId, apInfo)
    }

    const bleApi: BLEApi = app.bleApi
    appCopy.registerBLEProvider = (provider: BLEProvider) => {
      bleApi.register(plugin.id, provider)
    }
    // Expose a scoped view instead of the raw instance: ownership-sensitive
    // calls always act as this plugin, so a plugin cannot unregister or
    // impersonate another plugin's providers and claims
    appCopy.bleApi = {
      get localBluetoothManaged() {
        return bleApi.localBluetoothManaged
      },
      register: (_pluginId: string, provider: BLEProvider) =>
        bleApi.register(plugin.id, provider),
      unRegister: (_pluginId: string) => bleApi.unRegister(plugin.id),
      onAdvertisement: (_pluginId, callback) =>
        bleApi.onAdvertisement(plugin.id, callback),
      getDevices: () => bleApi.getDevices(),
      getDevice: (mac) => bleApi.getDevice(mac),
      subscribeGATT: (descriptor, _pluginId, callback) =>
        bleApi.subscribeGATT(descriptor, plugin.id, callback),
      connectGATT: (mac, _pluginId) => bleApi.connectGATT(mac, plugin.id),
      releaseGATTDevice: (mac, _pluginId) =>
        bleApi.releaseGATTDevice(mac, plugin.id),
      getGATTClaims: () => bleApi.getGATTClaims()
    }

    const courseApi: CourseApi = app.courseApi
    appCopy.getCourse = () => {
      return courseApi.getCourse()
    }
    appCopy.clearDestination = () => {
      return courseApi.clearDestination()
    }
    appCopy.setDestination = (
      dest: (PointDestination & { arrivalCircle?: number }) | null
    ) => {
      return courseApi.destination(dest)
    }
    appCopy.activateRoute = (dest: RouteDestination | null) => {
      return courseApi.activeRoute(dest)
    }
    appCopy.restartCourse = () => {
      return courseApi.restartCourse()
    }

    appCopy.notifications = {
      list: () => app.notificationApi.list(),
      getId: (id: NotificationId) => app.notificationApi.getId(id),
      getPath: (path: Path) => app.notificationApi.getPath(path),
      raise: (options: AlarmRaiseOptions) => app.notificationApi.raise(options),
      mob: (message?: string) => app.notificationApi.mob(message),
      update: (id: NotificationId, options: AlarmUpdateOptions) =>
        app.notificationApi.update(id, options),
      clear: (id: NotificationId) => app.notificationApi.clear(id),
      silence: (id: NotificationId) => app.notificationApi.silence(id),
      silenceAll: () => app.notificationApi.silenceAll(),
      acknowledge: (id: NotificationId) => app.notificationApi.acknowledge(id),
      acknowledgeAll: () => app.notificationApi.acknowledgeAll()
    }
    delete (appCopy as any).notificationApi // expose only the plugin-specific methods

    try {
      const moduleDir = path.join(location, packageName)
      const pluginConstructor: PluginConstructor =
        await importOrRequire(moduleDir)
      plugin = pluginConstructor(appCopy) as PluginInfo
    } catch (e: any) {
      console.error(`${packageName} failed to start: ${e.message}`)
      console.error(e)
      app.setProviderError(packageName, `Failed to start: ${e.message}`)
      return
    }
    onStopHandlers[plugin.id] = []

    if (app.pluginsMap[plugin.id]) {
      console.log(
        `WARNING: found multiple copies of plugin with id ${
          plugin.id
        } at ${location} and ${app.pluginsMap[plugin.id].packageLocation}`
      )
      return
    }

    appCopy.handleMessage = handleMessageWrapper(app, plugin.id)
    const boundEventMethods = (app as any).wrappedEmitter.bindMethodsById(
      `plugin:${plugin.id}` as EventsActorId
    )
    _.assign(appCopy, boundEventMethods)

    appCopy.savePluginOptions = (configuration, cb) => {
      savePluginOptions(
        plugin.id,
        { ...getPluginOptions(plugin.id), configuration },
        cb
      )
    }
    appCopy.readPluginOptions = () => {
      return getPluginOptions(plugin.id)
    }
    appCopy.getDataDirPath = () => dirForPluginId(plugin.id)

    const sendSupportsPut = (aPath: string, supportsPut: boolean) => {
      appCopy.handleMessage(plugin.id, {
        updates: [
          {
            meta: [
              {
                path: aPath as Path,
                value: { supportsPut }
              }
            ]
          }
        ]
      })
    }

    appCopy.registerPutHandler = (context, aPath, callback, source) => {
      sendSupportsPut(aPath, true)

      const deregister = app.registerActionHandler(
        context,
        aPath,
        source || plugin.id,
        callback
      )
      onStopHandlers[plugin.id].push(() => {
        deregister()
        // Clients offer PUT controls from this meta. The server keeps
        // metadata per path for every context, so it stays while any
        // handler still serves the path.
        if (!put.hasActionHandler(aPath)) {
          sendSupportsPut(aPath, false)
        }
      })
    }
    appCopy.registerActionHandler = appCopy.registerPutHandler

    appCopy.registerHistoryProvider = (provider) => {
      app.registerHistoryProvider(provider)
      const apiList = app.apis as SignalKApiId[]
      apiList.push('historyplayback')
      apiList.push('historysnapshot')
      onStopHandlers[plugin.id].push(() => {
        app.unregisterHistoryProvider(provider)
      })
    }

    appCopy.registerWebSocket = (wsPath: string): PluginWebSocketServer => {
      installUpgradeListenerOnce()
      if (typeof wsPath !== 'string') {
        // JavaScript plugins are untyped, so guard this public boundary.
        throw new TypeError(`${plugin.id}: WebSocket path must be a string`)
      }
      if (wsPath.includes('?') || wsPath.includes('#')) {
        // The dispatcher matches on the path only (query/fragment stripped),
        // so a registered path carrying either could never be reached.
        throw new Error(
          `${plugin.id}: WebSocket path ${wsPath} must not contain '?' or '#'`
        )
      }
      const normalized = normalizeWebSocketPath(wsPath)
      let forPlugin = pluginWebSocketServers.get(plugin.id)
      if (!forPlugin) {
        forPlugin = new Map()
        pluginWebSocketServers.set(plugin.id, forPlugin)
      }
      if (forPlugin.has(normalized)) {
        throw new Error(
          `${plugin.id}: WebSocket path ${normalized} is already registered`
        )
      }
      const wss = new WebSocketServer({ noServer: true })
      // Baseline 'error' handler so an error from a plugin that forgot to
      // attach its own listener is logged rather than crashing the process
      // (unhandled 'error' events on an EventEmitter throw).
      wss.on('error', (err) => {
        console.error(
          `${plugin.id}: WebSocket endpoint ${normalized} error: ${err}`
        )
      })
      // Each accepted client socket is its own EventEmitter. A baseline
      // 'error' listener keeps a mid-connection failure (e.g. a client
      // dropping the TCP connection, ECONNRESET) from crashing the process
      // when the plugin has not attached its own handler.
      wss.on('connection', (ws) => {
        ws.on('error', (err) => {
          debug(
            '%s: WebSocket client error on %s: %s',
            plugin.id,
            normalized,
            err
          )
        })
      })
      forPlugin.set(normalized, wss)
      debug('%s: registered WebSocket endpoint %s', plugin.id, normalized)
      const removeEndpoint = () => {
        if (forPlugin.get(normalized) === wss) {
          forPlugin.delete(normalized)
        }
      }
      wss.on('close', removeEndpoint)
      onStopHandlers[plugin.id].push(() => {
        removeEndpoint()
        for (const client of wss.clients) {
          client.terminate()
        }
        try {
          wss.close()
        } catch {
          // already closed by the plugin
        }
      })
      return wss
    }

    const startupOptions = getPluginOptions(plugin.id)
    const restart = (newConfiguration: any) => {
      const pluginOptions = getPluginOptions(plugin.id)
      pluginOptions.configuration = newConfiguration
      savePluginOptions(plugin.id, pluginOptions, (err) => {
        if (err) {
          console.error(err)
        } else {
          stopPlugin(plugin, 'restart').then(() => {
            doPluginStart(
              app,
              plugin,
              location,
              newConfiguration,
              restart,
              false
            )
            emitPluginsChanged()
          })
        }
      })
    }

    if (isEnabledByPackageEnableDefault(startupOptions, metadata)) {
      startupOptions.enabled = true
      startupOptions.configuration = {}
      plugin.enabledByDefault = true
      // Persist the default-enabled state to disk so the plugin can be disabled later
      savePluginOptions(plugin.id, startupOptions, (err) => {
        if (err) {
          console.error(
            `Error saving default-enabled options for ${plugin.id}:`,
            err
          )
        }
      })
    }

    plugin.enableDebug = startupOptions.enableDebug
    plugin.version = metadata.version
    plugin.packageName = metadata.name
    plugin.keywords = metadata.keywords
    plugin.packageLocation = location

    if (startupOptions && startupOptions.enabled) {
      doPluginStart(
        app,
        plugin,
        location,
        startupOptions.configuration,
        restart,
        !app.logging.getDebugSettings().rememberDebug
      )
    }
    plugin.enableLogging = startupOptions.enableLogging
    app.plugins.push(plugin)
    app.pluginsMap[plugin.id] = plugin

    const router = express.Router()
    router.get('/', (req: Request, res: Response) => {
      const currentOptions = getPluginOptions(plugin.id)
      const enabledByDefault = isEnabledByPackageEnableDefault(
        currentOptions,
        metadata
      )
      res.json({
        enabled: enabledByDefault || currentOptions.enabled,
        enabledByDefault,
        id: plugin.id,
        name: plugin.name,
        version: plugin.version
      })
    })

    router.post('/config', (req: Request, res: Response) => {
      savePluginOptions(plugin.id, req.body, (err) => {
        if (err) {
          console.error(err)
          res.status(500)
          res.json(err)
          return
        }
        res.json('Saved configuration for plugin ' + plugin.id)
        const reason = getPluginOptions(plugin.id).enabled
          ? 'restart'
          : 'disable'
        stopPlugin(plugin, reason).then(() => {
          const options = getPluginOptions(plugin.id)
          plugin.enableLogging = options.enableLogging
          plugin.enableDebug = options.enableDebug
          if (options.enabled) {
            doPluginStart(app, plugin, location, options.configuration, restart)
          }
          emitPluginsChanged()
        })
      })
    })

    router.get('/config', (req: Request, res: Response) => {
      res.json(getPluginOptions(plugin.id))
    })

    if (typeof plugin.registerWithRouter === 'function') {
      plugin.registerWithRouter(asPluginRouter(app, router, plugin.id))
      if (typeof plugin.getOpenApi === 'function') {
        app.setPluginOpenApi(plugin.id, plugin.getOpenApi())
      }
    }
    app.use(backwardsCompat('/plugins/' + plugin.id), router)

    if (typeof plugin.signalKApiRoutes === 'function') {
      app.use('/signalk/v1/api', plugin.signalKApiRoutes(express.Router()))
    }
  }
}

const isEnabledByPackageEnableDefault = (
  options: any,
  metadata: NpmPackageData
) =>
  _.isUndefined(options.enabled) &&
  (metadata as any)['signalk-plugin-enabled-by-default']
