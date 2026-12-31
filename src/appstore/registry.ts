/*
 * Copyright 2026 Signal K contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 */

import { type Static, type TSchema, Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import fs from 'fs'
import path from 'path'
import { createDebug } from '../debug'
import { readJsonFile, writeFileAtomic } from './fs-async'
import { safeName } from './safe-name'
import { type IndicatorCheck, PluginCiSchema } from './schemas'

const debug = createDebug('signalk-server:appstore:registry')

const DEFAULT_REGISTRY_BASE = 'https://signalk.org/signalk-plugin-registry'
const INDEX_TTL_MS = 60 * 60 * 1000 // 1 hour
const PLUGIN_TTL_MS = 6 * 60 * 60 * 1000 // 6 hours
const FETCH_TIMEOUT_MS = 20_000

export const RegistryBadgeSchema = Type.Union([
  Type.Literal('compatible'),
  Type.Literal('loads'),
  Type.Literal('activates'),
  Type.Literal('has-providers'),
  Type.Literal('tested'),
  Type.Literal('tests-failing'),
  Type.Literal('npm-audit-ok'),
  Type.Literal('audit-moderate'),
  Type.Literal('audit-high'),
  Type.Literal('audit-critical'),
  Type.Literal('broken'),
  Type.String()
])
export type RegistryBadge = Static<typeof RegistryBadgeSchema>

export const RegistryIndexEntrySchema = Type.Object({
  name: Type.String(),
  version: Type.Optional(Type.String()),
  composite_stable: Type.Optional(Type.Number()),
  badges_stable: Type.Optional(Type.Array(RegistryBadgeSchema)),
  test_status: Type.Optional(Type.String()),
  last_tested: Type.Optional(Type.String()),
  installs: Type.Optional(Type.Boolean()),
  loads: Type.Optional(Type.Boolean()),
  activates: Type.Optional(Type.Boolean()),
  providers: Type.Optional(Type.Array(Type.String())),
  // Upstream metrics published by signalk-plugin-registry >= 0.3.0.
  // Fetched nightly with an authenticated GITHUB_TOKEN so individual
  // signalk-server installs don't each hit api.github.com's 60/hr
  // unauthenticated limit. Any subset may be absent.
  stars: Type.Optional(Type.Number()),
  open_issues: Type.Optional(Type.Number()),
  contributors: Type.Optional(Type.Number()),
  downloads_per_week: Type.Optional(Type.Number()),
  github_url: Type.Optional(Type.String()),
  // plugin-ci matrix published by signalk-plugin-registry >= 0.4.0.
  // Same wire shape as PluginCiSchema in src/appstore/schemas.ts.
  plugin_ci: Type.Optional(PluginCiSchema)
})
export type RegistryIndexEntry = Static<typeof RegistryIndexEntrySchema>

export const RegistryIndexSchema = Type.Object({
  generated: Type.Optional(Type.String()),
  server_version: Type.Optional(Type.String()),
  plugin_count: Type.Optional(Type.Number()),
  plugins: Type.Array(RegistryIndexEntrySchema)
})
export type RegistryIndex = Static<typeof RegistryIndexSchema>

export const RegistryPluginVersionRunSchema = Type.Object({
  tested: Type.Optional(Type.String()),
  server_version: Type.Optional(Type.String()),
  installs: Type.Optional(Type.Boolean()),
  loads: Type.Optional(Type.Boolean()),
  activates: Type.Optional(Type.Boolean()),
  has_schema: Type.Optional(Type.Boolean()),
  has_own_tests: Type.Optional(Type.Boolean()),
  own_tests_pass: Type.Optional(Type.Boolean()),
  tests_runnable: Type.Optional(Type.Boolean()),
  has_install_scripts: Type.Optional(Type.Boolean()),
  audit_critical: Type.Optional(Type.Number()),
  audit_high: Type.Optional(Type.Number()),
  audit_moderate: Type.Optional(Type.Number()),
  composite: Type.Optional(Type.Number()),
  badges: Type.Optional(Type.Array(RegistryBadgeSchema)),
  test_status: Type.Optional(Type.String()),
  detected_providers: Type.Optional(Type.Array(Type.String())),
  unstubbed_accesses: Type.Optional(Type.Array(Type.Unknown()))
})
export type RegistryPluginVersionRun = Static<
  typeof RegistryPluginVersionRunSchema
>

export const RegistryPluginDetailSchema = Type.Object({
  name: Type.String(),
  versions: Type.Record(
    Type.String(),
    Type.Record(Type.String(), RegistryPluginVersionRunSchema)
  )
})
export type RegistryPluginDetail = Static<typeof RegistryPluginDetailSchema>

export interface RegistryClientOptions {
  baseUrl?: string
  cacheDir?: string
  indexTtlMs?: number
  pluginTtlMs?: number
  fetchTimeoutMs?: number
}

// Cache envelope schemas. The on-disk payload is JSON written by us, but
// past releases or partially-written files can leave a malformed or
// stale-shaped record on disk. Validating with the same TypeBox schemas
// the network path uses keeps the boundary check uniform.
const IndexEntrySchema = Type.Object({
  writtenAt: Type.Number(),
  payload: RegistryIndexSchema
})
type IndexEntry = Static<typeof IndexEntrySchema>

const PluginEntrySchema = Type.Object({
  writtenAt: Type.Number(),
  payload: RegistryPluginDetailSchema
})
type PluginEntry = Static<typeof PluginEntrySchema>

export interface RegistryClient {
  getIndex(): Promise<RegistryIndex | undefined>
  getPlugin(name: string): Promise<RegistryPluginDetail | undefined>
  getIndexEntry(name: string): Promise<RegistryIndexEntry | undefined>
  invalidate(): Promise<void>
  baseUrl(): string
}

async function fetchJson<T>(
  url: string,
  schema: Parameters<typeof Value.Check>[0],
  timeoutMs: number
): Promise<T | undefined> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) {
      debug.enabled && debug('GET %s returned %d', url, res.status)
      return undefined
    }
    const body = await res.json()
    if (!Value.Check(schema, body)) {
      debug.enabled && debug('GET %s returned unexpected shape', url)
      return undefined
    }
    return body as T
  } catch (err) {
    debug.enabled && debug('GET %s failed: %O', url, err)
    return undefined
  }
}

export function createRegistryClient(
  options: RegistryClientOptions = {}
): RegistryClient {
  const baseUrl = (options.baseUrl ?? DEFAULT_REGISTRY_BASE).replace(/\/+$/, '')
  const indexTtl = options.indexTtlMs ?? INDEX_TTL_MS
  const pluginTtl = options.pluginTtlMs ?? PLUGIN_TTL_MS
  const timeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS

  const cacheDir = options.cacheDir
    ? path.join(options.cacheDir, 'registry')
    : undefined
  const indexFile = cacheDir ? path.join(cacheDir, 'index.json') : undefined
  const pluginsDir = cacheDir ? path.join(cacheDir, 'plugins') : undefined

  // Bumped by invalidate(): a fetch a refresh overtook must not write back.
  let generation = 0

  async function readValidated<T>(
    file: string | undefined,
    schema: TSchema,
    what: string
  ): Promise<T | undefined> {
    if (!file) return undefined
    try {
      const parsed = await readJsonFile<unknown>(file)
      if (parsed === undefined) return undefined
      if (!Value.Check(schema, parsed)) {
        debug.enabled && debug('%s: cached file failed schema validation', what)
        return undefined
      }
      return parsed as T
    } catch (err) {
      debug.enabled && debug('%s failed: %O', what, err)
      return undefined
    }
  }

  async function writeEntry(
    file: string | undefined,
    payload: unknown,
    writtenIn: number,
    what: string
  ) {
    if (!file || writtenIn !== generation) return
    try {
      await writeFileAtomic(
        file,
        JSON.stringify({ writtenAt: Date.now(), payload })
      )
    } catch (err) {
      debug.enabled && debug('%s failed: %O', what, err)
    }
  }

  function pluginFile(name: string): string | undefined {
    return pluginsDir
      ? path.join(pluginsDir, `${safeName(name)}.json`)
      : undefined
  }

  // Coalesces concurrent callers when the cache is stale so we don't
  // fan out N parallel network fetches under load. One entry per
  // plugin for getPlugin(); a single cell for the index.
  let indexInFlight: Promise<RegistryIndex | undefined> | undefined
  const pluginInFlight: Map<
    string,
    Promise<RegistryPluginDetail | undefined>
  > = new Map()

  async function getIndex(): Promise<RegistryIndex | undefined> {
    const disk = await readValidated<IndexEntry>(
      indexFile,
      IndexEntrySchema,
      'readIndex'
    )
    if (disk && Date.now() - disk.writtenAt < indexTtl) {
      return disk.payload
    }
    if (indexInFlight) return indexInFlight
    const fetchedIn = generation
    const inFlight = (async () => {
      const fresh = await fetchJson<RegistryIndex>(
        `${baseUrl}/index.json`,
        RegistryIndexSchema,
        timeoutMs
      )
      if (fresh) {
        await writeEntry(indexFile, fresh, fetchedIn, 'writeIndex')
        return fresh
      }
      return disk?.payload
    })()
    indexInFlight = inFlight
    try {
      return await inFlight
    } finally {
      if (indexInFlight === inFlight) indexInFlight = undefined
    }
  }

  return {
    getIndex,

    async getIndexEntry(name: string): Promise<RegistryIndexEntry | undefined> {
      return (await getIndex())?.plugins.find((entry) => entry.name === name)
    },

    async getPlugin(name: string): Promise<RegistryPluginDetail | undefined> {
      const file = pluginFile(name)
      const disk = await readValidated<PluginEntry>(
        file,
        PluginEntrySchema,
        `readPlugin ${name}`
      )
      if (disk && Date.now() - disk.writtenAt < pluginTtl) {
        return disk.payload
      }
      const existing = pluginInFlight.get(name)
      if (existing) return existing
      const fetchedIn = generation
      const promise = (async () => {
        const fresh = await fetchJson<RegistryPluginDetail>(
          `${baseUrl}/plugins/${safeName(name)}.json`,
          RegistryPluginDetailSchema,
          timeoutMs
        )
        if (fresh) {
          await writeEntry(file, fresh, fetchedIn, `writePlugin ${name}`)
          return fresh
        }
        return disk?.payload
      })()
      pluginInFlight.set(name, promise)
      try {
        return await promise
      } finally {
        if (pluginInFlight.get(name) === promise) pluginInFlight.delete(name)
      }
    },

    async invalidate() {
      generation++
      indexInFlight = undefined
      pluginInFlight.clear()
      for (const target of [indexFile, pluginsDir]) {
        if (!target) continue
        try {
          await fs.promises.rm(target, { recursive: true, force: true })
        } catch (err) {
          debug.enabled && debug('invalidate %s failed: %O', target, err)
        }
      }
    },

    baseUrl() {
      return baseUrl
    }
  }
}

function pushPluginChecks(checks: IndicatorCheck[], set: Set<string>): void {
  checks.push({
    id: 'loads',
    status: set.has('loads') ? 'ok' : set.has('compatible') ? 'fail' : 'warn',
    title: 'Loads',
    subtitle: set.has('loads')
      ? 'Plugin constructor returns a valid object'
      : 'Plugin constructor did not return a valid object'
  })
  checks.push({
    id: 'activates',
    status: set.has('activates') ? 'ok' : set.has('loads') ? 'fail' : 'warn',
    title: 'Activates',
    subtitle: set.has('activates')
      ? 'start() completes with schema defaults'
      : 'start() did not complete with schema defaults'
  })
}

// Badges the registry only publishes when they lower the score. The check
// id is the badge name.
const PENALTY_CHECKS: IndicatorCheck[] = [
  {
    id: 'no-plugin-ci',
    status: 'warn',
    title: 'Plugin CI',
    subtitle: 'No plugin-ci results found for the published version'
  },
  {
    id: 'legacy-baconjs',
    status: 'warn',
    title: 'Legacy baconjs',
    subtitle: 'Depends on a baconjs version older than 3'
  },
  {
    id: 'legacy-react',
    status: 'warn',
    title: 'Legacy React',
    subtitle: 'Embedded webapp is built with a React version older than 19'
  },
  {
    id: 'bundles-plugins',
    status: 'warn',
    title: 'Bundled plugins',
    subtitle:
      'Installs another App Store plugin or webapp as its own dependency'
  },
  {
    id: 'holds-back-core-deps',
    status: 'fail',
    title: 'Core dependencies',
    subtitle: 'Pins a core Signal K package below its latest same-major release'
  },
  {
    id: 'missing-plotter-keyword',
    status: 'warn',
    title: 'Plotter extension keyword',
    subtitle: 'Missing the signalk-category-plotter-extensions keyword'
  },
  {
    id: 'invalid-plotter-manifest',
    status: 'warn',
    title: 'Plotter extension manifest',
    subtitle:
      'Chart plotters may ignore the manifest or fail to load parts of it'
  }
]

// The registry checks for a changelog and screenshots since this commit:
// https://github.com/SignalK/signalk-plugin-registry/commit/5017169f
// Results from before it are still in the index.
const CHANGELOG_CHECKED_SINCE = '2026-04-24T02:24:41Z'

function pushPenaltyChecks(
  checks: IndicatorCheck[],
  set: Set<string>,
  lastTested: string
): void {
  // These two are reported by a missing badge, which says nothing when the
  // plugin failed to install or was tested before the registry checked them.
  if (set.has('compatible') && lastTested >= CHANGELOG_CHECKED_SINCE) {
    if (!set.has('has-changelog')) {
      checks.push({
        id: 'changelog',
        status: 'warn',
        title: 'Changelog',
        subtitle: 'No changelog or GitHub release for this version'
      })
    }
    if (!set.has('has-screenshots')) {
      checks.push({
        id: 'screenshots',
        status: 'warn',
        title: 'Screenshots',
        subtitle: 'No screenshots declared in package.json'
      })
    }
  }
  checks.push(...PENALTY_CHECKS.filter((c) => set.has(c.id)))
}

export function badgesToIndicators(
  badges: RegistryBadge[] | undefined,
  composite: number | undefined,
  lastTested?: string
): {
  score: number
  checks: IndicatorCheck[]
} {
  const checks: IndicatorCheck[] = []
  const set = new Set(badges ?? [])

  checks.push({
    id: 'compatible',
    status: set.has('compatible') ? 'ok' : 'fail',
    title: 'Installs successfully',
    subtitle: set.has('compatible')
      ? 'npm install --ignore-scripts succeeded'
      : 'Plugin failed to install'
  })
  if (set.has('webapp')) {
    checks.push({
      id: 'webapp',
      status: 'ok',
      title: 'Webapp',
      subtitle:
        'No server plugin to load or activate, so those checks do not apply'
    })
  } else {
    pushPluginChecks(checks, set)
  }

  if (set.has('tested')) {
    checks.push({
      id: 'tested',
      status: 'ok',
      title: 'Plugin test suite',
      subtitle: 'Plugin ships its own tests and they pass'
    })
  } else if (set.has('tests-failing')) {
    checks.push({
      id: 'tested',
      status: 'fail',
      title: 'Plugin test suite',
      subtitle: 'Plugin ships tests but they are failing'
    })
  } else {
    checks.push({
      id: 'tested',
      status: 'warn',
      title: 'Plugin test suite',
      subtitle: 'No plugin-level tests provided'
    })
  }

  // The registry can publish multiple audit-* badges per plugin (one
  // for each severity level present), so check the most severe first.
  // Otherwise a plugin carrying both `audit-moderate` and
  // `audit-critical` would have rendered as 'warn' instead of 'fail'.
  if (set.has('npm-audit-ok')) {
    checks.push({
      id: 'audit',
      status: 'ok',
      title: 'Security audit',
      subtitle: 'No npm audit vulnerabilities'
    })
  } else if (set.has('audit-critical')) {
    checks.push({
      id: 'audit',
      status: 'fail',
      title: 'Security audit',
      subtitle: 'Critical vulnerabilities reported'
    })
  } else if (set.has('audit-high')) {
    checks.push({
      id: 'audit',
      status: 'warn',
      title: 'Security audit',
      subtitle: 'High severity vulnerabilities reported'
    })
  } else if (set.has('audit-moderate')) {
    checks.push({
      id: 'audit',
      status: 'warn',
      title: 'Security audit',
      subtitle: 'Moderate vulnerabilities reported'
    })
  } else {
    checks.push({
      id: 'audit',
      status: 'warn',
      title: 'Security audit',
      subtitle: 'Audit status unknown'
    })
  }

  pushPenaltyChecks(checks, set, lastTested ?? '')

  if (set.has('has-providers')) {
    checks.push({
      id: 'has-providers',
      status: 'ok',
      title: 'Registers providers',
      subtitle: 'Registers one or more Signal K providers (informational)'
    })
  }

  return {
    score: typeof composite === 'number' ? composite : 0,
    checks
  }
}
