/** Decides what may be side-loaded; the App Store runs the install. */
import fs from 'fs'
import path from 'path'
import semver from 'semver'
import { createDebug } from '../debug'
import { Release, SourceRef, sources } from './sources'
import { SideloadRecord, createSideloadStore } from './store'
import { SideloadManifest, readManifest } from './tarball'

export { parseSourceRef } from './sources'
export type { SourceRef } from './sources'
export { SIDELOAD_DIR } from './store'
export type { SideloadRecord } from './store'
export type { SideloadManifest } from './tarball'

const debug = createDebug('signalk-server:sideload')

export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

/** A downloaded and validated archive that is waiting to be installed */
export interface StagedPackage {
  manifest: SideloadManifest
  record: SideloadRecord
}

export class SideloadError extends Error {
  constructor(
    message: string,
    readonly status: number = 400
  ) {
    super(message)
  }
}

interface ServerPackage {
  name: string
  appPath: string
  configPath: string
}

function bundledPackageNames({ name, appPath }: ServerPackage): Set<string> {
  const { dependencies = {}, optionalDependencies = {} } = JSON.parse(
    fs.readFileSync(path.join(appPath, 'package.json'), 'utf8')
  )
  return new Set([
    name,
    ...Object.keys(dependencies),
    ...Object.keys(optionalDependencies)
  ])
}

export function createSideloader(server: ServerPackage) {
  const store = createSideloadStore(server.configPath)

  const download = (source: SourceRef, release: Release) =>
    sources[source.type].download(release)

  const isFromSource = (name: string, source: SourceRef) => {
    const current = store.installed().get(name)
    return (
      current?.source.type === source.type &&
      current.source.repo.toLowerCase() === source.repo.toLowerCase()
    )
  }

  // npm link leaves no dependency behind, only the directory
  const isPresent = (name: string) =>
    !!store.dependencies()[name] ||
    fs.existsSync(path.join(server.configPath, 'node_modules', name))

  async function checkForUpdate(name: string, record: SideloadRecord) {
    const release = await sources[record.source.type].latestRelease(
      record.source
    )
    if (release.assetId === record.assetId) {
      store.setLatest(name, undefined)
      return false
    }
    if (release.assetId === record.latest?.assetId) {
      return false
    }
    const data = await download(record.source, release)
    let version = record.version
    try {
      const manifest = await readManifest(data)
      if (manifest.name !== name) {
        throw new Error(`it contains ${manifest.name}`)
      }
      version = manifest.version
    } catch (err) {
      // Remembered below, so that a bad release is downloaded only once
      console.warn(
        `Ignoring the latest release of ${record.source.repo}: ${(err as Error).message}`
      )
    }
    store.setLatest(name, { assetId: release.assetId, version })
    return semver.gt(version, record.version)
  }

  async function checkAll() {
    let found = false
    for (const [name, record] of store.installed()) {
      try {
        found = (await checkForUpdate(name, record)) || found
      } catch (err) {
        console.warn(
          `Unable to check ${record.source.repo} for an update of ${name}: ${(err as Error).message}`
        )
      }
    }
    debug.enabled && debug('update check done, new version: %s', found)
    return found
  }

  let checking: Promise<boolean> | undefined

  return {
    ...store,

    /** `expectedName` is set for updates */
    async stage(
      source: SourceRef,
      expectedName?: string
    ): Promise<StagedPackage> {
      const release = await sources[source.type].latestRelease(source)
      const data = await download(source, release)
      const manifest = await readManifest(data)
      const { name, version } = manifest
      if (expectedName && name !== expectedName) {
        throw new SideloadError(
          `The release contains ${name} instead of ${expectedName}`
        )
      }
      if (bundledPackageNames(server).has(name)) {
        throw new SideloadError(
          `${name} is part of the server and cannot be replaced`,
          403
        )
      }
      if (isPresent(name) && !isFromSource(name, source)) {
        throw new SideloadError(
          `${name} is already installed from somewhere else, remove it first`,
          409
        )
      }
      const file = await store.saveArchive(name, version, data)
      return {
        manifest,
        record: { source, version, file, assetId: release.assetId }
      }
    },

    /** Returns true when a newer version than the known one turned up */
    checkForUpdates(): Promise<boolean> {
      checking ??= checkAll().finally(() => {
        checking = undefined
      })
      return checking
    }
  }
}

export type Sideloader = ReturnType<typeof createSideloader>
