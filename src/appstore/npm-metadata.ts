/*
 * Copyright 2026 Signal K contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 */

import fs from 'fs'
import path from 'path'
import { createDebug } from '../debug'
import { readJsonFile, writeFileAtomic } from './fs-async'
import { safeName } from './safe-name'

const debug = createDebug('signalk-server:appstore:npm-metadata')

const FETCH_TIMEOUT_MS = 15_000
const CACHE_TTL_MS = 6 * 60 * 60 * 1000 // 6h — matches the plugin detail TTL

// npm's /-/v1/search endpoint strips the signalk.* key from each search hit,
// so plugins discovered via findModulesWithKeyword don't have appIcon,
// screenshots, requires, recommends, or the author-declared displayName on
// their ModuleInfo. The per-version endpoint at
//   https://registry.npmjs.org/<pkg>/<version>
// returns the full package.json including the signalk key. Fetching it per
// plugin would blow up the list endpoint (400+ plugins × 1 request), but
// it's cheap on the detail endpoint which only loads one plugin at a time.
//
// We cache responses to $configPath/appstore-cache/npm-metadata/<safeName>.json
// with a 6h TTL so repeat hits on the same plugin detail page don't re-fetch.

export interface NpmPackageMetadata {
  name: string
  version: string
  signalk?: {
    displayName?: string
    appIcon?: string
    screenshots?: unknown
    deprecated?: boolean
    requires?: unknown
    recommends?: unknown
  }
  repository?: string | { type?: string; url?: string }
  readme?: string
  [key: string]: unknown
}

interface CachedEntry {
  writtenAt: number
  payload: NpmPackageMetadata
}

export interface NpmMetadataClient {
  get(name: string, version: string): Promise<NpmPackageMetadata | undefined>
  invalidate(): Promise<void>
}

// 'gone' = the registry definitively says the package/version is not
// there (4xx). undefined = transient failure (network, 5xx) — only the
// transient case should fall back to stale disk data, otherwise we'd
// keep showing removed packages indefinitely.
type FetchResult = NpmPackageMetadata | 'gone' | undefined

async function fetchPackageMetadata(
  name: string,
  version: string
): Promise<FetchResult> {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name).replace(
    '%40',
    '@'
  )}/${encodeURIComponent(version)}`
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    })
    if (!res.ok) {
      debug.enabled && debug('GET %s returned %d', url, res.status)
      // Only treat true not-found / forbidden / gone as definitive. 429
      // (rate-limited) is transient and must keep the stale-on-disk
      // fallback path open so a throttled npm response doesn't blow away
      // hours of cached metadata.
      if (res.status === 404 || res.status === 403 || res.status === 410) {
        return 'gone'
      }
      return undefined
    }
    return (await res.json()) as NpmPackageMetadata
  } catch (err) {
    debug.enabled && debug('GET %s failed: %O', url, err)
    return undefined
  }
}

export function createNpmMetadataClient(cacheDir: string): NpmMetadataClient {
  const dir = path.join(cacheDir, 'npm-metadata')

  // Bumped by invalidate(): a read or fetch that a refresh overtook is
  // stale and must not be served or written back.
  let generation = 0

  function fileFor(name: string, version: string): string {
    return path.join(dir, `${safeName(name)}@${version}.json`)
  }

  async function readDiskRaw(
    name: string,
    version: string
  ): Promise<CachedEntry | undefined> {
    try {
      return await readJsonFile<CachedEntry>(fileFor(name, version))
    } catch (err) {
      debug.enabled && debug('readDisk failed: %O', err)
      return undefined
    }
  }

  async function readDisk(
    name: string,
    version: string
  ): Promise<CachedEntry | undefined> {
    const entry = await readDiskRaw(name, version)
    if (!entry) return undefined
    if (Date.now() - entry.writtenAt > CACHE_TTL_MS) return undefined
    return entry
  }

  async function writeDisk(
    name: string,
    version: string,
    payload: NpmPackageMetadata
  ) {
    try {
      await writeFileAtomic(
        fileFor(name, version),
        JSON.stringify({
          writtenAt: Date.now(),
          payload
        } satisfies CachedEntry)
      )
    } catch (err) {
      debug.enabled && debug('writeDisk failed: %O', err)
    }
  }

  return {
    async get(name, version) {
      const readIn = generation
      const disk = await readDisk(name, version)
      if (disk && readIn === generation) return disk.payload
      const fetchedIn = generation
      const fresh = await fetchPackageMetadata(name, version)
      if (fresh === 'gone') {
        // Registry definitively says this version isn't there. Don't
        // serve stale data — keeping a removed package's screenshots
        // and dependencies visible would mislead users.
        return undefined
      }
      if (fresh) {
        if (fetchedIn === generation) await writeDisk(name, version, fresh)
        return fresh
      }
      // Transient failure (network, 5xx). A stale cache entry is
      // strictly more useful than nothing — the alternative is the
      // page degrading to "no signalk metadata" until npm comes back.
      const staleIn = generation
      const stale = await readDiskRaw(name, version)
      return staleIn === generation ? stale?.payload : undefined
    },
    async invalidate() {
      generation++
      try {
        await fs.promises.rm(dir, { recursive: true, force: true })
      } catch (err) {
        debug.enabled && debug('invalidate failed: %O', err)
      }
    }
  }
}
