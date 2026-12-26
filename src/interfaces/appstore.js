/*
 * Copyright 2017 Scott Bender <scott@scottbender.net>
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

import { createDebug } from '../debug'
import fs from 'fs'
import path from 'path'
const debug = createDebug('signalk-server:interfaces:appstore')

// Module-scope state for scheduleInstalledDetailRefresh. Lives here
// rather than inside the appstore() closure because the function-defs
// after the closure's `return { ... }` are reachable (hoisted) but
// declarations are not.
let installedDetailRefreshInFlight = false
let installedDetailRefreshLastRunAt = 0
const INSTALLED_DETAIL_REFRESH_COOLDOWN_MS = 5 * 60 * 1000
let iconProbeInFlight = false
let iconProbeLastRunAt = 0
// Bumped by a manual refresh so a pass that started before the caches
// were cleared cannot claim the cooldown for the state it no longer
// reflects.
let iconProbeGeneration = 0
const ICON_PROBE_COOLDOWN_MS = 5 * 60 * 1000
const INSTALL_STATE_FIELDS = [
  'id',
  'installedVersion',
  'pendingVersion',
  'isWaiting',
  'isInstalling',
  'isRemoving',
  'isRemove',
  'installFailed',
  'updateDisabled',
  'installedIconUrl',
  'installedScreenshotUrls',
  'installedOnly',
  // Dist-tags are fetched only for installed packages, so a prerelease
  // offer marks the package as installed.
  'prereleaseVersion'
]
const _ = require('lodash')
const semver = require('semver')
const { gt } = semver
const {
  installModule,
  installArchive,
  removeModule,
  stopBeforeRemove,
  getPluginDataSize
} = require('../modules')
const {
  isTheServerModule,
  findModulesWithKeyword,
  fetchDistTagsForPackages,
  cachedDistTags,
  getLatestServerVersion,
  getAuthor,
  getKeywords,
  getModulePaths
} = require('../modules')
const { SERVERROUTESPREFIX } = require('../constants')
const {
  createSideloader,
  SIDELOAD_DIR,
  UPDATE_CHECK_INTERVAL_MS
} = require('../sideload')
const { registerSideloadRoutes } = require('../sideload/routes')
const {
  getCategories,
  getAvailableCategories,
  isRecent
} = require('../categories')
const {
  createCache,
  createIconBytesCache,
  createIconProbeCache,
  createNpmMetadataClient,
  createRawMetricsClient,
  createRegistryClient,
  enrichEntry,
  buildOfflineResponse,
  buildPluginDetail,
  readDetailFromCache,
  badgesToIndicators,
  probeIconUrl,
  buildLocalAssetUrls: buildLocalAssetUrlsFor,
  packageNameIs,
  readInstalledReadme,
  isPluginPackage,
  isWasmPackage,
  installedModuleKeywords,
  NODE_PLUGIN_KEYWORD,
  withPublishedVersions,
  yieldToEventLoop
} = require('../appstore')

// Undefined for a missing or damaged file: the package stays removable
function readManifestIfReadable(file) {
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(manifest.keywords) ? manifest : undefined
  } catch {
    return undefined
  }
}

const bundledAdminUIs = ['@signalk/server-admin-ui']

const npmServerInstallLocations = [
  '/usr/bin/signalk-server',
  '/usr/lib/node_modules/signalk-server/bin/signalk-server',
  '/usr/local/bin/signalk-server',
  '/usr/local/lib/node_modules/signalk-server/bin/signalk-server'
]

// Background worker-pool sizes. Icon probes do a HEAD per candidate URL
// against the npm CDN (cheap, parallelisable up to a small pool); the
// metadata hydrator fetches per-version package.json from registry.npmjs.org
// (slightly heavier, but still fine at modest concurrency) and only runs
// for plugins whose npm-search entry was missing signalk.* — typically
// dozens at a time, not the full list.
// Each worker reads cache files too, so together they stay within
// libuv's default pool of four threads.
const ICON_PROBE_CONCURRENCY = 4
const METADATA_HYDRATE_CONCURRENCY = 4
const INSTALLED_DETAIL_REFRESH_CONCURRENCY = 2
// Entries assembled between two yields to the event loop in the store list.
const ENTRIES_PER_YIELD = 100

module.exports = function (app) {
  let appStoreEventsBuilt = 0
  let appStoreEventSent = 0
  let moduleInstalling
  const modulesInstalledSinceStartup = {}
  const moduleInstallQueue = []
  // Counts changes to the install state. The offline copy is written only
  // from a list assembled with no operation running and none since, so it
  // never shows one that has finished.
  let installStateVersion = 0
  const cache = createCache(app.config.configPath)
  const registry = createRegistryClient({
    cacheDir: `${app.config.configPath}/appstore-cache`
  })
  const iconProbe = createIconProbeCache(
    `${app.config.configPath}/appstore-cache`
  )
  const npmMetadata = createNpmMetadataClient(
    `${app.config.configPath}/appstore-cache`
  )
  const iconBytes = createIconBytesCache(
    `${app.config.configPath}/appstore-cache`
  )
  const rawMetrics = createRawMetricsClient(
    `${app.config.configPath}/appstore-cache`
  )

  // What one request or background pass reads from the icon caches, read
  // once and dropped with it: the files on disk stay the only record.
  // installedMeta holds the installed package.json files the pass has read.
  async function readAssetSnapshot() {
    const [icons, probes] = await Promise.all([
      iconBytes.snapshot(),
      iconProbe.read()
    ])
    return {
      icons,
      probes,
      installedMeta: new Map(),
      iconUrlLookup: (pkg, version, declaredPath) =>
        probes.get(pkg, version, declaredPath)
    }
  }

  const sideloader = createSideloader(app.config)
  let updateCheckTimer

  // Installed side-loads, plus those still waiting for a restart
  function sideloadedPackages() {
    const packages = new Map()
    for (const [name, record] of sideloader.installed()) {
      const manifest = readManifestIfReadable(
        path.join(app.config.configPath, 'node_modules', name, 'package.json')
      )
      const newer =
        record.latest && semver.gt(record.latest.version, record.version)
      packages.set(name, {
        record,
        installed: true,
        active: true,
        manifest: manifest ?? { name, keywords: ['signalk-webapp'] },
        offeredVersion: newer ? record.latest.version : record.version
      })
    }
    const operations = [
      ...Object.values(modulesInstalledSinceStartup),
      ...moduleInstallQueue
    ]
    for (const { name, sideload, isRemove, code } of operations) {
      if (sideload && !packages.has(name)) {
        // Listed so the outcome shows, but no longer blocking npm
        const over = code !== undefined && (code !== 0 || !!isRemove)
        packages.set(name, {
          ...sideload,
          installed: false,
          active: !over,
          offeredVersion: sideload.record.version
        })
      }
    }
    return packages
  }

  function sideloadedNames() {
    return new Set(
      [...sideloadedPackages()]
        .filter(([, sideload]) => sideload.active)
        .map(([name]) => name)
    )
  }

  function isSideloaded(name) {
    return sideloadedNames().has(name)
  }

  function sideloadedEntry(name, { record, manifest, offeredVersion }) {
    const { repo } = record.source
    const author =
      typeof manifest.author === 'string'
        ? manifest.author
        : manifest.author?.name
    return {
      package: {
        name,
        version: offeredVersion,
        description: manifest.description,
        keywords: manifest.keywords,
        signalk: manifest.signalk,
        publisher: { username: author ?? '' },
        author: manifest.author,
        links: {}
      },
      sideloaded: { type: record.source.type, repo },
      // Keeps it out of what visitors without admin rights see
      installedOnly: true
    }
  }

  // Takes the place of an npm package of the same name
  function withSideloaded([plugins, webapps]) {
    const sideloaded = sideloadedPackages()
    const others = (entry) => !sideloaded.get(entry.package.name)?.active
    const result = [plugins.filter(others), webapps.filter(others)]
    const listed = new Set(result.flat().map((entry) => entry.package.name))
    for (const [name, sideload] of sideloaded) {
      if (listed.has(name)) continue
      const isPlugin = isPluginPackage(sideload.manifest.keywords)
      result[isPlugin ? 0 : 1].push(sideloadedEntry(name, sideload))
    }
    return result
  }

  function isBusy(name) {
    return (
      moduleInstalling?.name === name ||
      moduleInstallQueue.some((entry) => entry.name === name)
    )
  }

  function queueSideload(staged) {
    const { name, version } = staged.manifest
    const sideload = { record: staged.record, manifest: staged.manifest }
    console.log(
      `Side-loading ${name} ${version} from ${staged.record.source.repo}`
    )
    if (moduleInstalling) {
      installStateVersion++
      moduleInstallQueue.push({ name, version, sideload })
      sendAppStoreChangedEvent()
    } else {
      installSKModule(name, version, sideload)
    }
  }

  async function checkSideloadUpdates() {
    if (
      app.securityStrategy.isDummy() ||
      !app.config.settings.sideloadEnabled
    ) {
      return
    }
    if (await sideloader.checkForUpdates()) {
      sendAppStoreChangedEvent()
    }
  }

  function scheduledUpdateCheck() {
    checkSideloadUpdates().catch((err) =>
      console.error(`Side-load update check failed: ${err.message}`)
    )
  }

  return {
    start: function () {
      for (const [name, { source }] of sideloader.installed()) {
        console.log(`${name} is side-loaded from ${source.repo}`)
      }
      scheduledUpdateCheck()
      updateCheckTimer = setInterval(
        scheduledUpdateCheck,
        UPDATE_CHECK_INTERVAL_MS
      )
      updateCheckTimer.unref()

      registerSideloadRoutes(app, {
        sideloader,
        isBusy,
        install: queueSideload,
        checkForUpdates: checkSideloadUpdates
      })

      app.post(
        [
          `${SERVERROUTESPREFIX}/appstore/install/:name/:version`,
          `${SERVERROUTESPREFIX}/appstore/install/:org/:name/:version`
        ],
        (req, res) => {
          let name = req.params.name
          const version = req.params.version

          if (req.params.org) {
            name = req.params.org + '/' + name
          }

          // npm rejects a bad version too, but only after the install has been
          // recorded as in-flight, which leaks the bogus value to the UI.
          if (!semver.valid(version)) {
            res.status(400)
            res.json({ error: 'version must be valid semver' })
            return
          }

          if (isSideloaded(name)) {
            res.status(409)
            res.json({ error: `${name} is side-loaded` })
            return
          }

          findPluginsAndWebapps()
            .then((lists) => {
              // What a side-load left in the lists is not on offer from npm
              const [plugins, webapps] = lists.map((list) =>
                list.filter((entry) => !entry.sideloaded)
              )
              if (
                !isTheServerModule(name, app.config) &&
                !plugins.find(packageNameIs(name)) &&
                !webapps.find(packageNameIs(name))
              ) {
                res.status(404)
                res.json('No such webapp or plugin available:' + name)
              } else {
                if (moduleInstalling) {
                  installStateVersion++
                  moduleInstallQueue.push({ name: name, version: version })
                  sendAppStoreChangedEvent()
                } else {
                  installSKModule(name, version)
                }
                res.json(`Installing ${name}...`)
              }
            })
            .catch((error) => {
              console.log(error.message)
              debug.enabled && debug(error.stack)
              res.status(500)
              res.json(error.message)
            })
        }
      )

      app.post(
        [
          `${SERVERROUTESPREFIX}/appstore/remove/:name`,
          `${SERVERROUTESPREFIX}/appstore/remove/:org/:name`
        ],
        (req, res) => {
          let name = req.params.name

          if (req.params.org) {
            name = req.params.org + '/' + name
          }

          // Side-loaded packages are removable without reaching npm
          const listed = sideloadedPackages().has(name)
            ? Promise.resolve([[{ package: { name } }], []])
            : findPluginsAndWebapps()
          listed
            .then(([plugins, webapps]) => {
              if (
                !plugins.find(packageNameIs(name)) &&
                !webapps.find(packageNameIs(name))
              ) {
                res.status(404)
                res.json('No such webapp or plugin available:' + name)
              } else {
                const deleteData = req.body && req.body.deleteData === true
                if (moduleInstalling) {
                  installStateVersion++
                  moduleInstallQueue.push({
                    name: name,
                    isRemove: true,
                    deleteData: deleteData
                  })
                  sendAppStoreChangedEvent()
                } else {
                  removeSKModule(name, deleteData)
                }
                res.json(`Removing ${name}...`)
              }
            })
            .catch((error) => {
              console.log(error.message)
              debug.enabled && debug(error.stack)
              res.status(500)
              res.json(error.message)
            })
        }
      )

      app.get(
        [
          `${SERVERROUTESPREFIX}/appstore/datasize/:name`,
          `${SERVERROUTESPREFIX}/appstore/datasize/:org/:name`
        ],
        async (req, res) => {
          let name = req.params.name
          if (req.params.org) {
            name = req.params.org + '/' + name
          }
          const plugin = getPlugin(name)
          const pluginId = plugin ? plugin.id : undefined
          if (!pluginId) {
            res.json({ totalBytes: 0, fileCount: 0, hasData: false })
            return
          }
          try {
            const dataSize = await getPluginDataSize(
              app.config.configPath,
              pluginId
            )
            res.json(dataSize)
          } catch (error) {
            console.error('Failed to get plugin data size:', error)
            res.json({ totalBytes: 0, fileCount: 0, hasData: false })
          }
        }
      )

      app.get(
        [
          `${SERVERROUTESPREFIX}/appstore/installLog/:name`,
          `${SERVERROUTESPREFIX}/appstore/installLog/:org/:name`
        ],
        (req, res) => {
          let name = req.params.name
          if (req.params.org) {
            name = req.params.org + '/' + name
          }
          const entry = modulesInstalledSinceStartup[name]
          if (!entry) {
            res.status(404).json({ error: `No install log for ${name}` })
            return
          }
          res.json({
            name,
            version: entry.version,
            isRemove: !!entry.isRemove,
            code: entry.code,
            log: entry.output.map(String).join('')
          })
        }
      )

      app.get(`${SERVERROUTESPREFIX}/appstore/available/`, async (req, res) => {
        const installedNames = getInstalledPackageNames()
        const sideloaded = sideloadedNames()
        // A refresh from here on retires the list this request builds.
        const listedIn = iconProbeGeneration
        const installsAt = installStateVersion
        const installsIdle =
          !moduleInstalling && moduleInstallQueue.length === 0
        let storeAvailable = true

        try {
          const [
            [plugins, webapps],
            serverVersion,
            fetchedDistTags,
            regIndex,
            assets
          ] = await Promise.all([
            findPluginsAndWebapps().catch((err) => {
              console.error(`findPluginsAndWebapps failed: ${err.message}`)
              debug.enabled && debug(err.stack)
              storeAvailable = false
              return installedModules()
            }),
            getLatestServerVersion(app.config.version).catch(() => '0.0.0'),
            // The names of side-loaded packages stay here
            fetchDistTagsForPackages(
              installedNames.filter((name) => !sideloaded.has(name))
            ).catch(() => ({})),
            registry.getIndex().catch(() => undefined),
            readAssetSnapshot()
          ])
          // npm's tags say nothing about a side-loaded package
          const distTagsMap = _.omit(fetchedDistTags, [...sideloaded])
          const published = [
            withPublishedVersions(plugins, distTagsMap),
            withPublishedVersions(webapps, distTagsMap)
          ]
          const result = await getAllModuleInfo(
            ...published,
            serverVersion,
            distTagsMap,
            regIndex,
            assets
          )
          result.storeAvailable = storeAvailable
          if (!storeAvailable) {
            const local = (entry) => entry.sideloaded
            result.available = result.available.filter(local)
            result.updates = result.updates.filter(local)
          }
          res.json(seesInstalled(req) ? result : catalogOnly(result))
          // Serializing the list for the offline copy takes a while on a
          // Raspberry Pi, so it waits until the answer is on its way.
          setImmediate(() => {
            // A refresh since this answer has retired the list it carries.
            // An installed-only list would replace the last full catalogue
            // that offline answers fall back to.
            if (
              storeAvailable &&
              installsIdle &&
              listedIn === iconProbeGeneration &&
              installsAt === installStateVersion
            ) {
              cache.writeList(result)
            }
          })
          // Lists that fell back to the installed modules miss what npm
          // offers; the warmup then looks again.
          scheduleInstalledDetailRefresh(
            storeAvailable ? published : undefined,
            listedIn
          )
          scheduleIconProbe(published, listedIn)
        } catch (error) {
          console.log(error.message)
          debug.enabled && debug(error.stack)
          const offline = await buildOfflineResponse(app, cache)
          res.json(seesInstalled(req) ? offline : catalogOnly(offline))
        }
      })

      app.get(
        [
          `${SERVERROUTESPREFIX}/appstore/plugin/:name`,
          `${SERVERROUTESPREFIX}/appstore/plugin/:org/:name`
        ],
        async (req, res) => {
          let name = req.params.name
          if (req.params.org) {
            name = req.params.org + '/' + name
          }

          const publicOnly = !seesInstalled(req)
          try {
            const detail =
              publicOnly &&
              (sideloadedPackages().has(name) || (await isInstalledOnly(name)))
                ? null
                : await loadPluginDetail(name)
            if (!detail) {
              res.status(404).json({
                error: 'Plugin not found',
                name,
                storeAvailable: false
              })
              return
            }
            res.json(seesInstalled(req) ? detail : withoutInstallState(detail))
          } catch (err) {
            console.log(err.message)
            debug.enabled && debug(err.stack)
            // Offline nothing tells an installed-only package from a
            // published one, so visitors get no detail of anything installed.
            const cached =
              publicOnly && (getPlugin(name) || getWebApp(name))
                ? undefined
                : await readDetailFromCache(cache, name)
            if (cached) {
              const offline = {
                ...cached,
                storeAvailable: false,
                fromCache: true
              }
              res.json(
                seesInstalled(req) ? offline : withoutInstallState(offline)
              )
              return
            }
            res.status(503).json({
              error:
                'Plugin details not available. Reconnect and refresh to view.',
              name,
              storeAvailable: false
            })
          }
        }
      )

      app.get(
        [
          `${SERVERROUTESPREFIX}/appstore/icon/:name`,
          `${SERVERROUTESPREFIX}/appstore/icon/:org/:name`
        ],
        async (req, res) => {
          let name = req.params.name
          if (req.params.org) {
            name = req.params.org + '/' + name
          }
          const stored = await iconBytes.read(name)
          if (!stored) {
            res.status(404).json({ error: 'Icon not cached', name })
            return
          }
          res.setHeader('Content-Type', stored.contentType)
          res.setHeader('Cache-Control', 'public, max-age=3600')
          res.setHeader('X-Content-Type-Options', 'nosniff')
          res.sendFile(stored.path)
        }
      )

      app.post(`${SERVERROUTESPREFIX}/appstore/refresh`, async (req, res) => {
        iconProbeGeneration++
        await Promise.all([
          cache.invalidateList(),
          cache.invalidateAllPluginDetail(),
          registry.invalidate(),
          iconProbe.invalidate(),
          iconBytes.invalidate(),
          npmMetadata.invalidate(),
          rawMetrics.invalidate()
        ])
        // A manual refresh should bypass the warmup cooldown, otherwise
        // the next /appstore/available will skip the installed-detail
        // warmup and the user sees stale icons immediately after asking
        // the server to refresh.
        installedDetailRefreshLastRunAt = 0
        iconProbeLastRunAt = 0
        scheduledUpdateCheck()
        res.json({ ok: true })
      })

      app.post(
        `${SERVERROUTESPREFIX}/appstore/install-with-deps`,
        async (req, res) => {
          const { name, version } = req.body || {}
          if (!name || typeof name !== 'string') {
            res.status(400).json({ error: 'name is required' })
            return
          }
          if (
            typeof version !== 'string' ||
            version.length === 0 ||
            !semver.valid(version)
          ) {
            res
              .status(400)
              .json({ error: 'version is required and must be valid semver' })
            return
          }
          if (isSideloaded(name)) {
            res.status(409).json({ error: `${name} is side-loaded` })
            return
          }
          try {
            const [plugins, webapps] = await findPluginsAndWebapps()
            const match =
              plugins.find((p) => p.package.name === name) ||
              webapps.find((w) => w.package.name === name)
            if (!match) {
              res.status(404).json({ error: `No such plugin: ${name}` })
              return
            }
            // Reuse loadPluginDetail so signalk.requires is always
            // populated even on a cold cache — npm search strips the
            // signalk.* key, so reading match.package.signalk.requires
            // directly drops dependencies that the detail page sees.
            const detail = await loadPluginDetail(name).catch(() => undefined)
            const required =
              (detail && detail.requires
                ? detail.requires
                    .map((d) => (typeof d === 'string' ? d : d.name))
                    .filter(Boolean)
                : enrichEntry(match.package).requires) || []
            const toInstall = []
            for (const dep of required) {
              if (!getPlugin(dep) && !getWebApp(dep) && !isSideloaded(dep)) {
                toInstall.push(dep)
              }
            }
            toInstall.push(name)
            for (const pkgName of toInstall) {
              const pkgVersion =
                pkgName === name
                  ? version
                  : resolveLatestVersion(pkgName, plugins, webapps)
              if (moduleInstalling) {
                installStateVersion++
                moduleInstallQueue.push({
                  name: pkgName,
                  version: pkgVersion
                })
              } else {
                installSKModule(pkgName, pkgVersion)
              }
            }
            sendAppStoreChangedEvent()
            res.json({ queued: toInstall })
          } catch (err) {
            console.log(err.message)
            debug.enabled && debug(err.stack)
            res.status(500).json({ error: err.message })
          }
        }
      )
    },
    stop: () => clearInterval(updateCheckTimer)
  }

  // lists: the [plugins, webapps] a background pass already found,
  // passGeneration the refresh generation they were found in, and pass the
  // cache snapshot and registry entries the pass read once for all loads.
  async function loadPluginDetail(
    name,
    lists,
    passGeneration = iconProbeGeneration,
    pass
  ) {
    // A refresh since the pass found its lists made them stale.
    if (passGeneration !== iconProbeGeneration) return null
    // An install or removal finishing during the build changes what it
    // read about the installed copy, and evicts the cached detail.
    const installsAt = installStateVersion
    const sideload = sideloadedPackages().get(name)
    if (sideload?.active) return sideloadedDetail(name, sideload)
    const [plugins, webapps] = lists ?? (await findPluginsAndWebapps())
    const match =
      plugins.find((p) => p.package.name === name) ||
      webapps.find((w) => w.package.name === name)
    if (!match) {
      const cached = await readDetailFromCache(cache, name)
      return cached || null
    }
    const pkg = match.package
    const isInstalled = !!getPlugin(name) || !!getWebApp(name)
    // Always try the npm registry first — it has the signalk.* key for
    // the LATEST available version, which is what the detail page
    // represents (header version, Update button target, changelog entries).
    // For installed plugins, the on-disk signalk.* is often an older
    // version that may lack screenshots/requires/recommends added in a
    // later release. Fall back to on-disk only when the registry fetch
    // fails or a plugin isn't on npm at all.
    let registryMeta
    try {
      registryMeta = await npmMetadata.get(pkg.name, pkg.version)
    } catch (err) {
      debug.enabled && debug('npm metadata fetch for %s failed: %O', name, err)
    }
    // Serve a cached detail when it was built for the version npm is
    // currently offering. Rebuilding costs a readme, changelog, metrics
    // and icon-probe round trip, and the background refresh calls this
    // once per installed plugin. The version check is what keeps the
    // short-circuit honest: cache.readPluginDetail() treats an installed
    // plugin's entry as fresh indefinitely, so without it a newly
    // published release would never reach the detail page.
    // Read after the metadata: a refresh while it was fetched would
    // otherwise leave a detail it removed to be served. A refresh since
    // the lists were found makes this pass stale; it then writes nothing.
    const cachedDetail = await readDetailFromCache(cache, name)
    // The detail page shows the deprecation notice of the version it
    // offers, which can differ from the installed one the list entry
    // carries.
    const npmNotice = registryMeta
      ? typeof registryMeta.deprecated === 'string'
        ? registryMeta.deprecated.trim()
        : ''
      : undefined
    // An entry cached while the README was unreachable is rebuilt once
    // the installed copy can supply it, and so is an entry without
    // isWasm, which the detail page needs for the WASM badge, and one
    // whose npm deprecation notice is no longer the current one.
    if (
      cachedDetail &&
      cachedDetail.version === pkg.version &&
      typeof cachedDetail.isWasm === 'boolean' &&
      !(
        isInstalled &&
        !cachedDetail.readme &&
        (await installedReadmeFor(pkg))?.trim()
      ) &&
      (npmNotice === undefined ||
        (cachedDetail.deprecationMessage ?? '') === npmNotice) &&
      // Checked last: the README read above can span an install's end.
      installsAt === installStateVersion
    ) {
      return cachedDetail
    }
    const assets = pass?.assets ?? (await readAssetSnapshot())
    let pkgForEnrichment = registryMeta
      ? { ...pkg, deprecated: registryMeta.deprecated }
      : pkg
    if (registryMeta && registryMeta.signalk) {
      pkgForEnrichment = { ...pkgForEnrichment, signalk: registryMeta.signalk }
    } else if (isInstalled) {
      const installedMeta = await getInstalledPackageMetadata(name, assets)
      if (installedMeta && installedMeta.signalk) {
        pkgForEnrichment = {
          ...pkgForEnrichment,
          signalk: installedMeta.signalk
        }
      }
    }

    // Always run the active icon/screenshot probe when we have declared
    // signalk.* paths — the probe cache is how enrichEntry resolves to
    // real CDN URLs instead of the naive package-relative ones.
    if (pkgForEnrichment.signalk) {
      try {
        if (registryMeta && registryMeta.signalk) {
          // Actively probe declared asset paths on the CDN so plugins that
          // publish paths relative to their webapp root (e.g.
          // @signalk/charts-plugin's "./logo.svg" that lives at /public/logo.svg
          // in the tarball) get a working URL in the enriched payload. The
          // results reach enrichEntry through the snapshot's iconUrlLookup.
          const signalk = registryMeta.signalk
          const toProbe = []
          if (typeof signalk.appIcon === 'string' && signalk.appIcon.trim()) {
            toProbe.push({ declaredPath: signalk.appIcon.trim(), kind: 'icon' })
          }
          if (Array.isArray(signalk.screenshots)) {
            for (const s of signalk.screenshots) {
              if (typeof s === 'string' && s.trim()) {
                toProbe.push({ declaredPath: s.trim(), kind: 'screenshot' })
              }
            }
          }
          if (toProbe.length > 0) {
            await Promise.all(
              toProbe.map(async (t) => {
                try {
                  const resolved = await probeIconUrl(
                    pkg.name,
                    pkg.version,
                    t.declaredPath,
                    assets.probes
                  )
                  if (resolved && t.kind === 'icon') {
                    // Icons are cached per version, so check the version and
                    // not just presence — otherwise a plugin that changes its
                    // icon keeps serving the one cached for an older release.
                    if (assets.icons.version(pkg.name) !== pkg.version) {
                      const stored = await iconBytes.download(
                        pkg.name,
                        pkg.version,
                        resolved
                      )
                      if (stored) assets.icons.record(pkg.name, pkg.version)
                    }
                  }
                } catch (err) {
                  debug.enabled &&
                    debug(
                      'probe %s failed on detail for %s: %O',
                      t.declaredPath,
                      name,
                      err
                    )
                }
              })
            )
            await assets.probes.save()
          }
        }
      } catch (err) {
        debug.enabled &&
          debug('icon/screenshot probe for %s failed: %O', name, err)
      }
    }
    const ext = enrichEntry(pkgForEnrichment, {
      includeIndicators: true,
      iconUrlLookup: assets.iconUrlLookup
    })
    const resolver = buildDependencyResolver(plugins, webapps, assets)
    const npmReadme =
      pkg.readme || (isInstalled ? await installedReadmeFor(pkg) : undefined)
    const [built, regIndexEntry, metricsSample] = await Promise.all([
      buildPluginDetail(
        {
          name: pkg.name,
          version: pkg.version,
          displayName: ext.displayName,
          appIcon: appIconUrlFor(
            pkg.name,
            ext.appIcon,
            pkg.version,
            assets.icons
          ),
          screenshots: ext.screenshots || [],
          official: ext.official,
          deprecated: ext.deprecated,
          deprecationMessage: ext.deprecationMessage,
          description: pkg.description,
          author: getAuthor(pkg),
          categories: getCategories(pkgForEnrichment),
          npmUrl: getNpmUrl({ package: pkg }) || undefined,
          isPlugin: isPluginPackage(pkg.keywords),
          isWasm: isWasmPackage(pkg.keywords),
          isWebapp: (pkg.keywords || []).some((v) => v === 'signalk-webapp'),
          keywords: pkg.keywords || [],
          npmReadme,
          githubUrl: ext.githubUrl,
          lastReleaseDate: pkg.date,
          requires: ext.requires,
          recommends: ext.recommends
        },
        resolver
      ),
      pass
        ? pass.registryEntries.get(name)
        : registry.getIndexEntry(name).catch(() => undefined),
      rawMetrics.get(pkg.name, ext.githubUrl).catch(() => undefined)
    ])
    const { detail, cacheable } = built

    if (regIndexEntry) {
      const { score, checks } = badgesToIndicators(
        regIndexEntry.badges_stable,
        regIndexEntry.composite_stable
      )
      detail.indicators = {
        score,
        checks,
        rawMetrics: {
          lastReleaseDate: regIndexEntry.last_tested,
          // Registry publishes these as of plugin-registry 0.3.0 so we
          // don't each hit api.github.com/60h from every boat.
          ...(typeof regIndexEntry.stars === 'number'
            ? { stars: regIndexEntry.stars }
            : {}),
          ...(typeof regIndexEntry.open_issues === 'number'
            ? { openIssues: regIndexEntry.open_issues }
            : {}),
          ...(typeof regIndexEntry.contributors === 'number'
            ? { contributors: regIndexEntry.contributors }
            : {}),
          ...(typeof regIndexEntry.downloads_per_week === 'number'
            ? { downloadsPerWeek: regIndexEntry.downloads_per_week }
            : {})
        }
      }
      // plugin-ci matrix from registry >= 0.4.0. Wire-rename from
      // snake_case (registry side) to camelCase (server payload).
      if (regIndexEntry.plugin_ci) {
        detail.pluginCi = regIndexEntry.plugin_ci
      }
    }

    // Direct-API fetch only fills gaps the registry didn't fill. Plugins
    // brand-new between nightly registry runs, or any field the registry
    // failed to fetch for some reason, still get a best-effort refresh.
    if (metricsSample && detail.indicators) {
      const rm = detail.indicators.rawMetrics
      if (rm.stars === undefined && metricsSample.stars !== undefined) {
        rm.stars = metricsSample.stars
      }
      if (
        rm.openIssues === undefined &&
        metricsSample.openIssues !== undefined
      ) {
        rm.openIssues = metricsSample.openIssues
      }
      if (
        rm.contributors === undefined &&
        metricsSample.contributors !== undefined
      ) {
        rm.contributors = metricsSample.contributors
      }
      if (
        rm.downloadsPerWeek === undefined &&
        metricsSample.downloadsPerWeek !== undefined
      ) {
        rm.downloadsPerWeek = metricsSample.downloadsPerWeek
      }
    }

    if (isInstalled) {
      // The local webapp mount at /<pkg-name>/ serves files from the
      // INSTALLED version's tarball on disk. If the installed version is
      // older than the available version we're rendering, declaring paths
      // that the newer version added (e.g. new screenshots) will 404 from
      // that mount. Build local URLs from the on-disk signalk.* (installed
      // version) to keep them in sync with what's actually servable, and
      // only advertise them when the installed version matches the
      // displayed version. For icons specifically we can be more
      // permissive — the appIcon path rarely changes between versions
      // and the installed copy on disk is what the server serves today.
      const installedMeta = await getInstalledPackageMetadata(name, assets)
      const localIcons =
        (await buildLocalAssetUrls(pkg.name, installedMeta)) ||
        (await buildLocalAssetUrls(pkg.name, pkgForEnrichment))
      if (localIcons?.appIcon) detail.installedIconUrl = localIcons.appIcon
      const installedVersion =
        getPlugin(name)?.version || getWebApp(name)?.version
      if (
        installedVersion === pkg.version &&
        localIcons?.screenshots &&
        localIcons.screenshots.length > 0
      ) {
        detail.installedScreenshotUrls = localIcons.screenshots
      }
    }
    if (
      cacheable &&
      passGeneration === iconProbeGeneration &&
      installsAt === installStateVersion
    ) {
      await cache.writePluginDetail(detail, isInstalled)
    }
    if (installsAt !== installStateVersion) {
      // The local copy these links point at may be gone; the CDN ones stay.
      delete detail.installedIconUrl
      delete detail.installedScreenshotUrls
    }
    return detail
  }

  // npm may hold an unrelated package of the same name
  async function sideloadedDetail(name, sideload) {
    const entry = sideloadedEntry(name, sideload)
    const pkg = entry.package
    const manifest = sideload.manifest
    const localAssets = await buildLocalAssetUrls(name, manifest)
    const { detail } = await buildPluginDetail(
      {
        name,
        version: pkg.version,
        displayName: manifest.signalk?.displayName,
        appIcon: localAssets?.appIcon,
        screenshots: localAssets?.screenshots ?? [],
        official: false,
        deprecated: false,
        description: pkg.description,
        author: getAuthor(pkg),
        categories: getCategories(pkg),
        isPlugin: isPluginPackage(pkg.keywords),
        isWasm: isWasmPackage(pkg.keywords),
        isWebapp: pkg.keywords.includes('signalk-webapp'),
        keywords: pkg.keywords,
        notOnNpm: true,
        npmReadme: await installedReadmeFor({
          name,
          version: sideload.record.version
        }),
        githubUrl: `https://github.com/${entry.sideloaded.repo}`
      },
      () => ({ installed: false })
    )
    return {
      ...detail,
      sideloaded: entry.sideloaded,
      installedIconUrl: localAssets?.appIcon
    }
  }

  function installedReadmeFor(pkg) {
    return readInstalledReadme(
      getModulePaths(app.config),
      pkg.name,
      pkg.version
    )
  }

  // npm's search API does not surface the signalk.* key from package.json,
  // so plugins discovered via findModulesWithKeyword never have appIcon /
  // screenshots / displayName on the ModuleInfo object. For INSTALLED
  // plugins the real package.json is available locally — overlay it when
  // enriching so installed plugins get their declared signalk.* data even
  // though npm search omits it. Each pass reads a package.json at most
  // once, through assets.installedMeta.
  function getInstalledPackageMetadata(name, assets) {
    let read = assets.installedMeta.get(name)
    if (!read) {
      read = readInstalledPackageMetadata(name)
      assets.installedMeta.set(name, read)
    }
    return read
  }

  async function readInstalledPackageMetadata(name) {
    const webapp = getWebApp(name)
    // app.webapps[i] is already the full package.json metadata
    if (webapp && typeof webapp === 'object' && webapp.signalk) {
      return webapp
    }
    const plugin = getPlugin(name)
    if (plugin && plugin.packageLocation) {
      try {
        // packageLocation is the parent directory; append /package.json.
        // Read the file directly rather than require()-ing it because
        // require() caches by absolute path indefinitely — after a
        // plugin install/update, a subsequent require() for the same
        // path returns the pre-update package.json until the process
        // restarts.
        const pkgPath = `${plugin.packageLocation}/${name}/package.json`
        return JSON.parse(await fs.promises.readFile(pkgPath, 'utf8'))
      } catch (err) {
        debug.enabled &&
          debug('failed to read installed package.json for %s: %O', name, err)
      }
    }
    if (webapp && typeof webapp === 'object') {
      return webapp
    }
    return undefined
  }

  // When the background probe + downloader has cached a plugin's icon
  // locally, route the card/detail <img> through the server's own icon
  // route so the browser never has to reach unpkg. This makes the grid
  // render instantly on a boat with no internet after a one-time warmup.
  // When bytes aren't cached yet, pass the CDN URL through unchanged.
  // The icon route is versionless and sets a one-hour max-age, so the version
  // goes in the query string: without it a browser holds the old icon for up
  // to an hour after the bytes are replaced. Bytes cached for some other
  // version fall through to the CDN rather than render the wrong icon.
  function appIconUrlFor(pkgName, cdnUrl, version, icons) {
    if (!pkgName) return cdnUrl
    if (icons.version(pkgName) === version) {
      return `${SERVERROUTESPREFIX}/appstore/icon/${pkgName}?v=${version}`
    }
    return cdnUrl
  }

  function buildLocalAssetUrls(pkgName, pkg) {
    return buildLocalAssetUrlsFor(
      pkgName,
      pkg,
      getPlugin(pkgName)?.packageLocation
    )
  }

  function resolveLatestVersion(name, plugins, webapps) {
    const match =
      plugins.find((p) => p.package.name === name) ||
      webapps.find((w) => w.package.name === name)
    return match ? match.package.version : undefined
  }

  function buildDependencyResolver(plugins, webapps, assets) {
    const byName = new Map()
    for (const p of plugins) byName.set(p.package.name, p.package)
    for (const w of webapps) byName.set(w.package.name, w.package)
    return (name) => {
      const pkg = byName.get(name)
      const installed = !!getPlugin(name) || !!getWebApp(name)
      if (!pkg) {
        return { installed }
      }
      const ext = enrichEntry(pkg, { iconUrlLookup: assets.iconUrlLookup })
      return {
        displayName: ext.displayName,
        appIcon: appIconUrlFor(name, ext.appIcon, pkg.version, assets.icons),
        installed
      }
    }
  }

  // Each loadPluginDetail() fetches readme/changelog/metrics, so calling
  // it once per installed plugin per /appstore/available hit is
  // expensive. Guard with an in-flight flag so concurrent triggers
  // collapse, and a per-pass cooldown so a list endpoint that fires every
  // few seconds doesn't re-issue a fresh refresh on each call. State lives at module scope
  // (see top of file) because this closure already returned the public
  // API by the time scheduleInstalledDetailRefresh is reachable.
  // lists: the [plugins, webapps] the store list found, if complete.
  // listedIn: the refresh generation the lists were found in.
  function scheduleInstalledDetailRefresh(lists, listedIn) {
    if (installedDetailRefreshInFlight) return
    if (
      Date.now() - installedDetailRefreshLastRunAt <
      INSTALLED_DETAIL_REFRESH_COOLDOWN_MS
    ) {
      return
    }
    const installedNames = getInstalledPackageNames()
    if (installedNames.length === 0) return
    installedDetailRefreshInFlight = true
    const generation = iconProbeGeneration
    setImmediate(async () => {
      let ran = false
      try {
        // Lists found before a refresh may offer versions it replaced.
        const found =
          lists && listedIn === generation
            ? lists
            : await findPluginsAndWebapps()
        ran = true
        // One read of the caches and the registry index for the whole pass.
        const [assets, regIndex] = await Promise.all([
          readAssetSnapshot(),
          registry.getIndex().catch(() => undefined)
        ])
        const pass = {
          assets,
          registryEntries: new Map(
            (regIndex?.plugins ?? []).map((entry) => [entry.name, entry])
          )
        }
        await runPool(
          installedNames,
          INSTALLED_DETAIL_REFRESH_CONCURRENCY,
          (name) =>
            loadPluginDetail(name, found, generation, pass).catch(
              (err) =>
                debug.enabled &&
                debug('background detail refresh for %s failed: %O', name, err)
            )
        )
      } catch (err) {
        debug.enabled && debug('background detail refresh failed: %O', err)
      } finally {
        installedDetailRefreshInFlight = false
        // A pass that could not list the modules, or that a refresh
        // emptied, leaves the cooldown open for the next request.
        if (ran && generation === iconProbeGeneration) {
          installedDetailRefreshLastRunAt = Date.now()
        }
      }
    })
  }

  function collectIconProbeTasks(plugins, webapps, assets) {
    const tasks = []
    const queuedKey = new Set()
    for (const list of [plugins, webapps]) {
      for (const mod of list) {
        const pkg = mod.package
        const signalk = pkg.signalk
        if (!signalk || typeof signalk !== 'object') continue
        const entries = []
        if (typeof signalk.appIcon === 'string' && signalk.appIcon.trim()) {
          entries.push({ declaredPath: signalk.appIcon.trim(), kind: 'icon' })
        }
        if (Array.isArray(signalk.screenshots)) {
          for (const s of signalk.screenshots) {
            if (typeof s === 'string' && s.trim()) {
              entries.push({ declaredPath: s.trim(), kind: 'screenshot' })
            }
          }
        }
        for (const entry of entries) {
          const key = `${pkg.name}@${pkg.version}@${entry.declaredPath}`
          if (queuedKey.has(key)) continue
          const probed = assets.probes.get(
            pkg.name,
            pkg.version,
            entry.declaredPath
          )
          // A cached probe result usually means there is nothing left to do,
          // but the byte download that follows it can fail on its own. Keep
          // the task when this version's bytes are still missing, so the
          // worker retries the download against the URL already probed.
          const bytesMissing =
            entry.kind === 'icon' &&
            typeof probed === 'string' &&
            assets.icons.version(pkg.name) !== pkg.version
          if (probed !== undefined && !bytesMissing) continue
          queuedKey.add(key)
          tasks.push({
            name: pkg.name,
            version: pkg.version,
            declaredPath: entry.declaredPath,
            kind: entry.kind
          })
        }
      }
    }
    return tasks
  }

  async function runIconProbeTasks(tasks, assets, generation) {
    await runPool(tasks, ICON_PROBE_CONCURRENCY, async (t) => {
      // A refresh retired the list these tasks came from.
      if (generation !== iconProbeGeneration) return
      try {
        const resolved = await probeIconUrl(
          t.name,
          t.version,
          t.declaredPath,
          assets.probes
        )
        // Persist the icon bytes locally so the grid renders from the
        // server's own origin — fast, offline-friendly, and the
        // plugin-author CDN URL never goes to the user's browser.
        // Screenshots stay remote (larger + only viewed on detail).
        if (resolved && t.kind === 'icon') {
          if (assets.icons.version(t.name) !== t.version) {
            const stored = await iconBytes.download(t.name, t.version, resolved)
            if (stored) assets.icons.record(t.name, t.version)
          }
        }
      } catch (err) {
        debug.enabled && debug('icon probe %s failed: %O', t.name, err)
      }
    })
    await assets.probes.save()
  }

  async function runPool(items, concurrency, work) {
    let i = 0
    async function worker() {
      while (i < items.length) {
        await work(items[i++])
        // Work that settles at once (a fetch failing straight away) would
        // otherwise run the whole pass without letting timers and I/O in.
        await yieldToEventLoop()
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
  }

  // For non-installed plugins whose npm-search entry lacks signalk.* (because
  // the /-/v1/search endpoint strips it), hydrate the registry metadata in
  // the background so subsequent list responses have appIcon/displayName/
  // requires/recommends cached and ready. Hydrated metadata feeds the icon
  // probe below so the Grid view shows real icons without waiting for the
  // user to open the detail page.
  async function hydrateNonInstalledMetadata(plugins, webapps) {
    const queue = []
    for (const list of [plugins, webapps]) {
      for (const mod of list) {
        const pkg = mod.package
        if (pkg.signalk && typeof pkg.signalk === 'object') continue
        if (!pkg.name || !pkg.version) continue
        queue.push(mod)
      }
    }
    if (queue.length === 0) return
    debug.enabled &&
      debug('hydrating %d non-installed npm metadata records', queue.length)
    await runPool(queue, METADATA_HYDRATE_CONCURRENCY, async (mod) => {
      const pkg = mod.package
      try {
        const meta = await npmMetadata.get(pkg.name, pkg.version)
        if (
          meta &&
          meta.signalk &&
          typeof meta.signalk === 'object' &&
          !pkg.signalk
        ) {
          pkg.signalk = meta.signalk
        }
      } catch (err) {
        debug.enabled && debug('hydrate %s failed: %O', pkg.name, err)
      }
    })
  }

  // Hydration and probing both capture the full plugin/webapp arrays for
  // the duration of their network I/O. Without a guard, every
  // /appstore/available hit starts another pass, so overlapping runs pin
  // several generations of those arrays alive at once and re-issue probes
  // the previous pass has not yet cached. Guard with the same in-flight
  // flag plus cooldown pairing scheduleInstalledDetailRefresh uses.
  function scheduleIconProbe(lists, listedIn) {
    // The CDN only serves what npm publishes
    const [plugins, webapps] = lists.map((list) =>
      list.filter((entry) => !entry.sideloaded)
    )
    // Lists found before a refresh carry offers it retired.
    if (listedIn !== iconProbeGeneration) return
    if (iconProbeInFlight) return
    if (Date.now() - iconProbeLastRunAt < ICON_PROBE_COOLDOWN_MS) return
    iconProbeInFlight = true
    const generation = listedIn
    setImmediate(async () => {
      try {
        try {
          await hydrateNonInstalledMetadata(plugins, webapps)
        } catch (err) {
          debug.enabled && debug('metadata hydration run failed: %O', err)
        }
        // A refresh landing mid-pass invalidated the module list this
        // pass was built from, so stop before spending the probe I/O;
        // the next request rebuilds from the refreshed list.
        if (generation !== iconProbeGeneration) return
        const assets = await readAssetSnapshot()
        const tasks = collectIconProbeTasks(plugins, webapps, assets)
        if (tasks.length === 0) return
        debug.enabled && debug('scheduling %d icon probes', tasks.length)
        await runIconProbeTasks(tasks, assets, generation).catch(
          (err) => debug.enabled && debug('icon probe run failed: %O', err)
        )
      } finally {
        iconProbeInFlight = false
        // A refresh during this pass already cleared the caches it was
        // filling, so leave the cooldown open for the next request.
        if (generation === iconProbeGeneration) {
          iconProbeLastRunAt = Date.now()
        }
      }
    })
  }

  function findPluginsAndWebapps() {
    return Promise.all([
      findModulesWithKeyword(NODE_PLUGIN_KEYWORD),
      findModulesWithKeyword('signalk-embeddable-webapp'),
      findModulesWithKeyword('signalk-webapp')
    ]).then(async ([npmPlugins, embeddableWebapps, webapps]) => {
      const searchedWebapps = []
        .concat(embeddableWebapps)
        .concat(webapps)
        .filter((m) => !bundledAdminUIs.includes(m.package.name))
      // An installed WASM plugin published without the Node plugin keyword
      // is missing from the search, and so is every package whose current
      // version npm marks deprecated. Both must stay visible, updatable and
      // removable.
      const publicWebapps = new Map(
        [...embeddableWebapps, ...webapps].map((w) => [w.package.name, w])
      )
      const [pluginsNotInSearch, webappsNotInSearch] = await Promise.all([
        installedNotInSearch(NODE_PLUGIN_KEYWORD, npmPlugins, publicWebapps),
        installedNotInSearch('signalk-webapp', searchedWebapps)
      ])
      // Discovery reads the dist-tags the store list last fetched instead of
      // waiting for npm; the store list applies the ones it fetches itself.
      const distTags = cachedDistTags()
      return withSideloaded([
        withPublishedVersions(npmPlugins.concat(pluginsNotInSearch), distTags),
        withPublishedVersions(
          _.uniqBy(searchedWebapps.concat(webappsNotInSearch), (webapp) => {
            return webapp.package.name
          }),
          distTags
        )
      ])
    })
  }

  // What can be listed without npm
  function installedModules() {
    return withSideloaded([
      getInstalledAsPackageEntries(NODE_PLUGIN_KEYWORD),
      getInstalledAsPackageEntries('signalk-webapp')
    ])
  }

  // A WASM plugin npm lists as a webapp keeps that public entry; anything
  // else comes from the local install only.
  async function installedNotInSearch(keyword, searched, publicEntries) {
    const listed = new Set(searched.map((p) => p.package.name))
    const sideloaded = sideloadedNames()
    const candidates = getInstalledAsPackageEntries(keyword).filter(
      (p) =>
        !listed.has(p.package.name) &&
        !bundledAdminUIs.includes(p.package.name) &&
        !sideloaded.has(p.package.name)
    )
    const entries = await Promise.all(
      candidates.map(async (p) => {
        const deprecated = await npmDeprecationOf(
          p.package.name,
          p.package.version
        )
        // A deprecated latest release hides the package from the search
        // just as a deprecated installed version does.
        if (
          !deprecated &&
          !isWasmPackage(p.package.keywords) &&
          !(await npmDeprecationOf(p.package.name, 'latest'))
        ) {
          return undefined
        }
        const published = !deprecated && publicEntries?.get(p.package.name)
        if (published) return published
        return {
          ...p,
          package: deprecated ? { ...p.package, deprecated } : p.package,
          installedVersion: p.package.version,
          installedOnly: true
        }
      })
    )
    return entries.filter(Boolean)
  }

  async function npmDeprecationOf(name, version) {
    if (!version) return undefined
    try {
      const meta = await npmMetadata.get(name, version)
      return typeof meta?.deprecated === 'string' ? meta.deprecated : undefined
    } catch (err) {
      debug.enabled && debug('npm metadata for %s failed: %O', name, err)
      return undefined
    }
  }

  function getInstalledAsPackageEntries(keyword) {
    const sources =
      keyword === NODE_PLUGIN_KEYWORD
        ? [{ entries: app.plugins || [], fallbackKeyword: keyword }]
        : [
            { entries: app.webapps || [], fallbackKeyword: 'signalk-webapp' },
            { entries: app.addons || [], fallbackKeyword: 'signalk-webapp' },
            {
              entries: app.embeddablewebapps || [],
              fallbackKeyword: 'signalk-embeddable-webapp'
            }
          ]
    const seen = new Set()
    const entries = []
    for (const { entries: sourceEntries, fallbackKeyword } of sources) {
      for (const installed of sourceEntries) {
        const name = installed.packageName || installed.name
        if (!name || seen.has(name)) continue
        seen.add(name)
        const authorName =
          typeof installed.author === 'string'
            ? installed.author
            : installed.author && installed.author.name
        entries.push({
          package: {
            name,
            version: installed.version,
            description: installed.description,
            keywords: installedModuleKeywords(installed, fallbackKeyword),
            publisher:
              installed.publisher ||
              (authorName ? { username: authorName } : { username: '' }),
            date: installed.date,
            links: installed.links || {}
          }
        })
      }
    }
    return entries
  }

  function getInstalledPackageNames() {
    return [
      ...new Set(
        [
          ...(app.plugins || []).map((p) => p.packageName),
          ...(app.webapps || []).map((w) => w.name),
          ...(app.addons || []).map((a) => a.name),
          ...(app.embeddablewebapps || []).map((e) => e.name)
        ].filter(Boolean)
      )
    ]
  }

  function getPlugin(id) {
    return app.plugins.find((plugin) => plugin.packageName === id)
  }

  function getWebApp(id) {
    return (
      (app.webapps && app.webapps.find((webapp) => webapp.name === id)) ||
      (app.addons && app.addons.find((webapp) => webapp.name === id)) ||
      (app.embeddablewebapps &&
        app.embeddablewebapps.find((webapp) => webapp.name === id))
    )
  }

  function emptyAppStoreInfo(storeAvailable = true) {
    return {
      available: [],
      installed: [],
      updates: [],
      installing: [],
      categories: getAvailableCategories(),
      storeAvailable: storeAvailable,
      isInDocker: process.env.IS_IN_DOCKER === 'true'
    }
  }

  async function getAllModuleInfo(
    plugins,
    webapps,
    serverVersion,
    distTagsMap = {},
    regIndex,
    assets
  ) {
    assets = assets ?? (await readAssetSnapshot())
    const installs = installStateSnapshot()
    const all = emptyAppStoreInfo()
    const regLookup = new Map()
    if (regIndex?.plugins) {
      for (const entry of regIndex.plugins) {
        regLookup.set(entry.name, entry)
      }
    }

    if (
      process.argv.length > 1 &&
      (npmServerInstallLocations.includes(process.argv[1]) ||
        process.env.SIGNALK_SERVER_IS_UPDATABLE) &&
      !process.env.SIGNALK_DISABLE_SERVER_UPDATES
    ) {
      all.canUpdateServer = !all.isInDocker && true
      if (gt(serverVersion, app.config.version)) {
        all.serverUpdate = serverVersion

        const info = {
          name: app.config.name,
          version: serverVersion,
          description: app.config.description,
          author: getAuthor(app.config),
          npmUrl: null,
          isPlugin: false,
          isWebapp: false
        }

        if (installs.queued.has(info.name)) {
          info.isWaiting = true
          all.installing.push(info)
        } else if (installs.operations.has(info.name)) {
          if (installs.active === info.name) {
            info.isInstalling = true
          } else if (installs.operations.get(info.name).code !== 0) {
            info.installFailed = true
          }
          all.installing.push(info)
        }
      }
    } else {
      all.canUpdateServer = false
    }

    const listed = {
      installed: installedByName(),
      added: new Map(),
      distTagsMap,
      regLookup,
      assets,
      installs,
      sideloaded: sideloadedPackages()
    }
    await getModulesInfo(plugins, listed.installed.plugin, all, listed)
    await getModulesInfo(webapps, listed.installed.webapp, all, listed)

    if (process.env.PLUGINS_WITH_UPDATE_DISABLED) {
      const disabled = process.env.PLUGINS_WITH_UPDATE_DISABLED.split(',')
      all.updates.forEach((info) => {
        if (disabled.includes(info.name)) {
          info.updateDisabled = true
        }
      })
    }

    return all
  }

  // Assembly yields between entries, so it reads the install state once;
  // otherwise a hand-off mid-list could show two operations running.
  function installStateSnapshot() {
    const queued = new Map()
    for (const entry of moduleInstallQueue) {
      if (!queued.has(entry.name)) queued.set(entry.name, { ...entry })
    }
    const operations = new Map()
    for (const [name, operation] of Object.entries(
      modulesInstalledSinceStartup
    )) {
      operations.set(name, {
        version: operation.version,
        isRemove: operation.isRemove,
        code: operation.code
      })
    }
    return { queued, operations, active: moduleInstalling?.name }
  }

  // getPlugin() and getWebApp() scan every installed module; the store
  // list asks once per catalogue entry, so it looks them up by name.
  function installedByName() {
    const plugins = new Map()
    for (const plugin of app.plugins || []) {
      if (!plugins.has(plugin.packageName)) {
        plugins.set(plugin.packageName, plugin)
      }
    }
    const webapps = new Map()
    for (const list of [app.webapps, app.addons, app.embeddablewebapps]) {
      for (const webapp of list || []) {
        if (!webapps.has(webapp.name)) webapps.set(webapp.name, webapp)
      }
    }
    return {
      plugin: (name) => plugins.get(name),
      webapp: (name) => webapps.get(name)
    }
  }

  async function getModulesInfo(modules, existing, result, listed) {
    const { installed, distTagsMap, regLookup, assets } = listed
    const add = (list, info) => addIfNotDuplicate(list, info, listed.added)
    let sinceYield = 0
    for (const plugin of modules) {
      if (++sinceYield >= ENTRIES_PER_YIELD) {
        sinceYield = 0
        await yieldToEventLoop()
      }
      await addModuleInfo(plugin)
    }

    async function addModuleInfo(plugin) {
      const name = plugin.package.name
      const version = plugin.package.version

      if (!semver.valid(version)) {
        console.warn(
          `Skipping ${name}: invalid semver version '${version}'. ` +
            `Please inform the plugin developer to publish a valid semver version.`
        )
        return
      }

      const sideload = plugin.sideloaded && listed.sideloaded.get(name)
      const installedLocally =
        !!installed.plugin(name) ||
        !!installed.webapp(name) ||
        !!existing(name) ||
        !!sideload?.installed
      // Prefer the latest-version signalk.* (populated on plugin.package by
      // the background npm-metadata hydrator). For installed plugins, fall
      // back to on-disk metadata when hydration hasn't run yet — this keeps
      // the card populated on the first /appstore/available after a cold
      // cache, before the hydrator finishes. Local icon URLs (served from
      // the installed plugin's own /<name>/<path> mount) continue to use
      // on-disk paths so they always work offline even when the declared
      // path changed between versions.
      let packageForEnrichment = plugin.package
      let localIcons
      if (installedLocally) {
        const installedMeta = await getInstalledPackageMetadata(name, assets)
        if (!plugin.package.signalk && installedMeta && installedMeta.signalk) {
          packageForEnrichment = {
            ...plugin.package,
            signalk: installedMeta.signalk
          }
        }
        localIcons =
          (await buildLocalAssetUrls(name, installedMeta)) ||
          (await buildLocalAssetUrls(name, plugin.package))
      }
      const ext = enrichEntry(packageForEnrichment, {
        iconUrlLookup: assets.iconUrlLookup
      })
      const pluginInfo = {
        name: name,
        version: version,
        installedOnly: plugin.installedOnly === true,
        description: plugin.package.description,
        author: getAuthor(plugin.package),
        categories: getCategories(plugin.package),
        updated: plugin.package.date,
        recent: isRecent(plugin.package.date),
        keywords: getKeywords(plugin.package),
        npmUrl: getNpmUrl(plugin),
        sideloaded: plugin.sideloaded,
        isPlugin: isPluginPackage(plugin.package.keywords),
        isWasm: isWasmPackage(plugin.package.keywords),
        isWebapp: plugin.package.keywords.some((v) => v === 'signalk-webapp'),
        isEmbeddableWebapp: plugin.package.keywords.some(
          (v) => v === 'signalk-embeddable-webapp'
        ),
        displayName: ext.displayName,
        appIcon: sideload
          ? localIcons?.appIcon
          : appIconUrlFor(
              name,
              ext.appIcon,
              plugin.package.version,
              assets.icons
            ),
        installedIconUrl: localIcons?.appIcon,
        screenshots: sideload ? localIcons?.screenshots : ext.screenshots,
        // Only advertise installedScreenshotUrls when the installed version
        // matches the displayed version — otherwise the local webapp mount
        // 404s on screenshots that only exist in the newer tarball.
        installedScreenshotUrls:
          installedLocally &&
          (installed.plugin(name)?.version ||
            installed.webapp(name)?.version) === version
            ? localIcons?.screenshots
            : undefined,
        official: !sideload && ext.official,
        deprecated: ext.deprecated,
        deprecationMessage: ext.deprecationMessage,
        githubUrl: sideload
          ? `https://github.com/${plugin.sideloaded.repo}`
          : ext.githubUrl,
        issuesUrl: ext.issuesUrl,
        requires: ext.requires,
        recommends: ext.recommends
      }

      const regEntry = !sideload && regLookup && regLookup.get(name)
      if (regEntry) {
        const { score, checks } = badgesToIndicators(
          regEntry.badges_stable,
          regEntry.composite_stable
        )
        pluginInfo.indicators = {
          score,
          checks,
          rawMetrics: {
            lastReleaseDate: regEntry.last_tested,
            // Upstream metrics published by signalk-plugin-registry >= 0.3.0.
            // Surfaced on the card so e.g. "★5" renders next to the score
            // without each boat hitting api.github.com.
            ...(typeof regEntry.stars === 'number'
              ? { stars: regEntry.stars }
              : {}),
            ...(typeof regEntry.open_issues === 'number'
              ? { openIssues: regEntry.open_issues }
              : {}),
            ...(typeof regEntry.contributors === 'number'
              ? { contributors: regEntry.contributors }
              : {}),
            ...(typeof regEntry.downloads_per_week === 'number'
              ? { downloadsPerWeek: regEntry.downloads_per_week }
              : {})
          }
        }
        pluginInfo.registryBadges = regEntry.badges_stable || []
        pluginInfo.registryTestStatus = regEntry.test_status
        // plugin-ci matrix from registry >= 0.4.0. List entries get it
        // too so the card can show a small "5/5 green" indicator
        // without an extra detail-page round-trip.
        if (regEntry.plugin_ci) {
          pluginInfo.pluginCi = regEntry.plugin_ci
        }
      }

      const tags = distTagsMap[name]
      if (tags) {
        let highest = null
        for (const [tag, tagVersion] of Object.entries(tags)) {
          if (tag === 'latest') continue
          const parsed = semver.parse(tagVersion)
          if (
            parsed &&
            parsed.prerelease.length > 0 &&
            semver.gt(
              `${parsed.major}.${parsed.minor}.${parsed.patch}`,
              version
            )
          ) {
            if (!highest || semver.gt(tagVersion, highest)) {
              highest = tagVersion
            }
          }
        }
        if (highest) {
          pluginInfo.prereleaseVersion = highest
        }
      }

      // A side-loaded package the server has not loaded is still installed
      const installedModule =
        existing(name) ??
        (sideload?.installed ? { version: sideload.record.version } : undefined)

      if (installedModule) {
        pluginInfo.id = installedModule.id
        pluginInfo.installedVersion = installedModule.version
      }

      const { installs } = listed
      const queued = installs.queued.get(name)
      if (queued) {
        pluginInfo.isWaiting = true
        if (!queued.isRemove && typeof queued.version === 'string') {
          pluginInfo.pendingVersion = queued.version
        }
        add(result.installing, pluginInfo)
      } else if (installs.operations.has(name)) {
        // installedVersion comes from the running plugin registration, which
        // keeps reporting the version loaded at startup until the server is
        // restarted. Carry the version npm actually put on disk separately so
        // the UI can show what the user just installed. Removals carry a null
        // version, so only installs get the field.
        const operation = installs.operations.get(name)
        if (!operation.isRemove && typeof operation.version === 'string') {
          pluginInfo.pendingVersion = operation.version
        }
        if (installs.active === name) {
          if (operation.isRemove) {
            pluginInfo.isRemoving = true
          } else {
            pluginInfo.isInstalling = true
          }
        } else if (operation.code !== 0) {
          pluginInfo.installFailed = true
          add(result.available, pluginInfo)
        }
        pluginInfo.isRemove = operation.isRemove
        add(result.installing, pluginInfo)
      } else if (installedModule) {
        if (
          semver.valid(installedModule.version) &&
          gt(version, installedModule.version)
        ) {
          add(result.updates, pluginInfo)
        } else if (!semver.valid(installedModule.version)) {
          console.warn(
            `Installed module ${name} has invalid semver version '${installedModule.version}'. ` +
              `Please inform the plugin developer.`
          )
        }
        add(result.installed, pluginInfo)
      }
      add(result.available, pluginInfo)
    }
  }

  // Which plugins run here, and at which version, tells an attacker
  // which known flaws to try, so only the admin learns it.
  function seesInstalled(req) {
    return (
      app.securityStrategy.isDummy() || app.securityStrategy.allowConfigure(req)
    )
  }

  function withoutInstallState(entry) {
    const catalogEntry = { ...entry }
    for (const field of INSTALL_STATE_FIELDS) {
      delete catalogEntry[field]
    }
    for (const deps of ['requires', 'recommends']) {
      if (Array.isArray(catalogEntry[deps])) {
        // The catalog lists names, the plugin detail dependency objects.
        catalogEntry[deps] = catalogEntry[deps].map((dependency) => {
          if (typeof dependency !== 'object' || dependency === null) {
            return dependency
          }
          const { installed: _installed, ...reference } = dependency
          return reference
        })
      }
    }
    return catalogEntry
  }

  // Without npm and without a cached list, the offline answer lists what is
  // installed as available. A list cached before entries were marked cannot
  // tell installed-only packages apart.
  function listsOnlyInstalled(appStore) {
    if (appStore.storeAvailable !== false) return false
    return (
      appStore.fromCache === false ||
      appStore.available.some(
        (entry) => typeof entry.installedOnly !== 'boolean'
      )
    )
  }

  async function isInstalledOnly(name) {
    const [plugins] = await findPluginsAndWebapps()
    return plugins.some((p) => p.package.name === name && p.installedOnly)
  }

  function catalogOnly(appStore) {
    const available = listsOnlyInstalled(appStore)
      ? []
      : appStore.available.filter((entry) => !entry.installedOnly)
    const catalog = {
      ...appStore,
      available: available.map(withoutInstallState),
      installed: [],
      updates: [],
      installing: [],
      canUpdateServer: false
    }
    delete catalog.serverUpdate
    return catalog
  }

  // added: the names already in each list, so that a catalogue of
  // hundreds of entries is not searched once per entry.
  function addIfNotDuplicate(theArray, moduleInfo, added) {
    let names = added.get(theArray)
    if (!names) {
      names = new Set(theArray.map((p) => p.name))
      added.set(theArray, names)
    }
    if (!names.has(moduleInfo.name)) {
      names.add(moduleInfo.name)
      theArray.push(moduleInfo)
    }
  }

  function getNpmUrl(moduleInfo) {
    const npm = _.get(moduleInfo.package, 'links.npm')
    return npm || null
  }

  // The admin UI shows the last event it receives. Builds can finish out of
  // order, so one older than the last sent stays unsent.
  function sendAppStoreChangedEvent() {
    const built = ++appStoreEventsBuilt
    const builtIn = iconProbeGeneration
    let offline = false
    findPluginsAndWebapps()
      .catch((err) => {
        // Side-loading works offline, so its progress must still show
        if (sideloadedPackages().size === 0) throw err
        offline = true
        return installedModules()
      })
      .then(([plugins, webapps]) =>
        // Like the store list, report modules without a server update when
        // npm cannot say which server version is current.
        getLatestServerVersion(app.config.version)
          .catch(() => '0.0.0')
          .then((serverVersion) =>
            getAllModuleInfo(plugins, webapps, serverVersion)
          )
      )
      .then((result) => {
        if (built < appStoreEventSent) return
        // A refresh since the build started retired what it found; build
        // again, so the change this event announces is still sent.
        if (builtIn !== iconProbeGeneration) {
          sendAppStoreChangedEvent()
          return
        }
        appStoreEventSent = built
        if (offline) result.storeAvailable = false
        app.emit('serverevent', {
          type: 'APP_STORE_CHANGED',
          from: 'signalk-server',
          data: result
        })
      })
      .catch((err) => {
        console.error(`App Store change event not sent: ${err.message}`)
      })
  }

  function installSKModule(module, version, sideload) {
    if (isTheServerModule(module, app.config)) {
      try {
        app.providers.forEach((providerHolder) => {
          if (
            typeof providerHolder.pipeElements[0].pipeline[0].options
              .filename !== 'undefined'
          ) {
            debug.enabled && debug('close file connection:', providerHolder.id)
            providerHolder.pipeElements[0].end()
          }
        })
      } catch (err) {
        debug.enabled && debug(err)
      }
    }
    updateSKModule(module, version, false, undefined, false, sideload)
  }

  function removeSKModule(module, deleteData) {
    const plugin = getPlugin(module)
    const pluginId = plugin ? plugin.id : undefined
    const sideload = sideloadedPackages().get(module)
    updateSKModule(module, null, true, pluginId, deleteData, sideload)
  }

  function updateSKModule(
    module,
    version,
    isRemove,
    pluginId,
    deleteData,
    sideload
  ) {
    // The cached detail carries installed-only fields (local icon and
    // screenshot URLs) that an install or removal invalidates without
    // changing the npm version loadPluginDetail matches on.
    cache.invalidatePluginDetail(module)
    installStateVersion++
    moduleInstalling = {
      name: module,
      output: [],
      version: version,
      isRemove: isRemove,
      sideload: sideload && {
        record: sideload.record,
        manifest: sideload.manifest
      }
    }
    modulesInstalledSinceStartup[module] = moduleInstalling

    sendAppStoreChangedEvent()

    const onData = (output) => {
      modulesInstalledSinceStartup[module].output.push(output)
      console.log(`stdout: ${output}`)
    }
    const onErr = (output) => {
      modulesInstalledSinceStartup[module].output.push(output)
      console.error(`stderr: ${output}`)
    }
    // npm reports a spawn failure as both error and close; only the first
    // finishes this operation, or the second would clear its successor.
    let closed = false
    const onClose = (code) => {
      if (closed) return
      closed = true
      // A detail page built while the install ran describes the old copy.
      // The eviction is queued behind detail writes already started, so it
      // removes theirs too; the next operation does not wait for it, but
      // the change event does, so a client refetching on it gets new detail.
      const evicted = cache.invalidatePluginDetail(module)
      debug.enabled && debug('close: ' + module)
      if (
        code === 0 &&
        sideload &&
        !isRemove &&
        !sideloader.isInstalledFrom(module, sideload.record.file)
      ) {
        onErr(`npm did not install ${module} from the side-loaded archive`)
        code = -1
      }
      modulesInstalledSinceStartup[module].code = code
      if (sideload) finishSideload(module, sideload.record, isRemove, code)
      moduleInstalling = undefined
      installStateVersion++
      debug.enabled && debug(`child process exited with code ${code}`)

      if (isRemove && pluginId) {
        delete app.providerStatus[pluginId]
      }

      if (moduleInstallQueue.length) {
        const next = moduleInstallQueue.splice(0, 1)[0]
        if (next.isRemove) {
          removeSKModule(next.name, next.deleteData)
        } else {
          installSKModule(next.name, next.version, next.sideload)
        }
      }

      evicted.then(sendAppStoreChangedEvent)
    }

    if (isRemove) {
      stopBeforeRemove(app.stopPlugin, pluginId).then(() =>
        removeModule(
          app.config,
          module,
          version,
          onData,
          onErr,
          onClose,
          pluginId,
          deleteData
        )
      )
    } else if (sideload) {
      // On record before npm runs: the server may stop before npm reports
      try {
        sideloader.begin(module, sideload.record)
      } catch (err) {
        onErr(`Unable to record the side-load: ${err.message}`)
        onClose(-1)
        return
      }
      installArchive(
        app.config,
        `${SIDELOAD_DIR}/${sideload.record.file}`,
        onData,
        onErr,
        onClose
      )
    } else {
      installModule(app.config, module, version, onData, onErr, onClose)
    }
  }

  function finishSideload(name, record, isRemove, code) {
    try {
      if (isRemove) {
        // The dependency is dropped even when npm remove fails
        if (!sideloader.dependencies()[name]) sideloader.remove(name)
      } else if (code === 0) {
        sideloader.commit(name, record)
      } else {
        sideloader.discard(name, record.file)
      }
    } catch (err) {
      // The queue must go on whatever happens to the record
      console.error(`Unable to record side-load of ${name}: ${err.message}`)
    }
  }
}
