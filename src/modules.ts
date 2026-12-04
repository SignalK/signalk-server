/* eslint-disable @typescript-eslint/no-explicit-any */
/*
 * Copyright 2017 Teppo Kurki <teppo.kurki@iki.fi>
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

import { spawn } from 'child_process'
import fs from 'fs'
import path from 'path'
import semver, { SemVer } from 'semver'
import { atomicWriteFileSync } from './atomicWrite'
import { Config } from './config/config'
import { createDebug } from './debug'
import { pluginConfigPath, pluginDataDir } from './plugin-paths'
const debug = createDebug('signalk:modules')
const npmDebug = createDebug('signalk:modules:npm')

interface ModuleData {
  module: string
  metadata: object
  location: string
}

export interface NpmDistTags {
  latest: string
  [prerelease: string]: string
}

export interface WasmCapabilities {
  network?: boolean
  storage?: 'vfs-only' | 'none'
  dataRead?: boolean
  dataWrite?: boolean
  serialPorts?: boolean
  putHandlers?: boolean
  httpEndpoints?: boolean
  resourceProvider?: boolean
  weatherProvider?: boolean
  radarProvider?: boolean
  rawSockets?: boolean
  bluetooth?: boolean
}

export interface NpmPackageData {
  name: string
  version: string
  date: string
  keywords: string[]
  description?: string
  // WASM plugin fields
  wasmManifest?: string // Path to WASM binary (e.g., "build/plugin.wasm")
  wasmCapabilities?: WasmCapabilities
  signalk?: {
    displayName?: string
  }
}

interface NpmSearchResponse {
  total: number
  objects: NpmModuleData[]
}

interface NpmModuleData {
  package: NpmPackageData
}

export interface Package {
  name: string
  publisher?: {
    username: string
  }
  maintainers?: Array<{ username?: string; email?: string }>
  author?: string | { name?: string; email?: string; url?: string }
  dependencies: { [key: string]: any }
  version: string
  description: string
  license: string
}

function findModulesInDir(dir: string, keyword: string): ModuleData[] {
  // If no directory by name return empty array.
  if (!fs.existsSync(dir)) {
    return []
  }
  debug('findModulesInDir: ' + dir)
  return fs
    .readdirSync(dir)
    .filter((name) => !name.startsWith('.'))
    .reduce<ModuleData[]>((result, filename) => {
      if (filename.indexOf('@') === 0) {
        return result.concat(
          findModulesInDir(dir + filename + '/', keyword).map((entry) => {
            return {
              module: entry.module,
              metadata: entry.metadata,
              location: dir
            }
          })
        )
      } else {
        let metadata
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          metadata = require(path.join(dir, filename, 'package.json'))
        } catch (err) {
          debug(err)
        }
        if (
          metadata &&
          metadata.keywords &&
          metadata.keywords.includes(keyword)
        ) {
          result.push({
            module: metadata.name,
            metadata,
            location: dir
          })
        }
      }
      return result
    }, [])
}

// Extract unique directory paths from app object.
export function getModulePaths(config: Config) {
  // appPath is the app working directory.
  const { appPath, configPath } = config
  return (appPath === configPath ? [appPath] : [configPath, appPath]).map(
    (pathOption) => path.join(pathOption, 'node_modules/')
  )
}

/**
 * The node_modules directory the server is installed in, when it is
 * installed as a dependency, where npm hoists the packages it bundles.
 */
export function getNodeModulesNextToApp(appPath: string): string | undefined {
  // pnpm links the server into node_modules; its dependencies are next to
  // the real directory, not next to the link.
  const parent = path.dirname(fs.realpathSync(path.resolve(appPath)))
  return path.basename(parent) === 'node_modules'
    ? path.join(parent, '/')
    : undefined
}

/**
 * A package next to the server may be another version than the server
 * declares, installed by something else when npm skipped the server's own
 * copy, as with `--omit=optional`. A range that is not semver (a tarball or
 * git URL) cannot be checked and is accepted. Prereleases are accepted, so a
 * beta of a bundled webapp still loads.
 */
function satisfiesDeclaredRange(version: unknown, range: string) {
  if (semver.validRange(range) === null) {
    return true
  }
  return (
    typeof version === 'string' &&
    semver.satisfies(version, range, { includePrerelease: true })
  )
}

/**
 * Finds the plugins the server bundles when npm hoisted them next to it.
 *
 * Installed as a dependency itself, as the Docker image installs it with
 * `npm install signalk-server`, the server has its dependencies hoisted next
 * to it, so the plugins it bundles are not in appPath's node_modules. Only
 * the server's own dependencies are looked up there: for a global install
 * that directory is the global node_modules.
 */
function findBundledModulesNextToApp(
  appPath: string,
  keyword: string
): ModuleData[] {
  const location = getNodeModulesNextToApp(appPath)
  if (!location) {
    return []
  }
  const { dependencies = {}, optionalDependencies = {} } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(path.resolve(appPath, 'package.json'))
  const dependencyRanges: Record<string, string> = {
    ...dependencies,
    ...optionalDependencies
  }
  return Object.entries(dependencyRanges).flatMap(([name, range]) => {
    let metadata
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      metadata = require(path.join(location, name, 'package.json'))
    } catch (err) {
      // Also missing when npm nested the dependency in appPath's
      // node_modules, or an optional one was not installed.
      debug(err)
      return []
    }
    return Array.isArray(metadata?.keywords) &&
      metadata.keywords.includes(keyword) &&
      satisfiesDeclaredRange(metadata.version, range)
      ? [{ module: metadata.name, metadata, location }]
      : []
  })
}

const getModuleSortName = (x: ModuleData) =>
  (x.module || '').replace('@signalk', ' ')

// Sort handler that puts strings with '@signalk' first.
const priorityPrefix = (a: ModuleData, b: ModuleData) =>
  getModuleSortName(a).localeCompare(getModuleSortName(b))

function newerModule(a: ModuleData, b: ModuleData) {
  const versionA = (a.metadata as Package).version
  const versionB = (b.metadata as Package).version
  if (semver.valid(versionA) && semver.valid(versionB)) {
    return semver.gt(versionB, versionA) ? b : a
  }
  return a
}

// Searches for installed modules that contain `keyword`.
// A module can be installed both in the config directory (by the appstore)
// and in the app directory or next to it (shipped with the server). Use the newest
// version; when the versions are the same or can't be compared, the copy
// in the config directory wins, as it comes first.
export function modulesWithKeyword(config: Config, keyword: string) {
  const modules = new Map<string, ModuleData>()
  const found = [
    ...getModulePaths(config).map((pathOption) =>
      findModulesInDir(pathOption, keyword)
    ),
    findBundledModulesNextToApp(config.appPath, keyword)
  ]
  found.forEach((moduleList) => {
    moduleList.forEach((moduleData) => {
      const other = modules.get(moduleData.module)
      modules.set(
        moduleData.module,
        other ? newerModule(other, moduleData) : moduleData
      )
    })
  })
  return Array.from(modules.values()).sort(priorityPrefix)
}
function installModule(
  config: Config,
  name: string,
  version: string,
  onData: () => any,
  onErr: (err: Error) => any,
  onClose: (code: number) => any
) {
  runNpm(config, name, version, 'install', onData, onErr, onClose)
}

// Bounds how long a plugin's stop() may hold up its removal: installs and
// removals run one at a time, so a stop() that never settles would hold up
// every one queued behind it.
const STOP_BEFORE_REMOVE_TIMEOUT_MS = 10 * 1000

// npm removes a plugin's package but not its running instance, which keeps
// going until the next restart, so stop it while its code is still loaded
// and can release what it holds (containers, sockets, timers). Never
// rejects: a failed or overdue stop() is logged and the removal goes ahead.
export async function stopBeforeRemove(
  stopPlugin: (id: string) => Promise<void>,
  pluginId: string | undefined,
  timeoutMs: number = STOP_BEFORE_REMOVE_TIMEOUT_MS
): Promise<void> {
  if (!pluginId) {
    return
  }
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.error(
        `${pluginId}: stop() did not finish within ${timeoutMs}ms, removing anyway`
      )
      resolve()
    }, timeoutMs)
  })
  const stopped = Promise.resolve()
    .then(() => stopPlugin(pluginId))
    .catch((err: unknown) => {
      console.error(`${pluginId}: stop() failed before removal:`, err)
    })
  try {
    await Promise.race([stopped, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function removeModule(
  config: Config,
  name: string,
  version: any,
  onData: () => any,
  onErr: (err: Error) => any,
  onClose: (code: number) => any,
  pluginId?: string,
  deleteData: boolean = false
) {
  runNpm(config, name, null, 'remove', onData, onErr, (code: number) => {
    cleanupAfterRemove(config.configPath, name, pluginId, deleteData)
    onClose(code)
  })
}

function cleanupAfterRemove(
  configPath: string,
  packageName: string,
  pluginId?: string,
  deleteData: boolean = false
) {
  const moduleDir = path.join(configPath, 'node_modules', packageName)
  if (fs.existsSync(moduleDir)) {
    console.warn(
      `${packageName}: directory still exists after npm remove, cleaning up`
    )
    try {
      fs.rmSync(moduleDir, { recursive: true, force: true })
    } catch (e: any) {
      console.error(`Failed to remove ${moduleDir}: ${e.message}`)
    }
  }

  const resolvedDir = path.resolve(moduleDir)
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(resolvedDir)) {
      delete require.cache[key]
    }
  }

  const packageJsonPath = path.join(configPath, 'package.json')
  if (fs.existsSync(packageJsonPath)) {
    try {
      const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'))
      if (packageJson.dependencies && packageJson.dependencies[packageName]) {
        delete packageJson.dependencies[packageName]
        atomicWriteFileSync(
          packageJsonPath,
          JSON.stringify(packageJson, null, 2) + '\n'
        )
        console.warn(`${packageName}: removed from settings package.json`)
      }
    } catch (e: any) {
      console.error(`Failed to update settings package.json: ${e.message}`)
    }
  }

  if (pluginId && deleteData) {
    const configFile = pluginConfigPath(configPath, pluginId)
    if (fs.existsSync(configFile)) {
      try {
        fs.unlinkSync(configFile)
      } catch (e: any) {
        console.error(`Failed to remove ${configFile}: ${e.message}`)
      }
    }
    const dataDir = pluginDataDir(configPath, pluginId)
    if (fs.existsSync(dataDir)) {
      try {
        fs.rmSync(dataDir, { recursive: true, force: true })
      } catch (e: any) {
        console.error(`Failed to remove ${dataDir}: ${e.message}`)
      }
    }
  }
}

async function getPluginDataSize(
  configPath: string,
  pluginId: string
): Promise<{ totalBytes: number; fileCount: number; hasData: boolean }> {
  let totalBytes = 0
  let fileCount = 0

  const configFile = pluginConfigPath(configPath, pluginId)
  try {
    const stats = await fs.promises.lstat(configFile)
    if (stats.isFile()) {
      totalBytes += stats.size
      fileCount++
    }
  } catch {
    // file does not exist or inaccessible
  }

  const dataDir = pluginDataDir(configPath, pluginId)
  try {
    const dirStats = await fs.promises.lstat(dataDir)
    if (dirStats.isDirectory()) {
      const { default: getFolderSize } = await import('get-folder-size')
      totalBytes += await getFolderSize.loose(dataDir)

      async function countFiles(d: string): Promise<number> {
        let entries: string[]
        try {
          entries = await fs.promises.readdir(d)
        } catch {
          return 0
        }
        let count = 0
        for (const entry of entries) {
          try {
            const stats = await fs.promises.lstat(path.join(d, entry))
            if (stats.isFile()) {
              count++
            } else if (stats.isDirectory()) {
              count += await countFiles(path.join(d, entry))
            }
          } catch {
            // entry removed or inaccessible between readdir and lstat
          }
        }
        return count
      }

      fileCount += await countFiles(dataDir)
    }
  } catch {
    // directory does not exist or inaccessible
  }

  return { totalBytes, fileCount, hasData: totalBytes > 0 }
}

export function restoreModules(
  config: Config,
  onData: (output: any) => void,
  onErr: (err: Error) => void,
  onClose: (code: number) => any
) {
  runNpm(config, null, null, 'remove', onData, onErr, onClose)
}

// An npm package name: an optional scope and URL-safe lowercase characters.
// Anything else (a path, URL or git spec) would make npm install from
// outside the registry.
const PACKAGE_NAME_PATTERN =
  /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

export function runNpm(
  config: Config,
  name: any,
  version: string | null,
  command: string,
  onData: (output: any) => any,
  onErr: (err: Error) => any,
  onClose: (code: number) => any
) {
  if (name && !PACKAGE_NAME_PATTERN.test(name)) {
    onErr(new Error('Invalid package name: ' + name))
    onClose(-1)
    return
  }
  if (version && version !== '' && !semver.valid(version)) {
    onErr(new Error('Invalid version: ' + version))
    onClose(-1)
    return
  }
  let npm

  const opts: { cwd?: string; shell?: boolean } = {}
  let packageString

  if (process.platform === 'win32') {
    opts['shell'] = true
  }

  if (name) {
    packageString = version ? `${name}@${version}` : name
  } else {
    packageString = ''
  }

  debug(`${command}: ${packageString}`)

  // npm 12 blocks dependency install scripts unless allowlisted. The server
  // depends on @canboat/canboatjs, which builds its native SocketCAN addon from
  // an install script; without this the CAN interface disappears after a global
  // self-update. Older npm ignores the flag with a warning.
  const npmArgs = isTheServerModule(name, config)
    ? command === 'install' || command === 'update'
      ? [command, '-g', '--allow-scripts=@canboat/canboatjs']
      : [command, '-g']
    : ['--save', '--ignore-scripts', command]

  // npm allows a name to start with a hyphen, so the package follows -- to
  // keep npm from ever reading it as an option
  if (packageString) {
    npmArgs.push('--', packageString)
  }

  if (isTheServerModule(name, config)) {
    if (process.platform === 'win32') {
      npm = spawn('npm.cmd', npmArgs, opts)
    } else {
      npm = spawn('sudo', ['npm', ...npmArgs], opts)
    }
  } else {
    opts.cwd = config.configPath

    if (process.platform === 'win32') {
      npm = spawn('npm.cmd', npmArgs, opts)
    } else {
      npm = spawn('npm', npmArgs, opts)
    }
  }

  npm.stdout.on('data', onData)
  npm.stderr.on('data', onErr)
  npm.on('close', onClose)
  npm.on('error', (err: Error) => {
    onErr(err)
    onClose(-1)
  })
}

// Installs @signalk/server-dependencies at the server's version in the config
// directory. Saved exact, so a later plugin install keeps it there; npm then
// moves every copy of its libraries that plugins share along with it.
export function installServerDependencies(
  config: Config,
  version: string,
  onData: (output: any) => any,
  onErr: (err: Error) => any,
  onClose: (code: number) => any
) {
  if (!semver.valid(version)) {
    onErr(new Error('Invalid version: ' + version))
    onClose(-1)
    return
  }
  const opts = {
    cwd: config.configPath,
    shell: process.platform === 'win32'
  }
  // A failed spawn emits both 'error' and 'close'; the caller advances the
  // install queue on completion, so it must complete only once.
  let completed = false
  const complete = (code: number) => {
    if (!completed) {
      completed = true
      onClose(code)
    }
  }
  const npm = spawn(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    [
      'install',
      '--save',
      '--save-exact',
      '--ignore-scripts',
      '--',
      `@signalk/server-dependencies@${version}`
    ],
    opts
  )
  npm.stdout.on('data', onData)
  npm.stderr.on('data', onErr)
  npm.on('close', complete)
  npm.on('error', (err: Error) => {
    onErr(err)
    complete(-1)
  })
}

function isTheServerModule(moduleName: string, config: Config) {
  return moduleName === config.name
}

const modulesByKeyword: Record<
  string,
  { time: number; packages: NpmModuleData[] }
> = {}

// Coalesces concurrent searches for the same keyword so parallel
// /appstore/available requests share one npm search instead of each
// paging through the registry on their own.
const searchInFlight: Map<string, Promise<NpmModuleData[]>> = new Map()

// Bumped by resetModuleCaches so a request that was already in flight
// cannot commit its result into the caches the reset emptied.
let cacheGeneration = 0

// Both caches above are module scope with a 60s TTL, which is what a running
// server wants. A test process runs many servers in sequence, so a suite that
// stubs the npm registry still reads whatever an earlier suite cached —
// stubbing replaces the transport, not the cached result. Reset between test
// servers, the same way requestResponse.resetRequests() is.
export function resetModuleCaches() {
  // A search or dist-tag fetch started before this call still resolves
  // afterwards — the appstore's background refresh is fire-and-forget and
  // outlives the server that scheduled it — and would write its result
  // into the caches this reset just emptied. Bump the generation so those
  // late writes are discarded instead.
  cacheGeneration++
  for (const keyword of Object.keys(modulesByKeyword)) {
    delete modulesByKeyword[keyword]
  }
  searchInFlight.clear()
  distTagsCache = { time: 0, data: {} }
}

async function findModulesWithKeyword(
  keyword: string
): Promise<NpmModuleData[]> {
  const generation = cacheGeneration
  if (
    modulesByKeyword[keyword] &&
    Date.now() - modulesByKeyword[keyword].time < 60 * 1000
  ) {
    return modulesByKeyword[keyword].packages
  }

  const existing = searchInFlight.get(keyword)
  if (existing) {
    return existing
  }

  const search = (async () => {
    const moduleData = await searchByKeyword(keyword)
    npmDebug.enabled &&
      npmDebug(
        `npm search returned ${moduleData.length} modules with keyword ${keyword}`
      )

    // Map, not a plain object: package names like 'constructor' would
    // collide with Object.prototype keys
    const result = moduleData.reduce(
      (acc: Map<string, NpmModuleData>, module: NpmModuleData) => {
        const name = module.package.name
        const current = acc.get(name)
        if (
          !current ||
          semver.gt(module.package.version, current.package.version)
        ) {
          acc.set(name, module)
        }
        return acc
      },
      new Map<string, NpmModuleData>()
    )

    const packages = [...result.values()]
    if (generation === cacheGeneration) {
      modulesByKeyword[keyword] = { time: Date.now(), packages }
    }
    return packages
  })()
  searchInFlight.set(keyword, search)
  try {
    return await search
  } finally {
    // Only drop our own entry: a reset may have cleared the map and a
    // newer search may already have registered under this keyword.
    if (searchInFlight.get(keyword) === search) {
      searchInFlight.delete(keyword)
    }
  }
}

const NPM_SEARCH_TIMEOUT_MS = 60_000
const NPM_DIST_TAGS_TIMEOUT_MS = 20_000
const NPM_SEARCH_MAX_PAGES = 20

async function searchByKeyword(keyword: string): Promise<NpmModuleData[]> {
  let fetchedCount = 0
  let toFetchCount = 1
  let pageCount = 0
  let moduleData: NpmModuleData[] = []

  while (fetchedCount < toFetchCount && pageCount < NPM_SEARCH_MAX_PAGES) {
    pageCount++
    npmDebug(`searching ${keyword} from ${fetchedCount + 1} of ${toFetchCount}`)
    const res = await fetch(
      `https://registry.npmjs.org/-/v1/search?size=250&from=${
        fetchedCount > 0 ? fetchedCount : 0
      }&text=keywords:${keyword}`,
      { signal: AbortSignal.timeout(NPM_SEARCH_TIMEOUT_MS) }
    )
    if (!res.ok) {
      npmDebug(`npm search failed with status ${res.status}: ${res.statusText}`)
      break
    }
    const parsed = (await res.json()) as NpmSearchResponse

    if (!Array.isArray(parsed?.objects) || parsed.objects.length === 0) {
      // npm's total is an estimate that can exceed what the search
      // actually delivers; treat an empty (or malformed) page as the
      // end instead of retrying the same offset forever
      npmDebug.enabled &&
        npmDebug(
          `npm search for ${keyword} ended early at ${fetchedCount} of ${toFetchCount}`
        )
      break
    }

    moduleData = moduleData.concat(
      parsed.objects.filter(
        (entry) =>
          typeof entry?.package?.name === 'string' &&
          semver.valid(entry.package.version) !== null
      )
    )
    fetchedCount += parsed.objects.length
    toFetchCount = parsed.total
  }

  return moduleData
}

let distTagsCache: { time: number; data: Record<string, NpmDistTags> } = {
  time: 0,
  data: {}
}

async function fetchDistTagsForPackages(
  packageNames: string[]
): Promise<Record<string, NpmDistTags>> {
  const generation = cacheGeneration
  if (Date.now() - distTagsCache.time < 60 * 1000) {
    return distTagsCache.data
  }

  const result: Record<string, NpmDistTags> = {}
  const CONCURRENCY = 10
  let i = 0

  while (i < packageNames.length) {
    const batch = packageNames.slice(i, i + CONCURRENCY)
    const settled = await Promise.allSettled(
      batch.map(async (name) => {
        const res = await fetch(
          `https://registry.npmjs.org/-/package/${name}/dist-tags`,
          { signal: AbortSignal.timeout(NPM_DIST_TAGS_TIMEOUT_MS) }
        )
        if (!res.ok) return null
        const tags = (await res.json()) as NpmDistTags
        return { name, tags }
      })
    )
    for (const entry of settled) {
      if (entry.status === 'fulfilled' && entry.value) {
        result[entry.value.name] = entry.value.tags
      }
    }
    i += CONCURRENCY
  }

  if (generation === cacheGeneration) {
    distTagsCache = { time: Date.now(), data: result }
  }
  return result
}

/**
 * The dist-tags of the last completed fetchDistTagsForPackages sweep,
 * without waiting for a new one.
 */
function cachedDistTags(): Record<string, NpmDistTags> {
  return distTagsCache.data
}

function doFetchDistTags() {
  return fetch(
    'https://registry.npmjs.org/-/package/signalk-server/dist-tags',
    {
      signal: AbortSignal.timeout(NPM_DIST_TAGS_TIMEOUT_MS)
    }
  )
}

async function getLatestServerVersion(
  currentVersion: string,
  distTags = doFetchDistTags
): Promise<string> {
  const res = await distTags()
  if (!res.ok) {
    throw new Error(
      `Failed to fetch dist-tags: ${res.status} ${res.statusText}`
    )
  }
  const versions = (await res.json()) as NpmDistTags

  const prereleaseData = semver.prerelease(currentVersion)
  if (prereleaseData) {
    if (semver.satisfies(versions.latest, `>${currentVersion}`)) {
      return versions.latest
    } else {
      return versions[prereleaseData[0]]
    }
  } else {
    return versions.latest
  }
}

export function checkForNewServerVersion(
  currentVersion: string,
  serverUpgradeIsAvailable: (
    errMessage: string | void,
    version?: string
  ) => any,
  getLatestServerVersionP: (
    version: string
  ) => Promise<string> = getLatestServerVersion
) {
  getLatestServerVersionP(currentVersion)
    .then((version: string) => {
      if (semver.satisfies(new SemVer(version), `>${currentVersion}`)) {
        serverUpgradeIsAvailable(undefined, version)
      }
    })
    .catch((err: any) => {
      serverUpgradeIsAvailable(`unable to check for new server version: ${err}`)
    })
}

export function getAuthor(thePackage: Package): string {
  // Only use package.json's author field. npm maintainers and publisher
  // are publish-access identities (and OIDC sets publisher to "GitHub
  // Actions"), so falling back to them surfaces whoever happens to hold
  // publish rights as the "author" — not who wrote the package.
  const authorField = thePackage.author
  if (typeof authorField === 'string') return authorField
  return authorField?.name ?? ''
}

export function getKeywords(thePackage: NpmPackageData): string[] {
  const keywords = thePackage.keywords
  debug('%s keywords: %j', thePackage.name, keywords)
  return keywords
}

export async function importOrRequire(moduleDir: string) {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(moduleDir)

    // Starting with version 20.19.0 and 22 Node will load ESM modules with require
    // https://nodejs.org/en/blog/release/v20.19.0
    return mod.default ?? mod
  } catch (err) {
    debug(`Failed to require("${moduleDir}") module, trying import()`)

    // `import()` only works with file paths or npm module names. It can't
    // directly load a path to a directory. One solution would be to refactor
    // module loading to update `NODE_PATH` with plugin directories, and
    // then import/require them here using just their module name (e.g.
    // `import("@signalk/plugin-name")`), which would allow NodeJS to resolve
    // and load the module. This would be a little more extensive refactoring
    // that may be worth while once the whole project is entirely using ESM.
    // For now, this `esm-resolve` package work

    const { buildResolver } = await import('esm-resolve')
    const resolver = buildResolver(moduleDir, {
      isDir: true,
      resolveToAbsolute: true
    })
    const modulePath = resolver('.')

    if (modulePath) {
      const module = await import(modulePath)
      return module.default
    } else {
      // Could not resolve, throw the original error.
      throw err
    }
  }
}

module.exports = {
  modulesWithKeyword,
  installModule,
  removeModule,
  stopBeforeRemove,
  isTheServerModule,
  findModulesWithKeyword,
  fetchDistTagsForPackages,
  cachedDistTags,
  getLatestServerVersion,
  checkForNewServerVersion,
  getAuthor,
  getKeywords,
  getModulePaths,
  getNodeModulesNextToApp,
  restoreModules,
  importOrRequire,
  runNpm,
  installServerDependencies,
  getPluginDataSize,
  resetModuleCaches
}
