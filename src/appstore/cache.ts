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
import { PluginDetailPayload } from './types'

const debug = createDebug('signalk-server:appstore:cache')

const LIST_TTL_MS = 60 * 60 * 1000 // 1 hour
const DETAIL_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours

interface CachedList<T> {
  writtenAt: number
  payload: T
}

interface CachedDetail {
  writtenAt: number
  installed: boolean
  payload: PluginDetailPayload
}

export interface AppStoreCache {
  readList<T>(): Promise<CachedList<T> | undefined>
  readListIgnoringTtl<T>(): Promise<CachedList<T> | undefined>
  writeList<T>(payload: T): Promise<void>
  readPluginDetail(name: string): Promise<CachedDetail | undefined>
  writePluginDetail(
    detail: PluginDetailPayload,
    installed: boolean
  ): Promise<void>
  invalidateList(): Promise<void>
  invalidatePluginDetail(name: string): Promise<void>
  invalidateAllPluginDetail(): Promise<void>
  cacheRoot(): string
}

interface ChangeQueues {
  list: Promise<void>
  detail: Promise<void>
}

// One set of queues per cache directory: a reload replaces the App Store, and
// with it its cache, while an install of the previous App Store still runs, so
// its eviction must also come after writes the new one has queued.
const changeQueuesByRoot = new Map<string, ChangeQueues>()

function changeQueuesFor(root: string): ChangeQueues {
  let queues = changeQueuesByRoot.get(root)
  if (!queues) {
    queues = { list: Promise.resolve(), detail: Promise.resolve() }
    changeQueuesByRoot.set(root, queues)
  }
  return queues
}

export function createCache(configPath: string): AppStoreCache {
  const root = path.join(configPath, 'appstore-cache')
  const listFile = path.join(root, 'list.json')
  const pluginsDir = path.join(root, 'plugins')

  const changes = changeQueuesFor(root)
  // List writes and invalidations run one after another in call order, so
  // a slow write can neither bring back an invalidated list nor replace a
  // newer one.
  function queueListChange(change: () => Promise<void>): Promise<void> {
    changes.list = changes.list.then(change)
    return changes.list
  }
  // The same for plugin details, so an invalidation is not undone by a
  // write that started before it.
  function queueDetailChange(change: () => Promise<void>): Promise<void> {
    changes.detail = changes.detail.then(change)
    return changes.detail
  }

  function detailFile(name: string): string {
    return path.join(pluginsDir, safeName(name), 'detail.json')
  }

  function isFresh(writtenAt: number, ttl: number, installed = false): boolean {
    // Cached detail for an installed plugin is treated as fresh
    // indefinitely. The on-disk plugin tarball is the source of truth
    // for installed plugins (we render its README/CHANGELOG locally),
    // so the cache only ages out when the plugin is uninstalled or
    // the user clicks Refresh. This also keeps the detail tab usable
    // offline — npm being unreachable doesn't blank the cached
    // README/Changelog/Indicators for plugins the user already runs.
    if (installed) return true
    return Date.now() - writtenAt < ttl
  }

  async function readListRaw<T>(): Promise<CachedList<T> | undefined> {
    try {
      return await readJsonFile<CachedList<T>>(listFile)
    } catch (err) {
      debug.enabled && debug('readList failed: %O', err)
      return undefined
    }
  }

  async function remove(target: string, what: string) {
    try {
      await fs.promises.rm(target, { recursive: true, force: true })
    } catch (err) {
      debug.enabled && debug('%s failed: %O', what, err)
    }
  }

  return {
    async readList<T>() {
      const parsed = await readListRaw<T>()
      if (!parsed) return undefined
      if (!isFresh(parsed.writtenAt, LIST_TTL_MS)) return undefined
      return parsed
    },

    // Bypass the TTL — offline.ts uses this when the live store is
    // unreachable so we can still serve a stale snapshot rather than
    // empty results.
    readListIgnoringTtl<T>() {
      return readListRaw<T>()
    },

    writeList<T>(payload: T) {
      const record: CachedList<T> = { writtenAt: Date.now(), payload }
      return queueListChange(async () => {
        try {
          await writeFileAtomic(listFile, JSON.stringify(record))
        } catch (err) {
          debug.enabled && debug('writeList failed: %O', err)
        }
      })
    },

    async readPluginDetail(name: string) {
      try {
        const parsed = await readJsonFile<CachedDetail>(detailFile(name))
        if (
          !parsed ||
          !isFresh(parsed.writtenAt, DETAIL_TTL_MS, parsed.installed)
        ) {
          return undefined
        }
        return parsed
      } catch (err) {
        debug.enabled && debug('readPluginDetail failed for %s: %O', name, err)
        return undefined
      }
    },

    writePluginDetail(detail: PluginDetailPayload, installed: boolean) {
      const record: CachedDetail = {
        writtenAt: Date.now(),
        installed,
        payload: { ...detail, fromCache: true }
      }
      return queueDetailChange(async () => {
        try {
          await writeFileAtomic(detailFile(detail.name), JSON.stringify(record))
        } catch (err) {
          debug.enabled &&
            debug('writePluginDetail failed for %s: %O', detail.name, err)
        }
      })
    },

    invalidateList() {
      return queueListChange(() => remove(listFile, 'invalidateList'))
    },

    invalidatePluginDetail(name: string) {
      return queueDetailChange(() =>
        remove(detailFile(name), `invalidatePluginDetail ${name}`)
      )
    },

    invalidateAllPluginDetail() {
      return queueDetailChange(() =>
        remove(pluginsDir, 'invalidateAllPluginDetail')
      )
    },

    cacheRoot() {
      return root
    }
  }
}

export const LIST_TTL = LIST_TTL_MS
export const DETAIL_TTL = DETAIL_TTL_MS
