import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { performance } from 'perf_hooks'
import WebSocket from 'ws'
import { Delta, FullSignalK } from '@signalk/server-api'
import DeltaCache from '../src/deltacache'
import {
  checkRestoreClock,
  DeltaCachePersistenceApp,
  deltaCacheFilePath,
  RestoreClock,
  restoreDeltaCache,
  saveDeltaCache,
  saveDeltaCacheWithin,
  StopOptions
} from '../src/deltacachePersistence'
import {
  freeport,
  SERVER_START_TIMEOUT,
  startServer
} from './ts-servertestutilities'
import { startServerP } from './servertestutilities'

const SELF = 'vessels.urn:mrn:imo:mmsi:230000001'
const OTHER = 'vessels.urn:mrn:imo:mmsi:230000002'
const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
const BOOT_ID_PATH = '/proc/sys/kernel/random/boot_id'

function currentBootId(): string | undefined {
  try {
    return fs.readFileSync(BOOT_ID_PATH, 'utf-8').trim()
  } catch {
    return undefined
  }
}

function valueDelta(
  context: string,
  pathName: string,
  value: unknown,
  timestamp: string,
  $source = 'can0.35'
): Delta {
  return {
    context,
    updates: [{ $source, timestamp, values: [{ path: pathName, value }] }]
  } as unknown as Delta
}

describe('delta cache persistence', function () {
  let configPath: string

  function makeApp(
    settings: DeltaCachePersistenceApp['config']['settings']
  ): DeltaCachePersistenceApp {
    // DeltaCache's constructor arms periodic sweep timers that emit
    // server events, so the fake app must absorb them.
    const app = {
      selfContext: SELF,
      signalk: new FullSignalK('urn:mrn:imo:mmsi:230000001', 'mmsi'),
      config: { configPath, settings },
      on: () => undefined,
      emit: () => undefined
    }
    const announcedPaths: string[] = []
    const streambundle = {
      keys: { onValue: () => undefined },
      getBus: (busPath: string) => {
        announcedPaths.push(busPath)
        return { onValue: () => undefined }
      }
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const deltaCache = new DeltaCache(app as any, streambundle as any)
    return Object.assign(app, { deltaCache, announcedPaths })
  }

  // As the server dispatches a v1 delta: into the cache and the data tree.
  function ingest(app: DeltaCachePersistenceApp, delta: Delta) {
    app.deltaCache.ingestDelta(delta)
    ;(app.signalk as FullSignalK).addDelta(structuredClone(delta))
  }

  function cachedPaths(app: DeltaCachePersistenceApp, context: string) {
    return app.deltaCache
      .getCachedDeltas(
        (d) => d.context === context,
        undefined,
        undefined,
        'all',
        true
      )
      .map((d) => ('values' in d.updates[0] ? d.updates[0].values[0] : null))
  }

  function writeSaved(
    deltas: unknown[],
    header: { savedAt?: number; bootId?: string; uptimeSeconds?: number } = {}
  ) {
    fs.mkdirSync(path.dirname(deltaCacheFilePath(configPath)), {
      recursive: true
    })
    fs.writeFileSync(
      deltaCacheFilePath(configPath),
      JSON.stringify({
        savedAt: Date.now(),
        bootId: currentBootId(),
        uptimeSeconds: os.uptime(),
        ...header,
        deltas
      })
    )
  }

  function fullTreeDepth(app: DeltaCachePersistenceApp) {
    return (app.signalk as FullSignalK).retrieve().vessels[
      'urn:mrn:imo:mmsi:230000001'
    ]?.environment?.depth?.belowKeel?.value
  }

  beforeEach(function () {
    configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-deltacache-'))
  })

  afterEach(function () {
    fs.rmSync(configPath, { recursive: true, force: true })
  })

  it('restores own vessel values with their original timestamps', async function () {
    const before = makeApp({ restoreOwnData: true })
    const timestamp = new Date(Date.now() - 3600 * 1000).toISOString()
    ingest(
      before,
      valueDelta(SELF, 'tanks.fuel.0.currentLevel', 0.62, timestamp)
    )
    ingest(
      before,
      valueDelta(OTHER, 'navigation.speedOverGround', 3.1, timestamp)
    )
    await saveDeltaCache(before)

    const after = makeApp({ restoreOwnData: true })
    restoreDeltaCache(after)

    const restored = after.deltaCache.getCachedDeltas(
      (d) => d.context === SELF,
      undefined,
      undefined,
      'all',
      true
    )
    expect(restored).to.have.length(1)
    expect(restored[0].updates[0].timestamp).to.equal(timestamp)
    expect(cachedPaths(after, SELF)).to.deep.equal([
      { path: 'tanks.fuel.0.currentLevel', value: 0.62 }
    ])
    expect(cachedPaths(after, OTHER)).to.deep.equal([])
    const fullTree = (after.signalk as FullSignalK).retrieve()
    expect(
      fullTree.vessels['urn:mrn:imo:mmsi:230000001'].tanks.fuel['0']
        .currentLevel.value
    ).to.equal(0.62)
  })

  it('restores other vessels only when enabled and recent enough', async function () {
    const settings = {
      restoreOwnData: true,
      restoreOtherVessels: true,
      pruneContextsMinutes: 60
    }
    const before = makeApp(settings)
    const recent = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const old = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    ingest(before, valueDelta(OTHER, 'navigation.speedOverGround', 3.1, recent))
    ingest(
      before,
      valueDelta(
        'vessels.urn:mrn:imo:mmsi:230000003',
        'navigation.speedOverGround',
        5,
        old
      )
    )
    await saveDeltaCache(before)

    const after = makeApp(settings)
    restoreDeltaCache(after)

    expect(cachedPaths(after, OTHER)).to.deep.equal([
      { path: 'navigation.speedOverGround', value: 3.1 }
    ])
    expect(
      cachedPaths(after, 'vessels.urn:mrn:imo:mmsi:230000003')
    ).to.deep.equal([])
    expect(after.deltaCache.lastModifieds[OTHER]).to.equal(Date.parse(recent))
  })

  it('lets a vessel saved with a future timestamp age out', async function () {
    const settings = { restoreOwnData: true, restoreOtherVessels: true }
    const before = makeApp(settings)
    const future = new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString()
    ingest(before, valueDelta(OTHER, 'navigation.speedOverGround', 3.1, future))
    await saveDeltaCache(before)

    const after = makeApp(settings)
    const restoredAt = Date.now()
    restoreDeltaCache(after)
    expect(after.deltaCache.lastModifieds[OTHER]).to.be.within(
      restoredAt,
      Date.now()
    )
  })

  it('reads the saved file only once', async function () {
    const before = makeApp({ restoreOwnData: true })
    ingest(
      before,
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        4.2,
        new Date().toISOString()
      )
    )
    await saveDeltaCache(before)

    restoreDeltaCache(makeApp({ restoreOwnData: true }))
    expect(fs.existsSync(deltaCacheFilePath(configPath))).to.equal(false)

    const later = makeApp({ restoreOwnData: true })
    restoreDeltaCache(later)
    expect(cachedPaths(later, SELF)).to.deep.equal([])
  })

  it('saves nothing and discards an old file when turned off', async function () {
    const on = makeApp({ restoreOwnData: true })
    ingest(
      on,
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        4.2,
        new Date().toISOString()
      )
    )
    await saveDeltaCache(on)

    const off = makeApp({})
    restoreDeltaCache(off)
    expect(cachedPaths(off, SELF)).to.deep.equal([])
    expect(fs.existsSync(deltaCacheFilePath(configPath))).to.equal(false)

    await saveDeltaCache(off)
    expect(fs.existsSync(deltaCacheFilePath(configPath))).to.equal(false)
  })

  it('keeps a value that arrived live before the restore', async function () {
    const before = makeApp({ restoreOwnData: true })
    ingest(
      before,
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        4.2,
        new Date().toISOString()
      )
    )
    await saveDeltaCache(before)

    const after = makeApp({ restoreOwnData: true })
    ingest(
      after,
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        7.5,
        new Date().toISOString()
      )
    )
    restoreDeltaCache(after)
    expect(cachedPaths(after, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 7.5 }
    ])
  })

  it('saves only the preferred source of a path', async function () {
    const before = makeApp({ restoreOwnData: true })
    const timestamp = new Date().toISOString()
    ingest(
      before,
      valueDelta(SELF, 'environment.depth.belowKeel', 4.2, timestamp, 'can0.35')
    )
    ingest(
      before,
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        4.4,
        timestamp,
        'nmea0.II'
      )
    )
    await saveDeltaCache(before)

    const after = makeApp({ restoreOwnData: true })
    restoreDeltaCache(after)
    expect(cachedPaths(after, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 4.2 }
    ])
  })

  it('saves the preferred source when it is cached under its numeric alias', async function () {
    const before = makeApp({ restoreOwnData: true })
    ;(before.signalk as FullSignalK).sources = {
      can0: { '35': { n2k: { canName: 'c0ffee' } } }
    }
    const timestamp = new Date().toISOString()
    const live = (sourceRef: string, value: number) =>
      before.deltaCache.onValue({
        context: SELF,
        path: 'environment.depth.belowKeel',
        value,
        $source: sourceRef,
        timestamp,
        isMeta: false
      } as unknown as Parameters<DeltaCache['onValue']>[0])
    live('can0.36', 4.4)
    live('can0.35', 4.2)
    await saveDeltaCache(before)

    const after = makeApp({ restoreOwnData: true })
    restoreDeltaCache(after)
    expect(cachedPaths(after, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 4.2 }
    ])
  })

  it('treats an invalid maximum age as the default', function () {
    writeSaved(
      [
        valueDelta(
          SELF,
          'environment.depth.belowKeel',
          4.2,
          new Date().toISOString()
        )
      ],
      { savedAt: Date.now() - 10 * MINUTE_MS, bootId: 'an-earlier-boot' }
    )
    const app = makeApp({ restoreOwnData: true, restoreMaxAgeMinutes: -5 })
    restoreDeltaCache(app)
    expect(cachedPaths(app, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 4.2 }
    ])
  })

  it('skips a saved entry with a malformed value and restores the rest', function () {
    const timestamp = new Date().toISOString()
    writeSaved([
      {
        context: SELF,
        updates: [
          {
            $source: 'can0.35',
            timestamp,
            values: [
              { path: 'navigation.speedOverGround', value: 3.1 },
              { path: 42, value: 1 }
            ]
          }
        ]
      },
      valueDelta(SELF, 'environment.depth.belowKeel', 4.2, timestamp)
    ])
    const app = makeApp({ restoreOwnData: true })
    restoreDeltaCache(app)
    expect(cachedPaths(app, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 4.2 }
    ])
    expect(fullTreeDepth(app)).to.equal(4.2)
  })

  it('does not save base data', async function () {
    const before = makeApp({ restoreOwnData: true })
    ingest(
      before,
      valueDelta(
        SELF,
        'design.draft',
        1.8,
        new Date().toISOString(),
        'defaults'
      )
    )
    await saveDeltaCache(before)

    const after = makeApp({ restoreOwnData: true })
    restoreDeltaCache(after)
    expect(cachedPaths(after, SELF)).to.deep.equal([])
  })

  it('does not save notifications', async function () {
    const before = makeApp({ restoreOwnData: true })
    const timestamp = new Date().toISOString()
    ingest(
      before,
      valueDelta(
        SELF,
        'notifications.environment.depth.belowKeel',
        { state: 'alarm', method: ['sound'], message: 'Shallow water' },
        timestamp
      )
    )
    ingest(
      before,
      valueDelta(SELF, 'environment.depth.belowKeel', 1.2, timestamp)
    )
    await saveDeltaCache(before)

    const after = makeApp({ restoreOwnData: true })
    restoreDeltaCache(after)
    expect(cachedPaths(after, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 1.2 }
    ])
  })

  it('skips saved entries without a context', function () {
    const timestamp = new Date().toISOString()
    writeSaved([
      { updates: [{ $source: 'can0.35', timestamp, values: [] }] },
      {
        context: 42,
        updates: [{ $source: 'can0.35', timestamp, values: [] }]
      },
      valueDelta(SELF, 'environment.depth.belowKeel', 4.2, timestamp)
    ])
    const app = makeApp({ restoreOwnData: true, restoreOtherVessels: true })
    restoreDeltaCache(app)
    expect(cachedPaths(app, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 4.2 }
    ])
  })

  it('does not mark a vessel restored when none of its values are usable', function () {
    writeSaved([
      {
        context: OTHER,
        updates: [
          {
            $source: 'can0.35',
            timestamp: new Date().toISOString(),
            values: [{ path: 'navigation.speedOverGround' }]
          }
        ]
      }
    ])
    const app = makeApp({ restoreOwnData: true, restoreOtherVessels: true })
    restoreDeltaCache(app)
    expect(app.deltaCache.lastModifieds).to.not.have.property(OTHER)
    expect(
      (app.signalk as FullSignalK).retrieve().vessels
    ).to.not.have.property('urn:mrn:imo:mmsi:230000002')
  })

  it('does not restore after a longer downtime within the same boot', function () {
    if (!currentBootId()) {
      this.skip()
    }
    // Saved "two hours of uptime ago", with the wall clock claiming it was
    // just now, as on a computer whose clock was set back meanwhile.
    writeSaved(
      [
        valueDelta(
          SELF,
          'environment.depth.belowKeel',
          4.2,
          new Date().toISOString()
        )
      ],
      { savedAt: Date.now(), uptimeSeconds: os.uptime() - 2 * 3600 }
    )
    const app = makeApp({ restoreOwnData: true, restoreMaxAgeMinutes: 60 })
    restoreDeltaCache(app)
    expect(cachedPaths(app, SELF)).to.deep.equal([])
  })

  it('restores within the same boot even if the clock jumped', function () {
    if (!currentBootId()) {
      this.skip()
    }
    writeSaved(
      [
        valueDelta(
          SELF,
          'environment.depth.belowKeel',
          4.2,
          new Date().toISOString()
        )
      ],
      { savedAt: Date.now() - 30 * 24 * HOUR_MS, uptimeSeconds: os.uptime() }
    )
    const app = makeApp({ restoreOwnData: true })
    restoreDeltaCache(app)
    expect(cachedPaths(app, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 4.2 }
    ])
  })

  it('does not restore after a reboot when the clock shows a long downtime', function () {
    writeSaved(
      [
        valueDelta(
          SELF,
          'environment.depth.belowKeel',
          4.2,
          new Date().toISOString()
        )
      ],
      { savedAt: Date.now() - 2 * HOUR_MS, bootId: 'an-earlier-boot' }
    )
    const app = makeApp({ restoreOwnData: true, restoreMaxAgeMinutes: 60 })
    restoreDeltaCache(app)
    expect(cachedPaths(app, SELF)).to.deep.equal([])
  })

  it('keeps v2 values out of the data tree', async function () {
    const before = makeApp({ restoreOwnData: true })
    const timestamp = new Date().toISOString()
    ingest(
      before,
      valueDelta(SELF, 'environment.depth.belowKeel', 4.2, timestamp)
    )
    // A v2 delta is cached and emitted but not added to the data tree.
    before.deltaCache.ingestDelta(
      valueDelta(
        SELF,
        'navigation.course.nextPoint',
        { type: 'Waypoint' },
        timestamp
      )
    )
    await saveDeltaCache(before)

    const after = makeApp({ restoreOwnData: true })
    restoreDeltaCache(after)
    expect(cachedPaths(after, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 4.2 },
      { path: 'navigation.course.nextPoint', value: { type: 'Waypoint' } }
    ])
    expect(fullTreeDepth(after)).to.equal(4.2)
    expect(
      (after.signalk as FullSignalK).retrieve().vessels[
        'urn:mrn:imo:mmsi:230000001'
      ].navigation
    ).to.equal(undefined)
  })

  it('keeps other vessels only, not other kinds of context', async function () {
    const settings = { restoreOwnData: true, restoreOtherVessels: true }
    const ATON = 'atons.urn:mrn:imo:mmsi:993456789'
    const before = makeApp(settings)
    const timestamp = new Date().toISOString()
    ingest(
      before,
      valueDelta(OTHER, 'navigation.speedOverGround', 3.1, timestamp)
    )
    ingest(
      before,
      valueDelta(
        ATON,
        'navigation.position',
        { latitude: 60, longitude: 25 },
        timestamp
      )
    )
    await saveDeltaCache(before)
    const saved = JSON.parse(
      fs.readFileSync(deltaCacheFilePath(configPath), 'utf-8')
    )
    expect(saved.deltas.map((d: Delta) => d.context)).to.deep.equal([OTHER])

    writeSaved([
      valueDelta(
        ATON,
        'navigation.position',
        { latitude: 60, longitude: 25 },
        timestamp
      )
    ])
    const after = makeApp(settings)
    restoreDeltaCache(after)
    expect(cachedPaths(after, ATON)).to.deep.equal([])
  })

  it('saves a file only its owner can read', async function () {
    if (process.platform === 'win32') {
      this.skip()
    }
    const OWNER_ONLY_MODE = 0o600
    const PERMISSION_BITS = 0o777
    const before = makeApp({ restoreOwnData: true })
    ingest(
      before,
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        4.2,
        new Date().toISOString()
      )
    )
    await saveDeltaCache(before)
    expect(
      fs.statSync(deltaCacheFilePath(configPath)).mode & PERMISSION_BITS
    ).to.equal(OWNER_ONLY_MODE)
  })

  it('writes nothing once the save has run out of time', async function () {
    const before = makeApp({ restoreOwnData: true })
    ingest(
      before,
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        4.2,
        new Date().toISOString()
      )
    )

    let failure: unknown
    await saveDeltaCache(before, AbortSignal.abort()).catch((err) => {
      failure = err
    })
    expect(failure).to.be.instanceOf(Error)
    expect(fs.existsSync(deltaCacheFilePath(configPath))).to.equal(false)

    await saveDeltaCacheWithin(before, 10 * 1000)
    expect(fs.existsSync(deltaCacheFilePath(configPath))).to.equal(true)
  })

  it('announces restored paths so that subscriptions replay them', function () {
    writeSaved([
      valueDelta(
        SELF,
        'environment.depth.belowKeel',
        4.2,
        new Date().toISOString()
      )
    ])
    const app = makeApp({ restoreOwnData: true })
    restoreDeltaCache(app)
    expect(
      (app as unknown as { announcedPaths: string[] }).announcedPaths
    ).to.deep.equal(['environment.depth.belowKeel'])
  })

  it('saves the newest of two aliases whatever their timestamp format', async function () {
    const before = makeApp({ restoreOwnData: true })
    ;(before.signalk as FullSignalK).sources = {
      can0: {
        '35': { n2k: { canName: 'c0ffee' } },
        '36': { n2k: { canName: 'c0ffee' } }
      }
    }
    const live = (sourceRef: string, value: number, timestamp: string) =>
      before.deltaCache.onValue({
        context: SELF,
        path: 'environment.depth.belowKeel',
        value,
        $source: sourceRef,
        timestamp,
        isMeta: false
      } as unknown as Parameters<DeltaCache['onValue']>[0])
    // As strings the first sorts before the second, though it is newer.
    live('can0.35', 4.2, '2026-12-12T10:00:00.100Z')
    live('can0.36', 4.4, '2026-12-12T10:00:00Z')
    await saveDeltaCache(before)

    const saved = JSON.parse(
      fs.readFileSync(deltaCacheFilePath(configPath), 'utf-8')
    )
    const all = [...saved.deltas, ...saved.cacheOnlyDeltas]
    expect(all).to.have.length(1)
    expect(all[0].updates[0].values[0].value).to.equal(4.2)
  })

  it('drops a restored value from the data tree under its source id', function () {
    const savedAt = Date.now()
    const timestamp = new Date().toISOString()
    writeSaved(
      [
        {
          context: SELF,
          updates: [
            {
              source: {
                label: 'can0',
                type: 'NMEA2000',
                src: '35',
                canName: 'c0ffee'
              },
              $source: 'can0.35',
              timestamp,
              values: [{ path: 'environment.depth.belowKeel', value: 4.2 }]
            }
          ]
        }
      ],
      { savedAt, bootId: 'an-earlier-boot' }
    )
    const app = makeApp({ restoreOwnData: true, restoreMaxAgeMinutes: 60 })
    restoreDeltaCache(app)
    expect(fullTreeDepth(app)).to.equal(4.2)

    app.deltaCache.dropRestoredValues()
    expect(fullTreeDepth(app)).to.equal(undefined)
  })

  it('drops a restored tree value that live data replaced in the cache only', function () {
    const savedAt = Date.now()
    writeSaved(
      [
        valueDelta(
          SELF,
          'environment.depth.belowKeel',
          4.2,
          new Date(Date.now() - MINUTE_MS).toISOString()
        )
      ],
      { savedAt, bootId: 'an-earlier-boot' }
    )
    const app = makeApp({ restoreOwnData: true, restoreMaxAgeMinutes: 60 })
    restoreDeltaCache(app)
    // The same device again, now known by its CAN name in the tree.
    const live = {
      context: SELF,
      updates: [
        {
          source: {
            label: 'can0',
            type: 'NMEA2000',
            src: '35',
            canName: 'c0ffee'
          },
          $source: 'can0.35',
          timestamp: new Date().toISOString(),
          values: [{ path: 'environment.depth.belowKeel', value: 3.9 }]
        }
      ]
    } as unknown as Delta
    ingest(app, live)

    app.deltaCache.dropRestoredValues()
    const leaf = (app.signalk as FullSignalK).retrieve().vessels[
      'urn:mrn:imo:mmsi:230000001'
    ].environment.depth.belowKeel
    expect(leaf.value).to.equal(3.9)
    expect(Object.keys(leaf.values ?? {})).to.not.include('can0.35')
    expect(cachedPaths(app, SELF)).to.deep.equal([
      { path: 'environment.depth.belowKeel', value: 3.9 }
    ])
  })

  describe('after a reboot with an unset clock', function () {
    const timestamp = new Date().toISOString()

    function restoreAfterReboot(extraDeltas: Delta[] = []) {
      const savedAt = Date.now()
      writeSaved(
        [
          valueDelta(SELF, 'environment.depth.belowKeel', 4.2, timestamp),
          valueDelta(SELF, 'tanks.fuel.0.currentLevel', 0.62, timestamp),
          ...extraDeltas
        ],
        { savedAt, bootId: 'an-earlier-boot' }
      )
      const app = makeApp({
        restoreOwnData: true,
        restoreOtherVessels: true,
        restoreMaxAgeMinutes: 60
      })
      const restoredAt = Date.now()
      restoreDeltaCache(app)
      const contexts: RestoreClock['contexts'] = new Map()
      for (const context of Object.keys(app.deltaCache.lastModifieds)) {
        contexts.set(context, {
          latestMs:
            context === SELF
              ? Number.POSITIVE_INFINITY
              : app.deltaCache.lastModifieds[context],
          lastModified: app.deltaCache.lastModifieds[context]
        })
      }
      const clock: RestoreClock = {
        savedAt,
        restoredAt,
        restoredAtMonotonic: performance.now(),
        appliedStepMs: 0,
        contexts
      }
      return { app, clock }
    }

    function setClock(
      app: DeltaCachePersistenceApp,
      clock: RestoreClock,
      stepMs: number,
      sinceRestoreMs = 2 * MINUTE_MS
    ) {
      return checkRestoreClock(
        app,
        clock,
        clock.restoredAt + sinceRestoreMs + stepMs,
        clock.restoredAtMonotonic + sinceRestoreMs
      )
    }

    it('drops restored values when the clock is set and shows a long downtime', function () {
      const { app, clock } = restoreAfterReboot()
      ingest(
        app,
        valueDelta(
          SELF,
          'tanks.fuel.0.currentLevel',
          0.5,
          new Date().toISOString()
        )
      )

      expect(setClock(app, clock, 3 * 24 * HOUR_MS)).to.equal(true)
      expect(cachedPaths(app, SELF)).to.deep.equal([
        { path: 'tanks.fuel.0.currentLevel', value: 0.5 }
      ])
      expect(fullTreeDepth(app)).to.equal(undefined)
    })

    it('keeps restored values and keeps watching when the downtime was short', function () {
      const { app, clock } = restoreAfterReboot()

      expect(setClock(app, clock, 18 * MINUTE_MS)).to.equal(false)
      expect(fullTreeDepth(app)).to.equal(4.2)
      expect(cachedPaths(app, SELF)).to.have.length(2)
    })

    it('drops restored values when a later clock step shows a long downtime', function () {
      const { app, clock } = restoreAfterReboot()

      expect(setClock(app, clock, 18 * MINUTE_MS)).to.equal(false)
      expect(setClock(app, clock, 18 * MINUTE_MS, 5 * MINUTE_MS)).to.equal(
        false
      )
      expect(setClock(app, clock, 3 * HOUR_MS, 10 * MINUTE_MS)).to.equal(true)

      expect(cachedPaths(app, SELF)).to.deep.equal([])
      expect(fullTreeDepth(app)).to.equal(undefined)
    })

    it('stops watching once live data has replaced every restored value', async function () {
      const { app, clock } = restoreAfterReboot()
      // Live data arrives later than the restore, never in the same
      // millisecond.
      await new Promise((resolve) => setTimeout(resolve, 2))
      const now = new Date().toISOString()
      ingest(app, valueDelta(SELF, 'environment.depth.belowKeel', 4.1, now))
      expect(setClock(app, clock, 0)).to.equal(false)

      ingest(app, valueDelta(SELF, 'tanks.fuel.0.currentLevel', 0.5, now))
      expect(setClock(app, clock, 0)).to.equal(true)
    })

    it('keeps watching while the data tree still holds a restored value', async function () {
      const { app, clock } = restoreAfterReboot()
      await new Promise((resolve) => setTimeout(resolve, 2))
      // The same device again, now known by its CAN name in the tree, so
      // live data replaces the restored values in the cache only.
      const now = new Date().toISOString()
      for (const [pathName, value] of [
        ['environment.depth.belowKeel', 3.9],
        ['tanks.fuel.0.currentLevel', 0.5]
      ] as const) {
        ingest(app, {
          context: SELF,
          updates: [
            {
              source: {
                label: 'can0',
                type: 'NMEA2000',
                src: '35',
                canName: 'c0ffee'
              },
              $source: 'can0.35',
              timestamp: now,
              values: [{ path: pathName, value }]
            }
          ]
        } as unknown as Delta)
      }
      expect(setClock(app, clock, 0)).to.equal(false)

      expect(setClock(app, clock, 3 * HOUR_MS)).to.equal(true)
      const leaf = (app.signalk as FullSignalK).retrieve().vessels[
        'urn:mrn:imo:mmsi:230000001'
      ].environment.depth.belowKeel
      expect(leaf.value).to.equal(3.9)
      expect(Object.keys(leaf.values ?? {})).to.not.include('can0.35')
    })

    it('keeps a live value that reused the restored timestamp', function () {
      const { app, clock } = restoreAfterReboot()
      ingest(
        app,
        valueDelta(SELF, 'environment.depth.belowKeel', 3.9, timestamp)
      )

      expect(setClock(app, clock, 3 * HOUR_MS)).to.equal(true)
      expect(fullTreeDepth(app)).to.equal(3.9)
      expect(cachedPaths(app, SELF)).to.deep.equal([
        { path: 'environment.depth.belowKeel', value: 3.9 }
      ])
    })

    it('drops a restored tree value that a cache-only write reused the timestamp of', function () {
      const { app, clock } = restoreAfterReboot()
      // A v2 delta reaches the cache but not the data tree.
      app.deltaCache.ingestDelta(
        valueDelta(SELF, 'environment.depth.belowKeel', 3.9, timestamp)
      )

      expect(setClock(app, clock, 3 * HOUR_MS)).to.equal(true)
      expect(fullTreeDepth(app)).to.equal(undefined)
      expect(cachedPaths(app, SELF)).to.deep.equal([
        { path: 'environment.depth.belowKeel', value: 3.9 }
      ])
    })

    it('keeps waiting while the clock runs evenly', function () {
      const { app, clock } = restoreAfterReboot()

      expect(setClock(app, clock, 0)).to.equal(false)
      expect(cachedPaths(app, SELF)).to.have.length(2)
    })

    it('ages restored vessels by their real time once the clock is set', function () {
      // A computer without a real-time clock can boot to a time long
      // before the targets were last seen.
      const bootClockBehindMs = 30 * 24 * HOUR_MS
      const seenAt = Date.now() - 5 * MINUTE_MS
      const { app, clock } = restoreAfterReboot([
        valueDelta(
          OTHER,
          'navigation.speedOverGround',
          3.1,
          new Date(seenAt).toISOString()
        )
      ])
      clock.restoredAt -= bootClockBehindMs
      for (const store of [
        app.deltaCache.lastModifieds,
        (app.signalk as FullSignalK).lastModifieds
      ]) {
        store[SELF] = clock.restoredAt
        store[OTHER] = clock.restoredAt
      }
      clock.contexts.get(SELF)!.lastModified = clock.restoredAt
      clock.contexts.get(OTHER)!.lastModified = clock.restoredAt

      expect(setClock(app, clock, bootClockBehindMs)).to.equal(false)

      for (const store of [
        app.deltaCache.lastModifieds,
        (app.signalk as FullSignalK).lastModifieds
      ]) {
        expect(store[OTHER]).to.equal(seenAt)
        expect(store[SELF]).to.equal(clock.restoredAt + bootClockBehindMs)
      }
    })
  })

  describe('over several restarts', function () {
    const SETTINGS = { restoreOwnData: true, restoreOtherVessels: true }
    const FUEL = 'tanks.fuel.0.currentLevel'

    async function restart(app: DeltaCachePersistenceApp) {
      await saveDeltaCache(app)
      const next = makeApp(SETTINGS)
      restoreDeltaCache(next)
      return next
    }

    function send(
      app: DeltaCachePersistenceApp,
      context: string,
      pathName: string,
      value: unknown,
      $source = 'can0.35'
    ) {
      const timestamp = new Date().toISOString()
      app.deltaCache.onValue({
        context,
        path: pathName,
        value,
        $source,
        timestamp,
        isMeta: false
      } as unknown as Parameters<DeltaCache['onValue']>[0])
      ;(app.signalk as FullSignalK).addDelta(
        valueDelta(context, pathName, value, timestamp, $source)
      )
    }

    function treeFuel(app: DeltaCachePersistenceApp) {
      return (app.signalk as FullSignalK).retrieve().vessels[
        'urn:mrn:imo:mmsi:230000001'
      ]?.tanks?.fuel?.['0']?.currentLevel?.value
    }

    it('keeps a value whose source went quiet over one restart only', async function () {
      const first = makeApp(SETTINGS)
      send(first, SELF, FUEL, 0.62)

      const second = await restart(first)
      expect(cachedPaths(second, SELF)).to.deep.equal([
        { path: FUEL, value: 0.62 }
      ])
      expect(treeFuel(second)).to.equal(0.62)

      const third = await restart(second)
      expect(cachedPaths(third, SELF)).to.deep.equal([])
      expect(treeFuel(third)).to.equal(undefined)
    })

    it('keeps a value over every restart while its source keeps sending', async function () {
      let app = makeApp(SETTINGS)
      for (const level of [0.62, 0.61, 0.6]) {
        send(app, SELF, FUEL, level)
        app = await restart(app)
        expect(cachedPaths(app, SELF)).to.deep.equal([
          { path: FUEL, value: level }
        ])
        expect(treeFuel(app)).to.equal(level)
      }
    })

    it('does not bring back a value its source withdrew', async function () {
      const first = makeApp(SETTINGS)
      send(first, SELF, FUEL, 0.62)
      send(first, SELF, FUEL, null)

      const second = await restart(first)
      expect(cachedPaths(second, SELF)).to.deep.equal([])
      expect(treeFuel(second)).to.equal(undefined)
    })

    it('does not bring back a restored value withdrawn after the restart', async function () {
      const first = makeApp(SETTINGS)
      send(first, SELF, FUEL, 0.62)
      const second = await restart(first)
      send(second, SELF, FUEL, null)

      const third = await restart(second)
      expect(cachedPaths(third, SELF)).to.deep.equal([])
    })

    it('saves a live source in place of a restored one', async function () {
      const first = makeApp(SETTINGS)
      send(first, SELF, FUEL, 0.62, 'can0.35')
      const second = await restart(first)
      send(second, SELF, FUEL, 0.58, 'nmea0.II')

      const third = await restart(second)
      expect(cachedPaths(third, SELF)).to.deep.equal([
        { path: FUEL, value: 0.58 }
      ])
    })

    it('lets another vessel that stopped reporting go after one restart', async function () {
      const first = makeApp(SETTINGS)
      send(first, OTHER, 'navigation.speedOverGround', 3.1)
      send(first, OTHER, '', { name: 'Havfrue' })

      const second = await restart(first)
      expect(cachedPaths(second, OTHER)).to.have.length(2)

      const third = await restart(second)
      expect(cachedPaths(third, OTHER)).to.deep.equal([])
    })

    it('starts clean after a restart with no data', async function () {
      const first = makeApp(SETTINGS)
      send(first, SELF, FUEL, 0.62)
      const second = await restart(first)

      // Restart with no data stops without saving.
      const third = makeApp(SETTINGS)
      restoreDeltaCache(third)
      expect(cachedPaths(second, SELF)).to.have.length(1)
      expect(cachedPaths(third, SELF)).to.deep.equal([])
    })
  })

  it('starts empty when the saved file is broken', function () {
    fs.mkdirSync(path.dirname(deltaCacheFilePath(configPath)), {
      recursive: true
    })
    fs.writeFileSync(deltaCacheFilePath(configPath), '[{"context":')
    const app = makeApp({ restoreOwnData: true })
    const errors: unknown[] = []
    const consoleError = console.error
    console.error = (...args: unknown[]) => errors.push(args)
    try {
      restoreDeltaCache(app)
    } finally {
      console.error = consoleError
    }
    expect(cachedPaths(app, SELF)).to.deep.equal([])
    expect(errors).to.have.length(1)
    expect(fs.existsSync(deltaCacheFilePath(configPath))).to.equal(false)
  })
})

const CALLBACK_WAIT_MS = 10 * 1000
const CALLBACK_POLL_MS = 50

async function waitUntil(condition: () => boolean, what: string) {
  const deadline = Date.now() + CALLBACK_WAIT_MS
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${what}`)
    }
    await new Promise((resolve) => setTimeout(resolve, CALLBACK_POLL_MS))
  }
}

describe('delta cache persistence across a server restart', function () {
  this.timeout(SERVER_START_TIMEOUT)

  async function restartedValue(restoreOwnData: boolean) {
    const first = await startServer({ restoreOwnData })
    await first.sendDelta('tanks.fuel.0.currentLevel', 0.62)
    await first.stop()

    const port = await freeport()
    const second = await startServerP(port, false, {
      settings: { interfaces: { plugins: true }, restoreOwnData }
    })
    try {
      const res = await fetch(
        `http://localhost:${port}/signalk/v1/api/vessels/self/tanks/fuel/0/currentLevel`
      )
      if (res.status === 404) {
        return undefined
      }
      expect(res.status).to.equal(200)
      return (await res.json()).value
    } finally {
      await second.stop()
    }
  }

  describe('over a chain of restarts', function () {
    const FUEL_URL = '/signalk/v1/api/vessels/self/tanks/fuel/0/currentLevel'
    const settings = { interfaces: { plugins: true }, restoreOwnData: true }

    async function startNext() {
      const port = await freeport()
      const server = await startServerP(port, false, { settings })
      const host = `http://localhost:${port}`
      return {
        stop: () => server.stop(),
        sendFuel: (value: number | null) =>
          fetch(`${host}/signalk/v1/api/_test/delta`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              updates: [
                { values: [{ path: 'tanks.fuel.0.currentLevel', value }] }
              ]
            })
          }),
        fuel: async () => {
          const res = await fetch(`${host}${FUEL_URL}`)
          if (res.status === 404) {
            return undefined
          }
          expect(res.status).to.equal(200)
          return (await res.json()).value
        }
      }
    }

    async function firstRun(
      send: (s: Awaited<ReturnType<typeof startServer>>) => Promise<unknown>
    ) {
      const first = await startServer({ restoreOwnData: true })
      await send(first)
      await first.stop()
    }

    it('forgets a value its source stopped sending after one restart', async function () {
      await firstRun((s) => s.sendDelta('tanks.fuel.0.currentLevel', 0.62))

      const second = await startNext()
      try {
        expect(await second.fuel()).to.equal(0.62)
      } finally {
        await second.stop()
      }

      const third = await startNext()
      try {
        expect(await third.fuel()).to.equal(undefined)
      } finally {
        await third.stop()
      }
    })

    it('keeps a value its source keeps sending', async function () {
      await firstRun((s) => s.sendDelta('tanks.fuel.0.currentLevel', 0.62))

      const second = await startNext()
      try {
        await second.sendFuel(0.6)
      } finally {
        await second.stop()
      }

      const third = await startNext()
      try {
        expect(await third.fuel()).to.equal(0.6)
      } finally {
        await third.stop()
      }
    })

    it('does not bring back a value its source withdrew', async function () {
      await firstRun(async (s) => {
        await s.sendDelta('tanks.fuel.0.currentLevel', 0.62)
        await s.sendDelta(
          'tanks.fuel.0.currentLevel',
          null as unknown as number
        )
      })

      const second = await startNext()
      try {
        expect(await second.fuel()).to.equal(undefined)
      } finally {
        await second.stop()
      }
    })
  })

  describe('for a client that subscribes after the restart', function () {
    const FUEL = 'tanks.fuel.0.currentLevel'

    function firstSubscribedValue(port: number) {
      const ws = new WebSocket(
        `ws://localhost:${port}/signalk/v1/stream?subscribe=none`
      )
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for the restored value')),
          CALLBACK_WAIT_MS
        )
        ws.on('open', () =>
          ws.send(
            JSON.stringify({
              context: 'vessels.self',
              subscribe: [{ path: FUEL }]
            })
          )
        )
        ws.on('message', (data) => {
          const value = JSON.parse(data.toString()).updates?.[0]?.values?.find(
            (pv: { path: string }) => pv.path === FUEL
          )
          if (value) {
            clearTimeout(timer)
            resolve(value.value)
          }
        })
        ws.on('error', reject)
      }).finally(() => ws.close())
    }

    it('replays a restored value to an explicit subscription', async function () {
      const first = await startServer({ restoreOwnData: true })
      await first.sendDelta(FUEL, 0.62)
      await first.stop()

      const port = await freeport()
      const second = await startServerP(port, false, {
        settings: { interfaces: { plugins: true }, restoreOwnData: true }
      })
      try {
        expect(await firstSubscribedValue(port)).to.equal(0.62)
      } finally {
        await second.stop()
      }
    })
  })

  it('removes a file saved earlier when stopping with no data', async function () {
    const { server, stop } = await startServer({ restoreOwnData: true })
    const filePath = deltaCacheFilePath(server.app.config.configPath)
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, '{}')
      await server.stop(undefined, { saveCachedValues: false })
      expect(fs.existsSync(filePath)).to.equal(false)
    } finally {
      await stop()
      fs.rmSync(filePath, { force: true })
    }
  })

  it('reports the maximum age in use when the setting is invalid', async function () {
    const { host, stop } = await startServer({
      restoreOwnData: true,
      restoreMaxAgeMinutes: -5
    })
    try {
      const res = await fetch(`${host}/skServer/settings`)
      expect(res.status).to.equal(200)
      expect((await res.json()).restoreMaxAgeMinutes).to.equal(60)
    } finally {
      await stop()
    }
  })

  it('serves own vessel values saved by the previous run', async function () {
    expect(await restartedValue(true)).to.equal(0.62)
  })

  it('starts empty when turned off', async function () {
    expect(await restartedValue(false)).to.equal(undefined)
  })

  async function savedAfterRestartRequest(body?: object) {
    const { server, host, sendDelta, stop } = await startServer({
      restoreOwnData: true
    })
    const filePath = deltaCacheFilePath(server.app.config.configPath)
    try {
      await sendDelta('tanks.fuel.0.currentLevel', 0.62)
      server.app.securityStrategy.allowRestart = () => true
      let restartCalled = false
      let requested: StopOptions | undefined
      // The real restart exits the process; stop the server in its place.
      server.app.stopAndExit = (options: StopOptions) => {
        restartCalled = true
        requested = options
      }
      const res = await fetch(`${host}/skServer/restart`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body)
      })
      expect(res.status).to.equal(200)
      await waitUntil(() => restartCalled, 'the restart')
      expect(requested).to.be.an('object')
      await server.stop(undefined, requested)
      return fs.existsSync(filePath)
    } finally {
      await stop()
      fs.rmSync(filePath, { force: true })
    }
  }

  it('keeps data over a restart by default', async function () {
    expect(await savedAfterRestartRequest()).to.equal(true)
  })

  it('restarts with no data when asked', async function () {
    expect(await savedAfterRestartRequest({ keepData: false })).to.equal(false)
  })

  it('saves nothing when settings are reloaded in-process', async function () {
    const { server, sendDelta, stop } = await startServer({
      restoreOwnData: true
    })
    try {
      await sendDelta('tanks.fuel.0.currentLevel', 0.62)
      const start = server.start.bind(server)
      let restarted: Promise<unknown> | undefined
      server.start = () => {
        restarted = start()
        return restarted
      }
      server.reload(undefined)
      await waitUntil(() => restarted !== undefined, 'the reload to start')
      await restarted
      expect(
        fs.existsSync(deltaCacheFilePath(server.app.config.configPath))
      ).to.equal(false)
    } finally {
      await stop()
      fs.rmSync(deltaCacheFilePath(server.app.config.configPath), {
        force: true
      })
    }
  })
})
