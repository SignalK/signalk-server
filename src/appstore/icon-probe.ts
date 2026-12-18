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
import { fetchFromCdn, isAbsoluteUrl, resolveScreenshotUrl } from './cdn'
import { readJsonFile, writeFileAtomic } from './fs-async'

const debug = createDebug('signalk-server:appstore:icon-probe')

// When signalk.appIcon points at a path that isn't in the published tarball
// (common when source images live under public/ or assets/ but signalk.appIcon
// is relative to the repo root), try these alternative directories in order.
// Each candidate is ./{dir}/{basename-of-declared-path}.
const ALT_DIRS = ['public', 'assets', 'img', 'docs', 'dist', 'src']

const HEAD_TIMEOUT_MS = 8_000
// Hard cap on the cumulative time spent across all candidate URLs for
// a single declared path. With ~13 candidates × 8s timeout each, an
// unreachable CDN could otherwise stall a refresh for ~100s. When the
// budget is exhausted we return null *without* writing a negative
// cache entry, so a transient outage doesn't poison the cache for a
// day; the plugin gets re-probed on the next list-cache cycle. A
// definite resolution failure (every candidate returned non-OK) does
// write null with CACHE_NEG_TTL_MS.
const TOTAL_PROBE_BUDGET_MS = 12_000
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 1 week for successful resolutions
const CACHE_NEG_TTL_MS = 24 * 60 * 60 * 1000 // 1 day for negative (null) results,
// so plugins that publish a fix don't wait a week to be re-probed

interface ProbedEntry {
  resolved: string | null
  probedAt: number
}

/**
 * The probe results on disk at one moment, for one request or probe pass.
 * Not kept beyond it: the file stays the only record.
 */
export interface IconProbeSnapshot {
  get(
    pkg: string,
    version: string,
    declaredPath: string
  ): string | null | undefined
  set(
    pkg: string,
    version: string,
    declaredPath: string,
    resolved: string | null
  ): void
  /** Write what set() recorded, unless a refresh came in since the read. */
  save(): Promise<void>
}

export interface IconProbeCache {
  read(): Promise<IconProbeSnapshot>
  invalidate(): Promise<void>
}

type ProbeFile = Record<string, ProbedEntry>

function key(pkg: string, version: string, declaredPath: string): string {
  // Scoped packages start with '@' (e.g. '@signalk/foo'), so '@' as a
  // delimiter is ambiguous. Use NUL, which cannot appear in any
  // component (npm names, semver, file paths all reject it).
  return `${pkg}\0${version}\0${declaredPath}`
}

export function createIconProbeCache(cacheDir: string): IconProbeCache {
  const file = path.join(cacheDir, 'iconUrls.json')
  let generation = 0
  // Saves and invalidations run one after another; each save merges into
  // what the previous one wrote, so two passes finishing together both
  // keep their results.
  let saving: Promise<void> = Promise.resolve()
  // Probe times strictly increase, so two results recorded in the same
  // millisecond still keep the order they were recorded in.
  let lastProbedAt = 0

  // A corrupt file reads as empty; any other read error is passed on, so
  // a save does not replace entries it could not read.
  async function load(): Promise<ProbeFile> {
    try {
      return (await readJsonFile<ProbeFile>(file)) ?? {}
    } catch (err) {
      if (err instanceof SyntaxError) {
        debug.enabled && debug('iconUrls cache unreadable: %O', err)
        return {}
      }
      throw err
    }
  }

  async function merge(changes: ProbeFile, readIn: number) {
    try {
      const current = await load()
      if (readIn !== generation) return
      // Saves can land out of the order the probes ran; the later probe wins.
      for (const [k, entry] of Object.entries(changes)) {
        const stored = current[k]
        if (!stored || stored.probedAt < entry.probedAt) current[k] = entry
      }
      await writeFileAtomic(file, JSON.stringify(current))
    } catch (err) {
      debug.enabled && debug('iconUrls cache write failed: %O', err)
    }
  }

  return {
    async read() {
      const readIn = generation
      let entries: ProbeFile
      try {
        entries = await load()
      } catch (err) {
        debug.enabled && debug('iconUrls cache load failed: %O', err)
        entries = {}
      }
      let changes: ProbeFile = {}
      return {
        get(pkg, version, declaredPath) {
          const entry = entries[key(pkg, version, declaredPath)]
          if (!entry) return undefined
          const ttl = entry.resolved === null ? CACHE_NEG_TTL_MS : CACHE_TTL_MS
          if (Date.now() - entry.probedAt > ttl) return undefined
          return entry.resolved
        },
        set(pkg, version, declaredPath, resolved) {
          const k = key(pkg, version, declaredPath)
          lastProbedAt = Math.max(Date.now(), lastProbedAt + 1)
          entries[k] = changes[k] = { resolved, probedAt: lastProbedAt }
        },
        save() {
          if (Object.keys(changes).length === 0) return Promise.resolve()
          // Each save writes only what was set since the last one, so a
          // shared snapshot never replays an older result over a newer one.
          const pending = changes
          changes = {}
          saving = saving.then(() => merge(pending, readIn))
          return saving
        }
      }
    },
    invalidate() {
      generation++
      // Behind the saves already running, so none of them lands after it.
      saving = saving.then(async () => {
        try {
          await fs.promises.rm(file, { force: true })
        } catch (err) {
          debug.enabled && debug('iconUrls cache invalidate failed: %O', err)
        }
      })
      return saving
    }
  }
}

async function headOk(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetchFromCdn(url, {
      method: 'HEAD',
      signal: AbortSignal.timeout(timeoutMs)
    })
    return res.ok
  } catch (err) {
    debug.enabled && debug('HEAD %s failed: %O', url, err)
    return false
  }
}

function altCandidatesFor(
  pkg: string,
  version: string,
  declaredPath: string
): string[] {
  const clean = declaredPath.replace(/\\/g, '/').replace(/^\.?\/+/, '')
  if (!clean) return []
  const base = clean.split('/').pop() || clean
  const seen = new Set<string>()
  const out: string[] = []
  // Prefer prefix-preserving candidates (./public/assets/icons/x.png) before
  // basename-only candidates (./public/x.png). freeboard-sk needs the former,
  // app-dock the latter.
  for (const dir of ALT_DIRS) {
    for (const tail of [clean, base]) {
      const url = resolveScreenshotUrl(pkg, version, `./${dir}/${tail}`)
      if (seen.has(url)) continue
      seen.add(url)
      out.push(url)
    }
  }
  return out
}

/**
 * Given a plugin package@version and a declared signalk.* relative path,
 * return a resolved CDN URL that is actually reachable.
 *
 * If the declared path HEADs 200, returns that URL.
 * Otherwise tries a small list of alternative directories (./public,
 * ./assets, ./img, ./docs, ./dist, ./src) with the basename of the
 * declared path. Returns the first URL that responds 200, or null when
 * nothing works.
 *
 * Absolute URLs (http, https, protocol-relative, data:) resolve to null
 * without being probed: signalk.* asset paths are package-relative.
 */
export async function probeIconUrl(
  pkg: string,
  version: string,
  declaredPath: string,
  cache: IconProbeSnapshot
): Promise<string | null> {
  if (isAbsoluteUrl(declaredPath)) return null

  const cached = cache.get(pkg, version, declaredPath)
  if (cached !== undefined) return cached

  const startedAt = Date.now()
  const remaining = () => TOTAL_PROBE_BUDGET_MS - (Date.now() - startedAt)
  const headWithBudget = (url: string) =>
    headOk(url, Math.max(1, Math.min(HEAD_TIMEOUT_MS, remaining())))

  const primary = resolveScreenshotUrl(pkg, version, declaredPath)
  if (await headWithBudget(primary)) {
    cache.set(pkg, version, declaredPath, primary)
    return primary
  }

  for (const candidate of altCandidatesFor(pkg, version, declaredPath)) {
    if (candidate === primary) continue
    if (remaining() <= 0) {
      // Don't burn the cache slot — leaving the entry undefined lets
      // the next list-refresh retry once the CDN stops timing out.
      return null
    }
    if (await headWithBudget(candidate)) {
      cache.set(pkg, version, declaredPath, candidate)
      return candidate
    }
  }

  cache.set(pkg, version, declaredPath, null)
  return null
}
