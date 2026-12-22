import { expect } from 'chai'
import fs from 'fs'
import path from 'path'
import { monitorEventLoopDelay } from 'perf_hooks'
import { resetModuleCaches } from '../src/modules'
import { serverTestConfigDirectory } from './servertestutilities'
import { SERVER_START_TIMEOUT, startServer } from './ts-servertestutilities'

// A catalogue of the size a boat sees (#3463): synchronous reads of the
// app store caches stalled the event loop for seconds on a Raspberry Pi.
// Counting them, and the reads of the icon directory, is the
// machine-independent measure of that cost.
const CATALOGUE_SIZE = 750
const CACHED_ICONS = 330
const NOT_FOUND = 404
// Generous, so a slow CI runner does not fail it: the counts below are the
// precise check, this one catches any other long block.
const MAX_EVENT_LOOP_DELAY_MS = 1000
const NS_PER_MS = 1e6
const AFTER_RESPONSE_MS = 1000
const REQUESTS = 2
// One snapshot per request, plus one for each background pass that runs
// after it: the installed-detail warmup and the icon probe. Each pass is
// held back by its cooldown, so it runs at most once here.
const MAX_ICON_DIR_READS = REQUESTS + 2

type FsFunction = (...args: unknown[]) => unknown
const fsFunctions = fs as unknown as Record<string, FsFunction>
const fsPromises = fs.promises as unknown as Record<string, FsFunction>

function spyOn(
  target: Record<string, FsFunction>,
  names: string[],
  record: (name: string, target: string) => void
): () => void {
  const originals = names.map((name) => [name, target[name]] as const)
  for (const [name, original] of originals) {
    target[name] = (...args: unknown[]) => {
      record(name, String(args[0]))
      return original(...args)
    }
  }
  return () => {
    for (const [name, original] of originals) target[name] = original
  }
}

const packageName = (i: number) => `signalk-scan-fixture-${i}`

function stubNpmSearch(): () => void {
  const realFetch = global.fetch
  const stub: typeof global.fetch = (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url.startsWith('https://registry.npmjs.org/-/v1/search')) {
      const from = Number(new URL(url).searchParams.get('from') ?? '0')
      const isPluginKeyword = url.includes('signalk-node-server-plugin')
      const total = isPluginKeyword ? CATALOGUE_SIZE : 0
      const objects = []
      for (let i = from; i < Math.min(total, from + 250); i++) {
        objects.push({
          package: {
            name: packageName(i),
            version: '1.0.0',
            description: 'Fixture for the icon scan test',
            keywords: ['signalk-node-server-plugin'],
            date: '2026-01-01T00:00:00.000Z',
            links: {}
          }
        })
      }
      return Promise.resolve(Response.json({ objects, total }))
    }
    if (
      url.startsWith('https://registry.npmjs.org') ||
      url.startsWith('https://signalk.org') ||
      url.startsWith('https://api.npmjs.org') ||
      url.startsWith('https://unpkg.com') ||
      url.startsWith('https://api.github.com') ||
      url.startsWith('https://github.com') ||
      url.startsWith('https://raw.githubusercontent.com')
    ) {
      return Promise.resolve(new Response('{}', { status: NOT_FOUND }))
    }
    return realFetch(input, init)
  }
  global.fetch = stub
  return () => {
    global.fetch = realFetch
  }
}

describe('appstore list with a large catalogue', function () {
  this.timeout(SERVER_START_TIMEOUT)

  let stop: (() => Promise<unknown>) | undefined
  let host: string
  let restoreFetch: (() => void) | undefined
  const iconDir = path.join(
    serverTestConfigDirectory(),
    'appstore-cache',
    'icon-bytes'
  )

  before(async function () {
    restoreFetch = stubNpmSearch()
    resetModuleCaches()
    fs.rmSync(iconDir, { recursive: true, force: true })
    fs.mkdirSync(iconDir, { recursive: true })
    for (let i = 0; i < CACHED_ICONS; i++) {
      fs.writeFileSync(path.join(iconDir, `${packageName(i)}@1.0.0.svg`), 'x')
    }
    const s = await startServer()
    stop = s.stop
    host = s.host
  })

  after(async function () {
    try {
      if (stop) await stop()
    } finally {
      restoreFetch?.()
      resetModuleCaches()
      fs.rmSync(iconDir, { recursive: true, force: true })
    }
  })

  it('reads the caches without blocking and keeps the event loop responsive', async function () {
    const cacheRoot = path.join(serverTestConfigDirectory(), 'appstore-cache')
    const syncCacheCalls: string[] = []
    let iconDirReads = 0
    const restoreSync = spyOn(
      fsFunctions,
      Object.keys(fs).filter((name) => name.endsWith('Sync')),
      (name, target) => {
        if (path.resolve(target).startsWith(cacheRoot)) {
          syncCacheCalls.push(`${name} ${target}`)
        }
      }
    )
    const restoreReaddir = spyOn(fsPromises, ['readdir'], (_name, target) => {
      if (path.resolve(target) === path.resolve(iconDir)) iconDirReads++
    })
    const loopDelay = monitorEventLoopDelay({ resolution: 10 })
    loopDelay.enable()
    try {
      for (let request = 0; request < REQUESTS; request++) {
        const res = await fetch(`${host}/skServer/appstore/available`)
        expect(res.status).to.equal(200)
        const body = (await res.json()) as {
          available?: Array<{ name: string; appIcon?: string }>
        }
        expect(body.available?.length).to.equal(CATALOGUE_SIZE)
        const withCachedIcon = (body.available ?? []).filter((entry) =>
          entry.appIcon?.startsWith('/skServer/appstore/icon/')
        )
        expect(withCachedIcon.length).to.equal(CACHED_ICONS)
      }
      // The background hydration and icon probe start after the response.
      await new Promise((resolve) => setTimeout(resolve, AFTER_RESPONSE_MS))
    } finally {
      loopDelay.disable()
      restoreReaddir()
      restoreSync()
    }
    expect(syncCacheCalls).to.deep.equal([])
    expect(iconDirReads).to.be.within(REQUESTS, MAX_ICON_DIR_READS)
    expect(loopDelay.max / NS_PER_MS).to.be.below(MAX_EVENT_LOOP_DELAY_MS)
  })
})
