const chai = require('chai')
chai.Should()
chai.use(require('chai-things'))
chai.use(require('@signalk/signalk-schema').chaiModule)
const _ = require('lodash')
import { startServer } from './ts-servertestutilities'

const testDelta = {
  context: 'vessels.self',
  updates: [
    {
      timestamp: '2014-05-03T09:14:11.100Z',
      values: [
        {
          path: 'navigation.trip.log',
          value: 43374
        }
      ]
    },
    {
      timestamp: '2014-05-03T09:14:11.099Z',
      values: [
        {
          path: 'imaginary.path',
          value: 17404540
        }
      ]
    },
    {
      timestamp: '2014-05-03T09:14:11.098Z',
      values: [
        {
          path: 'navigation.courseOverGroundTrue',
          value: 172.9
        }
      ]
    },
    {
      timestamp: '2014-05-03T09:14:11.097Z',
      values: [
        {
          path: 'navigation.speedOverGround',
          value: 3.85
        }
      ]
    },
    {
      timestamp: '2014-05-03T09:14:11.096Z',
      $source: 'defaults',
      values: [
        {
          path: '',
          value: { name: 'TestBoat' }
        }
      ]
    }
  ]
}

const expectedOrder = [
  {
    context:
      'vessels.urn:mrn:signalk:uuid:2204ae24-c944-5ffe-8d1d-4d411c9cea2e',
    updates: [
      {
        $source: 'deltaFromHttp',
        timestamp: '2014-05-03T09:14:11.096Z',
        values: [
          {
            path: '',
            value: {
              name: 'TestBoat'
            }
          }
        ]
      }
    ]
  },
  {
    context:
      'vessels.urn:mrn:signalk:uuid:2204ae24-c944-5ffe-8d1d-4d411c9cea2e',
    updates: [
      {
        $source: 'deltaFromHttp',
        timestamp: '2014-05-03T09:14:11.097Z',
        values: [
          {
            path: 'navigation.speedOverGround',
            value: 3.85
          }
        ]
      }
    ]
  },
  {
    context:
      'vessels.urn:mrn:signalk:uuid:2204ae24-c944-5ffe-8d1d-4d411c9cea2e',
    updates: [
      {
        $source: 'deltaFromHttp',
        timestamp: '2014-05-03T09:14:11.098Z',
        values: [
          {
            path: 'navigation.courseOverGroundTrue',
            value: 172.9
          }
        ]
      }
    ]
  },
  {
    context:
      'vessels.urn:mrn:signalk:uuid:db826a2c-c80a-4f69-8199-a83e41f45127',
    updates: [
      {
        $source: 'deltaFromHttp',
        timestamp: '2014-05-03T09:14:11.099Z',
        values: [
          {
            path: 'imaginary.path',
            value: 17404540
          }
        ]
      }
    ]
  },
  {
    context:
      'vessels.urn:mrn:signalk:uuid:2204ae24-c944-5ffe-8d1d-4d411c9cea2e',
    updates: [
      {
        $source: 'deltaFromHttp',
        timestamp: '2014-05-03T09:14:11.100Z',
        values: [
          {
            path: 'navigation.trip.log',
            value: 43374
          }
        ]
      }
    ]
  },
  {
    context:
      'vessels.urn:mrn:signalk:uuid:2204ae24-c944-5ffe-8d1d-4d411c9cea2e',
    updates: [
      {
        $source: 'defaults',
        timestamp: '2018-06-14T18:19:39.083Z',
        values: [
          {
            path: '',
            value: {
              uuid: 'urn:mrn:signalk:uuid:2204ae24-c944-5ffe-8d1d-4d411c9cea2e'
            }
          }
        ]
      }
    ]
  }
]

// Mirrors scheduleLivePreferredEmit's debounce in src/deltacache.ts.
const EMIT_DEBOUNCE_MS = 1000
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The server publishes each connection's delta rates under providers.<id>
// on a timer, so whether they are cached yet depends on startup timing.
const RATES_SOURCE = 'signalk-server'
const isRateDelta = (delta) => delta.updates[0].$source === RATES_SOURCE

describe('Deltacache', () => {
  let doStop, theServer, doSendADelta

  before(() =>
    startServer().then((s) => {
      const { sendADelta, stop, server } = s
      doStop = stop
      theServer = server
      doSendADelta = sendADelta
      return sendADelta(testDelta)
    })
  )

  after(() => doStop())

  it('returns valid full tree', function () {
    const fullTree = theServer.app.deltaCache.buildFull(null, [])

    const self = _.get(fullTree, fullTree.self)
    self.should.have.nested.property('navigation.trip.log.value', 43374)
    self.should.have.nested.property('imaginary.path.value', 17404540)
    self.should.have.nested.property(
      'navigation.courseOverGroundTrue.value',
      172.9
    )
    self.should.have.nested.property('navigation.speedOverGround.value', 3.85)
    self.should.have.nested.property('name', 'TestBoat')

    delete self.imaginary
    delete self.navigation.course //FIXME until in schema
    delete self.providers
    fullTree.should.be.validSignalK
  })

  it('deltas ordered properly', function () {
    var deltas = theServer.app.deltaCache
      .getCachedDeltas(() => true, null)
      .filter((delta) => delta.updates[0].$source !== 'courseApi')
      .filter((delta) => !isRateDelta(delta))
    // console.log(JSON.stringify(deltas, null, 2))
    deltas.length.should.equal(expectedOrder.length)
    for (var i = 0; i < expectedOrder.length; i++) {
      if (!deltas[i].updates[0].meta) {
        deltas[i].updates[0].values[0].path.should.equal(
          expectedOrder[i].updates[0].values[0].path
        )
      } else {
        deltas[i].updates[0].meta[0].path.should.equal(
          expectedOrder[i].updates[0].meta[0].path
        )
      }
    }
  })

  it('returns /sources correctly', function () {
    const fullTree = theServer.app.deltaCache.buildFull(null, ['sources'])
    const self = _.get(fullTree, fullTree.self)
    delete self.imaginary
    delete self.navigation.course //FIXME until in schema
    delete self.providers
    delete fullTree.sources[RATES_SOURCE]
    fullTree.should.be.validSignalK
    fullTree.sources.should.deep.equal({
      defaults: {},
      deltaFromHttp: {}
    })
  })

  it('ingestDelta stores all sources in cache', function () {
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'gps.primary',
          timestamp: '2024-01-15T10:30:00.000Z',
          values: [
            {
              path: 'navigation.magneticVariation',
              value: 0.12
            }
          ]
        }
      ]
    })
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'gps.backup',
              timestamp: '2024-01-15T10:30:01.000Z',
              values: [
                {
                  path: 'navigation.magneticVariation',
                  value: 0.13
                }
              ]
            }
          ]
        })
      )
      .then(() => {
        // Both sources should be in the cache (ingestDelta stores all)
        const selfId = theServer.app.selfId
        const leaf = _.get(theServer.app.deltaCache.cache, [
          'vessels',
          selfId,
          'navigation',
          'magneticVariation'
        ])
        leaf.should.have.property('gps.primary')
        leaf.should.have.property('gps.backup')
        leaf['gps.primary'].value.should.equal(0.12)
        leaf['gps.backup'].value.should.equal(0.13)
      })
  })

  it('ingestDelta stamps sourceMeta freshness for every source', function () {
    // The priority engine drops non-winner deltas before they reach
    // fullsignalk.addUpdate (the other sourceMeta stamper). Without
    // ingestDelta also stamping, filtered-out sources would age out
    // and badge Offline in admin Priority Groups despite the cache
    // holding fresh data for them. Both sources sent above should
    // therefore have a sourceMeta entry now.
    const sourceMeta = theServer.app.signalk.sourceMeta
    sourceMeta.should.have.property('gps.primary')
    sourceMeta.should.have.property('gps.backup')
    sourceMeta['gps.primary'].lastSeen.should.be.above(0)
    sourceMeta['gps.backup'].lastSeen.should.be.above(0)
  })

  it('ingestDelta drops a delta whose context is a prototype key', function () {
    const deltaCache = theServer.app.deltaCache
    deltaCache.ingestDelta({
      context: '__proto__',
      updates: [
        {
          $source: 'poc',
          timestamp: '2024-01-15T10:30:02.000Z',
          values: [{ path: 'pocPollutedFlag', value: 'pwned' }]
        }
      ]
    })
    // chai's have.property walks the prototype chain, so a polluted
    // Object.prototype would make this bare object appear to have the key.
    ;({}).should.not.have.property('pocPollutedFlag')
  })

  it('ingestDelta drops a delta whose path is a prototype key', function () {
    const deltaCache = theServer.app.deltaCache
    deltaCache.ingestDelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'poc',
          timestamp: '2024-01-15T10:30:03.000Z',
          values: [{ path: '__proto__.enabled', value: true }]
        }
      ]
    })
    ;({}).should.not.have.property('enabled')
  })

  it('onValue drops a delta whose context is a prototype key', function () {
    const deltaCache = theServer.app.deltaCache
    deltaCache.onValue({
      context: '__proto__',
      path: 'pocPollutedFlag2',
      value: 'pwned',
      $source: 'poc',
      timestamp: '2024-01-15T10:30:04.000Z',
      isMeta: false
    })
    ;({}).should.not.have.property('pocPollutedFlag2')
  })

  it('onValue drops a delta whose $source is a prototype key', function () {
    const deltaCache = theServer.app.deltaCache
    deltaCache.onValue({
      context: 'vessels.self',
      path: 'pocSourceProto',
      value: { polluted: 1 },
      $source: '__proto__',
      timestamp: '2024-01-15T10:30:05.000Z',
      isMeta: false
    })
    chai
      .expect(_.has(deltaCache.cache, ['vessels', 'self', 'pocSourceProto']))
      .to.equal(false)
  })

  it('ingestDelta drops a delta whose $source is a prototype key', function () {
    const deltaCache = theServer.app.deltaCache
    deltaCache.ingestDelta({
      context: 'vessels.self',
      updates: [
        {
          $source: '__proto__',
          timestamp: '2024-01-15T10:30:06.000Z',
          values: [{ path: 'pocSourceProto2', value: 1 }]
        }
      ]
    })
    ;({}).should.not.have.property('lastSeen')
    chai
      .expect(_.has(deltaCache.cache, ['vessels', 'self', 'pocSourceProto2']))
      .to.equal(false)
  })

  it('ingestDelta stamps a toString $source as an own sourceMeta entry', function () {
    const toString = Object.prototype.toString
    const deltaCache = theServer.app.deltaCache
    deltaCache.ingestDelta({
      context: 'vessels.pocToString',
      updates: [
        {
          $source: 'toString',
          timestamp: '2024-01-15T10:30:07.000Z',
          values: [{ path: 'pocSourceToString', value: 1 }]
        }
      ]
    })
    const sourceMeta = theServer.app.signalk.sourceMeta
    chai.expect(Object.hasOwn(sourceMeta, 'toString')).to.equal(true)
    chai.expect(Object.hasOwn(toString, 'lastSeen')).to.equal(false)
    delete sourceMeta.toString
    deltaCache.deleteContext('vessels.pocToString')
  })

  it('getCachedDeltas fans out unrouted multi-source paths', function () {
    // With no priority configuration, every cached source is delivered
    // — preferredSources stays empty for unrouted paths so the
    // bootstrap snapshot mirrors what the live unfiltered stream
    // produces. (Earlier the test asserted last-writer-wins dedup,
    // but that was an artefact of preferredSources being written
    // before the engine's routesPath gate was wired up; the gate
    // now correctly skips paths the user hasn't priorited.)
    const selfContext = 'vessels.' + theServer.app.selfId
    const cachedDeltas = theServer.app.deltaCache.getCachedDeltas(
      (d) => d.context === selfContext,
      null
    )
    const magVarDeltas = cachedDeltas.filter(
      (d) =>
        d.updates[0].values &&
        d.updates[0].values[0].path === 'navigation.magneticVariation'
    )
    magVarDeltas.length.should.equal(2)
    const sources = magVarDeltas.map((d) => d.updates[0].$source).sort()
    sources.should.deep.equal(['gps.backup', 'gps.primary'])
  })

  it('buildFull includes all sources in values object', function () {
    const fullTree = theServer.app.deltaCache.buildFull(null, [])
    const self = _.get(fullTree, fullTree.self)
    const magVar = self.navigation.magneticVariation
    // Top-level value should exist
    magVar.should.have.property('value')
    // Both sources should appear in .values
    magVar.should.have.property('values')
    magVar.values.should.have.property('gps.primary')
    magVar.values.should.have.property('gps.backup')
  })

  it('getCachedDeltas with sourcePolicy=all returns all sources per path', function () {
    const selfContext = 'vessels.' + theServer.app.selfId
    const allDeltas = theServer.app.deltaCache.getCachedDeltas(
      (d) => d.context === selfContext,
      null,
      undefined,
      'all'
    )
    const magVarDeltas = allDeltas.filter(
      (d) =>
        d.updates[0].values &&
        d.updates[0].values[0].path === 'navigation.magneticVariation'
    )
    // Should return deltas from both sources
    magVarDeltas.length.should.equal(2)
    const sources = magVarDeltas.map((d) => d.updates[0].$source).sort()
    sources.should.deep.equal(['gps.backup', 'gps.primary'])
  })

  it('getCachedDeltasForContexts over getMatchingContexts equals getCachedDeltas', function () {
    // subscribe enumerates matching contexts once and reuses them across
    // paths — the split path must return exactly what the single-call
    // path does, for every key mode (all paths, root values, one path)
    const selfContext = 'vessels.' + theServer.app.selfId
    const contextFilter = (d) => d.context === selfContext
    const cache = theServer.app.deltaCache

    for (const key of [undefined, '', 'navigation.speedOverGround']) {
      const direct = cache.getCachedDeltas(contextFilter, null, key)
      const viaContexts = cache.getCachedDeltasForContexts(
        cache.getMatchingContexts(contextFilter),
        null,
        key
      )
      direct.length.should.be.greaterThan(0)
      viaContexts.should.deep.equal(direct)
    }

    cache.getMatchingContexts(() => false).should.deep.equal([])
    cache
      .getCachedDeltasForContexts(cache.getMatchingContexts(() => false))
      .should.deep.equal([])
  })

  it('getMultiSourcePaths excludes notifications', function () {
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'i70.a',
          timestamp: '2024-01-15T10:30:00.000Z',
          values: [
            {
              path: 'notifications.instrument.AISConnectionLost',
              value: { state: 'alarm', message: 'AIS lost' }
            }
          ]
        }
      ]
    })
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'i70.b',
              timestamp: '2024-01-15T10:30:01.000Z',
              values: [
                {
                  path: 'notifications.instrument.AISConnectionLost',
                  value: { state: 'alarm', message: 'AIS lost' }
                }
              ]
            }
          ]
        })
      )
      .then(() => {
        const paths = theServer.app.deltaCache.getMultiSourcePaths()
        paths.should.not.have.property(
          'notifications.instrument.AISConnectionLost'
        )
        for (const path of Object.keys(paths)) {
          path.startsWith('notifications').should.equal(false)
        }
      })
  })

  it('removePath forgets every source of one path and nothing else', function () {
    const context = theServer.app.selfContext
    for (const path of ['alerts.probe.removed', 'alerts.probe.kept']) {
      for (const $source of ['n2k.a', 'n2k.b']) {
        theServer.app.deltaCache.onValue({
          context,
          $source,
          source: { label: $source },
          timestamp: '2024-01-15T10:30:00.000Z',
          path,
          value: { priority: 'alarm', state: 'normal' }
        })
      }
    }

    theServer.app.deltaCache.removePath(context, 'alerts.probe.removed')

    const cachedPaths = theServer.app.deltaCache
      .getCachedDeltas((d) => d.context === context, null)
      .flatMap((d) => d.updates[0].values ?? [])
      .map((v) => v.path)
    cachedPaths.should.not.include('alerts.probe.removed')
    cachedPaths.should.include('alerts.probe.kept')
  })

  function cachedPathsOf(context) {
    return theServer.app.deltaCache
      .getCachedDeltas((d) => d.context === context, null)
      .flatMap((d) => d.updates[0].values ?? [])
      .map((v) => v.path)
  }

  function cacheNested(context, paths) {
    for (const path of paths) {
      for (const $source of ['n2k.a', 'n2k.b']) {
        theServer.app.deltaCache.onValue({
          context,
          $source,
          source: { label: $source },
          timestamp: '2024-01-15T10:30:00.000Z',
          path,
          value: { priority: 'alarm', state: 'normal' }
        })
      }
    }
  }

  it('removePath of a parent keeps the paths nested under it', function () {
    const context = theServer.app.selfContext
    cacheNested(context, ['alerts.nestA.parent', 'alerts.nestA.parent.child'])

    theServer.app.deltaCache.removePath(context, 'alerts.nestA.parent')

    const cachedPaths = cachedPathsOf(context)
    cachedPaths.should.not.include('alerts.nestA.parent')
    cachedPaths.should.include('alerts.nestA.parent.child')
  })

  it('removePath of a child keeps the parent path it sits under', function () {
    const context = theServer.app.selfContext
    cacheNested(context, ['alerts.nestB.parent', 'alerts.nestB.parent.child'])

    theServer.app.deltaCache.removePath(context, 'alerts.nestB.parent.child')

    const cachedPaths = cachedPathsOf(context)
    cachedPaths.should.include('alerts.nestB.parent')
    cachedPaths.should.not.include('alerts.nestB.parent.child')
  })

  it('removePath ignores a path the cache does not hold', function () {
    const context = theServer.app.selfContext
    ;(() =>
      theServer.app.deltaCache.removePath(
        context,
        'alerts.__proto__.missing'
      )).should.not.throw()
    ;(() =>
      theServer.app.deltaCache.removePath(
        'vessels.unknown',
        'alerts.probe.missing'
      )).should.not.throw()
  })

  it('getMultiSourcePaths excludes alerts', function () {
    // Seeded straight into the cache: the alerts API takes alerts.* values out
    // of the delta chain, so a delta sent to the server never reaches here
    // under two sources, and would pass this test without the exemption.
    const alertValue = {
      priority: 'alarm',
      state: 'unacknowledged',
      message: 'Oil pressure low'
    }
    for (const $source of ['n2k.a', 'n2k.b']) {
      theServer.app.deltaCache.onValue({
        context: theServer.app.selfContext,
        $source,
        source: { label: $source },
        timestamp: '2024-01-15T10:30:00.000Z',
        path: 'alerts.propulsion.port.oilPressureLow',
        value: alertValue
      })
    }

    for (const $source of ['n2k.a', 'n2k.b']) {
      theServer.app.deltaCache.onValue({
        context: theServer.app.selfContext,
        $source,
        source: { label: $source },
        timestamp: '2024-01-15T10:30:00.000Z',
        path: 'environment.wind.speedApparent',
        value: 4.2
      })
    }

    const paths = theServer.app.deltaCache.getMultiSourcePaths()
    // Control: the same seeding on a measurement path does show up, so an
    // absent alerts path means the exemption, not a test that seeds nothing.
    paths.should.have.property('environment.wind.speedApparent')
    paths.should.not.have.property('alerts.propulsion.port.oilPressureLow')
    for (const path of Object.keys(paths)) {
      path.startsWith('alerts').should.equal(false)
    }
  })

  it('getSelfPathPublishers excludes alerts', function () {
    for (const $source of ['n2k.a', 'n2k.b']) {
      theServer.app.deltaCache.onValue({
        context: theServer.app.selfContext,
        $source,
        source: { label: $source },
        timestamp: '2024-01-15T10:30:00.000Z',
        path: 'alerts.probe.selfpath',
        value: { priority: 'alarm', message: 'probe' }
      })
      theServer.app.deltaCache.onValue({
        context: theServer.app.selfContext,
        $source,
        source: { label: $source },
        timestamp: '2024-01-15T10:30:00.000Z',
        path: 'environment.probe.selfpath',
        value: 3.4
      })
    }

    const publishers = theServer.app.deltaCache.getSelfPathPublishers()
    // Control: the same seeding on a measurement path does surface, so the
    // absent alerts path is the exemption rather than seeding that went astray.
    publishers.should.have.property('environment.probe.selfpath')
    publishers.should.not.have.property('alerts.probe.selfpath')
  })

  it('getReconciledGroups excludes alerts', function () {
    const settings = theServer.app.config.settings
    const previousGroups = settings.priorityGroups
    try {
      for (const $source of ['groups.a', 'groups.b']) {
        theServer.app.deltaCache.onValue({
          context: theServer.app.selfContext,
          $source,
          source: { label: $source },
          timestamp: '2024-01-15T10:30:00.000Z',
          path: 'alerts.probe.groups',
          value: { priority: 'alarm', message: 'probe' }
        })
        theServer.app.deltaCache.onValue({
          context: theServer.app.selfContext,
          $source,
          source: { label: $source },
          timestamp: '2024-01-15T10:30:00.000Z',
          path: 'environment.probe.groups',
          value: 3.4
        })
      }
      // Reconciled groups are built from the saved groups, so without one
      // there is nothing to be included in and the assertion proves nothing.
      settings.priorityGroups = [
        { id: 'alerts.exemption.group', sources: ['groups.a', 'groups.b'] }
      ]

      const grouped = theServer.app.deltaCache
        .getReconciledGroups()
        .flatMap((group) => group.paths ?? [])
      grouped.should.include('environment.probe.groups')
      grouped.should.not.include('alerts.probe.groups')
    } finally {
      settings.priorityGroups = previousGroups
    }
  })

  it('getMultiSourcePaths ignores a persisted override on an alerts path', function () {
    for (const path of ['alerts.probe.persisted', 'environment.probe.wind']) {
      for (const $source of ['n2k.a', 'n2k.b']) {
        theServer.app.deltaCache.onValue({
          context: theServer.app.selfContext,
          $source,
          source: { label: $source },
          timestamp: '2024-01-15T10:30:00.000Z',
          path,
          value: path.startsWith('alerts') ? { priority: 'alarm' } : 4.2
        })
      }
    }
    const settings = theServer.app.config.settings
    const previous = settings.priorityOverrides
    settings.priorityOverrides = {
      'alerts.probe.persisted': [
        { sourceRef: 'n2k.a' },
        { sourceRef: 'n2k.b' }
      ],
      'environment.probe.wind': [{ sourceRef: 'n2k.a' }, { sourceRef: 'n2k.b' }]
    }
    try {
      const paths = theServer.app.deltaCache.getMultiSourcePaths()
      paths.should.have.property('environment.probe.wind')
      paths.should.not.have.property('alerts.probe.persisted')
    } finally {
      settings.priorityOverrides = previous
    }
  })

  it('getMultiSourcePaths surfaces fan-out paths even with one publisher', function () {
    // When the user has tagged a path as fan-out (sentinel `*` entry
    // in priorities.json) and only one source is currently emitting,
    // the path would normally drop below the multi-source threshold
    // and disappear from the priorities UI. The fan-out branch in
    // getMultiSourcePaths must keep the path in the result so its
    // group affiliation survives.
    const fanOutPath = 'navigation.gnss.satellitesInView'
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'fanout.solo',
          timestamp: '2024-01-15T10:30:02.000Z',
          values: [{ path: fanOutPath, value: 7 }]
        }
      ]
    })
      .then(() => {
        // Stamp the fan-out marker into the running config (simulates
        // a save from the admin UI).
        const settings = theServer.app.config.settings
        if (!settings.priorityOverrides) settings.priorityOverrides = {}
        settings.priorityOverrides[fanOutPath] = [
          { sourceRef: '*', timeout: 0 }
        ]
        // Prime a priority group that lists the live publisher so the
        // fan-out branch can find the matching group and inject all
        // its sources as publishers, anchoring the path back to the
        // group.
        settings.priorityGroups = [
          {
            id: 'fanout.test.group',
            sources: ['fanout.solo', 'fanout.partner']
          }
        ]
        const paths = theServer.app.deltaCache.getMultiSourcePaths()
        paths.should.have.property(fanOutPath)
        paths[fanOutPath].should.include('fanout.solo')
        paths[fanOutPath].should.include('fanout.partner')
      })
      .finally(() => {
        // Always restore so a failing assertion doesn't leak state to
        // subsequent tests.
        const settings = theServer.app.config.settings
        if (settings.priorityOverrides) {
          delete settings.priorityOverrides[fanOutPath]
        }
        delete settings.priorityGroups
      })
  })

  it('getReconciledGroups attaches a source to at most one group', function () {
    // Reproduces the "Saving priorities settings failed!" bug: when
    // a new source publishes BOTH a path covered by a saved group
    // (so it gets added as a newcomer) AND a path published by other
    // unsaved sources (so it would otherwise also surface as part of
    // an "unsaved residue" connected component), the source must end
    // up in only one reconciled group. Otherwise the save validator
    // — which forbids the same source in two active groups — rejects
    // the payload and the user can't save.
    const PATH_GROUPED = 'environment.depth.shared'
    const PATH_RESIDUE = 'environment.depth.residueOnly'
    const settings = theServer.app.config.settings
    settings.priorityGroups = [
      {
        id: 'savedGroup',
        sources: ['savedA', 'savedB']
      }
    ]
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'savedA',
          timestamp: '2024-02-01T10:00:00.000Z',
          values: [{ path: PATH_GROUPED, value: 1 }]
        }
      ]
    })
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'savedB',
              timestamp: '2024-02-01T10:00:01.000Z',
              values: [{ path: PATH_GROUPED, value: 2 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'newcomerX',
              timestamp: '2024-02-01T10:00:02.000Z',
              values: [{ path: PATH_GROUPED, value: 3 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'newcomerX',
              timestamp: '2024-02-01T10:00:03.000Z',
              values: [{ path: PATH_RESIDUE, value: 4 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'unattachedY',
              timestamp: '2024-02-01T10:00:04.000Z',
              values: [{ path: PATH_RESIDUE, value: 5 }]
            }
          ]
        })
      )
      .then(() => {
        const reconciled = theServer.app.deltaCache.getReconciledGroups()
        const sourceToGroupCount = new Map()
        for (const g of reconciled) {
          for (const s of g.sources) {
            sourceToGroupCount.set(s, (sourceToGroupCount.get(s) || 0) + 1)
          }
        }
        const dups = [...sourceToGroupCount.entries()].filter(([, n]) => n > 1)
        dups.should.deep.equal([])
        // newcomerX was claimed by savedGroup as a newcomer; the
        // residue branch must NOT also create a card containing it.
        const newcomerInSaved = reconciled.find(
          (g) =>
            g.matchedSavedId === 'savedGroup' && g.sources.includes('newcomerX')
        )
        newcomerInSaved.should.not.equal(undefined)
        const newcomerInResidue = reconciled.find(
          (g) => g.matchedSavedId === null && g.sources.includes('newcomerX')
        )
        ;(newcomerInResidue === undefined).should.equal(true)
      })
      .finally(() => {
        delete settings.priorityGroups
      })
  })

  it('getReconciledGroups does not add the same newcomer to two active saved groups', function () {
    // A live publisher that fans out across paths owned by TWO different
    // saved groups must not be added as a newcomer to both. Before the
    // fix, the second group's newcomer loop saw the source as unclaimed
    // (sourceToSavedGroup was never updated when the first group claimed
    // it) and added it again, so the PUT /skServer/priorities validator
    // — a source may belong to at most one active group — rejected the
    // save and the user saw "Saving priorities settings failed!".
    const PATH_A = 'environment.depth.groupA'
    const PATH_B = 'environment.depth.groupB'
    const settings = theServer.app.config.settings
    settings.priorityGroups = [
      {
        id: 'groupA',
        sources: ['savedA1', 'savedA2']
      },
      {
        id: 'groupB',
        sources: ['savedB1', 'savedB2']
      }
    ]
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'savedA1',
          timestamp: '2024-03-01T10:00:00.000Z',
          values: [{ path: PATH_A, value: 1 }]
        }
      ]
    })
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'savedA2',
              timestamp: '2024-03-01T10:00:01.000Z',
              values: [{ path: PATH_A, value: 2 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'savedB1',
              timestamp: '2024-03-01T10:00:02.000Z',
              values: [{ path: PATH_B, value: 3 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'savedB2',
              timestamp: '2024-03-01T10:00:03.000Z',
              values: [{ path: PATH_B, value: 4 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'newcomerDual',
              timestamp: '2024-03-01T10:00:04.000Z',
              values: [{ path: PATH_A, value: 5 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'newcomerDual',
              timestamp: '2024-03-01T10:00:05.000Z',
              values: [{ path: PATH_B, value: 6 }]
            }
          ]
        })
      )
      .then(() => {
        const reconciled = theServer.app.deltaCache.getReconciledGroups()
        const sourceToGroupCount = new Map()
        for (const g of reconciled) {
          for (const s of g.sources) {
            sourceToGroupCount.set(s, (sourceToGroupCount.get(s) || 0) + 1)
          }
        }
        const dups = [...sourceToGroupCount.entries()].filter(([, n]) => n > 1)
        dups.should.deep.equal([])
        const groupsWithNewcomer = reconciled.filter((g) =>
          g.sources.includes('newcomerDual')
        )
        groupsWithNewcomer.length.should.equal(1)
      })
      .finally(() => {
        delete settings.priorityGroups
      })
  })

  it('lets an active group claim a newcomer that an inactive group also publishes', function () {
    // The newcomer loop runs for inactive groups too. An inactive group
    // must not claim a newcomer first and thereby suppress it on a later
    // active group's card: the save validator ignores inactive groups, so
    // an inactive claim is pure downside. With groupA inactive and groupB
    // active, the shared newcomer must surface on the active groupB.
    const PATH_A = 'environment.depth.inactiveGroupA'
    const PATH_B = 'environment.depth.activeGroupB'
    const settings = theServer.app.config.settings
    settings.priorityGroups = [
      {
        id: 'inactiveA',
        sources: ['inactiveA1', 'inactiveA2'],
        inactive: true
      },
      {
        id: 'activeB',
        sources: ['activeB1', 'activeB2']
      }
    ]
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'inactiveA1',
          timestamp: '2024-04-01T10:00:00.000Z',
          values: [{ path: PATH_A, value: 1 }]
        }
      ]
    })
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'inactiveA2',
              timestamp: '2024-04-01T10:00:01.000Z',
              values: [{ path: PATH_A, value: 2 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'activeB1',
              timestamp: '2024-04-01T10:00:02.000Z',
              values: [{ path: PATH_B, value: 3 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'activeB2',
              timestamp: '2024-04-01T10:00:03.000Z',
              values: [{ path: PATH_B, value: 4 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'newcomerShared',
              timestamp: '2024-04-01T10:00:04.000Z',
              values: [{ path: PATH_A, value: 5 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: 'newcomerShared',
              timestamp: '2024-04-01T10:00:05.000Z',
              values: [{ path: PATH_B, value: 6 }]
            }
          ]
        })
      )
      .then(() => {
        const reconciled = theServer.app.deltaCache.getReconciledGroups()
        const activeGroupCount = new Map()
        for (const g of reconciled) {
          if (g.inactive) continue
          for (const s of g.sources) {
            activeGroupCount.set(s, (activeGroupCount.get(s) || 0) + 1)
          }
        }
        const dups = [...activeGroupCount.entries()].filter(([, n]) => n > 1)
        dups.should.deep.equal([])
        const active = reconciled.find((g) => g.matchedSavedId === 'activeB')
        active.should.not.equal(undefined)
        active.sources.should.include('newcomerShared')
      })
      .finally(() => {
        delete settings.priorityGroups
      })
  })

  it('getReconciledGroups collapses a device seen under both numeric and canName refs', function () {
    // Canonicalisation skew (cold boot / UDP gateway that missed the ISO
    // Address Claim): one physical N2K device leaks a stale numeric-src
    // leaf AND a canName leaf on the same path. buildSrcToCanonicalMap is
    // blind because app.signalk.sources has no n2k.canName for the src,
    // but the resolved canName already sits in sourceDeltas keyed by the
    // numeric src. Reconcile must collapse the two onto the canName form
    // so one device does not present two refs across two groups and trip
    // the PUT validator ("a source may belong to at most one active
    // group"). A genuinely different device on the same path must stay
    // separable.
    const PATH = 'environment.depth.canonSkew'
    const NUMERIC = 'canbus0.172'
    const CANNAME = 'canbus0.c0509635e7664732'
    const OTHER = 'canbus0.c0788c00e7e04312'
    const deltaCache = theServer.app.deltaCache
    // The recovered numeric->canName association the late address claim
    // wrote to the per-source delta store (keyed by numeric src). Set it
    // directly rather than via setSourceDelta: setSourceDelta would
    // app.signalk.addDelta() it, backfilling app.signalk.sources and
    // letting the EXISTING buildSrcToCanonicalMap path collapse the ref -
    // which would mask the gap this test exercises. Keeping it out of the
    // sources tree forces the fix's sourceDeltas fallback to do the work.
    deltaCache.sourceDeltas[NUMERIC] = {
      context: 'vessels.self',
      updates: [
        {
          source: {
            label: 'canbus0',
            type: 'NMEA2000',
            canName: 'c0509635e7664732',
            src: '172'
          },
          timestamp: '2024-04-01T10:00:00.000Z',
          values: []
        }
      ]
    }
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: NUMERIC,
          timestamp: '2024-04-01T10:00:01.000Z',
          values: [{ path: PATH, value: 1 }]
        }
      ]
    })
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: CANNAME,
              timestamp: '2024-04-01T10:00:02.000Z',
              values: [{ path: PATH, value: 2 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: OTHER,
              timestamp: '2024-04-01T10:00:03.000Z',
              values: [{ path: PATH, value: 3 }]
            }
          ]
        })
      )
      .then(() => {
        const reconciled = deltaCache.getReconciledGroups()
        const allSources = []
        for (const g of reconciled) {
          for (const s of g.sources) allSources.push(s)
        }
        // The numeric ref must have been rewritten to its canName twin,
        // so it never appears verbatim and the device is a single ref.
        allSources.should.not.include(NUMERIC)
        allSources.filter((s) => s === CANNAME).length.should.equal(1)
        // The genuinely different device stays as its own distinct ref.
        allSources.filter((s) => s === OTHER).length.should.equal(1)
      })
      .finally(() => {
        deltaCache.removeSourceDelta(NUMERIC)
      })
  })

  it('getReconciledGroups keeps two different canName devices separable when both have a stale numeric twin', function () {
    // The two-different-devices invariant under the sourceDeltas fallback:
    // TWO physically-distinct N2K devices each leak a numeric-src leaf AND
    // a canName leaf on the SAME shared path. Each numeric ref must
    // collapse onto ITS OWN canName twin (per-src single canName), and the
    // two devices must remain two separate refs - a label-wide merge would
    // force genuinely-separate devices into one group/source-list.
    const PATH = 'environment.depth.canonSkewPair'
    const NUMERIC_A = 'canbus0.181'
    const CANNAME_A = 'canbus0.c0509635e7664732'
    const NUMERIC_B = 'canbus0.182'
    const CANNAME_B = 'canbus0.c0788c00e7e04312'
    const deltaCache = theServer.app.deltaCache
    deltaCache.sourceDeltas[NUMERIC_A] = {
      context: 'vessels.self',
      updates: [
        {
          source: {
            label: 'canbus0',
            type: 'NMEA2000',
            canName: 'c0509635e7664732',
            src: '181'
          },
          timestamp: '2024-04-02T10:00:00.000Z',
          values: []
        }
      ]
    }
    deltaCache.sourceDeltas[NUMERIC_B] = {
      context: 'vessels.self',
      updates: [
        {
          source: {
            label: 'canbus0',
            type: 'NMEA2000',
            canName: 'c0788c00e7e04312',
            src: '182'
          },
          timestamp: '2024-04-02T10:00:01.000Z',
          values: []
        }
      ]
    }
    return doSendADelta({
      context: 'vessels.self',
      updates: [
        {
          $source: NUMERIC_A,
          timestamp: '2024-04-02T10:00:02.000Z',
          values: [{ path: PATH, value: 1 }]
        }
      ]
    })
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: CANNAME_A,
              timestamp: '2024-04-02T10:00:03.000Z',
              values: [{ path: PATH, value: 2 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: NUMERIC_B,
              timestamp: '2024-04-02T10:00:04.000Z',
              values: [{ path: PATH, value: 3 }]
            }
          ]
        })
      )
      .then(() =>
        doSendADelta({
          context: 'vessels.self',
          updates: [
            {
              $source: CANNAME_B,
              timestamp: '2024-04-02T10:00:05.000Z',
              values: [{ path: PATH, value: 4 }]
            }
          ]
        })
      )
      .then(() => {
        const reconciled = deltaCache.getReconciledGroups()
        const allSources = []
        for (const g of reconciled) {
          for (const s of g.sources) allSources.push(s)
        }
        // Neither numeric ref survives - each collapsed onto its OWN twin.
        allSources.should.not.include(NUMERIC_A)
        allSources.should.not.include(NUMERIC_B)
        // Both devices remain present as two distinct canName refs.
        allSources.filter((s) => s === CANNAME_A).length.should.equal(1)
        allSources.filter((s) => s === CANNAME_B).length.should.equal(1)
      })
      .finally(() => {
        deltaCache.removeSourceDelta(NUMERIC_A)
        deltaCache.removeSourceDelta(NUMERIC_B)
      })
  })

  it('getReconciledGroups lists a path one group member ranks alongside an outside source', function () {
    // Reproduces #3330. The engine claims a path for a group as soon as
    // ONE member publishes it (resolvePrecedences), so a gateway that
    // also emits a tank reading ranks that reading through the group.
    // The page required TWO group members on the path, so the path was
    // missing from the card and the group's Preferred badge on the Data
    // Browser had no visible explanation.
    const PATH_ONE_MEMBER = 'tanks.fuel.1.currentLevel'
    const PATH_GROUPED = 'navigation.speedOverGround'
    const settings = theServer.app.config.settings
    settings.priorityGroups = [
      {
        id: 'gatewayGroup',
        sources: ['gatewaySource', 'gpsSource']
      }
    ]
    const send = (source, path, value) =>
      doSendADelta({
        context: 'vessels.self',
        updates: [
          {
            $source: source,
            timestamp: '2024-02-02T10:00:00.000Z',
            values: [{ path, value }]
          }
        ]
      })

    return send('gatewaySource', PATH_GROUPED, 3)
      .then(() => send('gpsSource', PATH_GROUPED, 4))
      .then(() => send('gatewaySource', PATH_ONE_MEMBER, -0.004))
      .then(() => send('tankSourceOutsideGroup', PATH_ONE_MEMBER, 55))
      .then(() => {
        const reconciled = theServer.app.deltaCache.getReconciledGroups()
        const group = reconciled.find(
          (g) => g.matchedSavedId === 'gatewayGroup'
        )
        group.should.not.equal(undefined)
        // Two publishers on the path, one of them in the group: the engine
        // ranks it through the group, so the card has to show it.
        group.paths.should.include(PATH_ONE_MEMBER)
        group.paths.should.include(PATH_GROUPED)
      })
      .finally(() => {
        delete settings.priorityGroups
      })
  })

  it('getReconciledGroups leaves out a path only one publisher was ever seen on', function () {
    // The other half of the rule: routesPath needs two publishers before
    // the engine resolves anything, so a lone source must not fill the
    // card with every path it happens to emit.
    const PATH_SINGLE = 'environment.depth.singlePublisherOnly'
    const PATH_GROUPED = 'navigation.speedOverGround'
    const settings = theServer.app.config.settings
    settings.priorityGroups = [
      {
        id: 'loneGroup',
        sources: ['loneA', 'loneB']
      }
    ]
    const send = (source, path, value) =>
      doSendADelta({
        context: 'vessels.self',
        updates: [
          {
            $source: source,
            timestamp: '2024-02-03T10:00:00.000Z',
            values: [{ path, value }]
          }
        ]
      })

    return send('loneA', PATH_GROUPED, 3)
      .then(() => send('loneB', PATH_GROUPED, 4))
      .then(() => send('loneA', PATH_SINGLE, 7))
      .then(() => {
        const reconciled = theServer.app.deltaCache.getReconciledGroups()
        const group = reconciled.find((g) => g.matchedSavedId === 'loneGroup')
        group.should.not.equal(undefined)
        group.paths.should.include(PATH_GROUPED)
        group.paths.should.not.include(PATH_SINGLE)
      })
      .finally(() => {
        delete settings.priorityGroups
      })
  })

  it('getReconciledGroups counts one device behind two transports as one publisher', function () {
    // The same instrument reachable over CAN and over a remote gateway is
    // two refs but one publisher. routesPath counts sourceRefIdentity
    // values, so the engine leaves this path unrouted and the card must not
    // list it.
    const NAME = 'a1b2c3d4e5f60718'
    const PATH_ONE_DEVICE = 'environment.salinity.oneTransportOnly'
    const PATH_GROUPED = 'environment.turbidity.oneTransportGrouped'
    const settings = theServer.app.config.settings
    settings.priorityGroups = [
      {
        id: 'transportGroup',
        sources: [`can1.${NAME}`, 'tankSource']
      }
    ]
    const send = (source, path, value) =>
      doSendADelta({
        context: 'vessels.self',
        updates: [
          {
            $source: source,
            timestamp: '2024-02-04T10:00:00.000Z',
            values: [{ path, value }]
          }
        ]
      })

    return send(`can1.${NAME}`, PATH_ONE_DEVICE, 3)
      .then(() => send(`remote.${NAME}`, PATH_ONE_DEVICE, 4))
      .then(() => send(`can1.${NAME}`, PATH_GROUPED, 0.5))
      .then(() => send('tankSource', PATH_GROUPED, 55))
      .then(() => {
        const reconciled = theServer.app.deltaCache.getReconciledGroups()
        const group = reconciled.find(
          (g) => g.matchedSavedId === 'transportGroup'
        )
        group.should.not.equal(undefined)
        group.paths.should.include(PATH_GROUPED)
        group.paths.should.not.include(PATH_ONE_DEVICE)
      })
      .finally(() => {
        delete settings.priorityGroups
      })
  })

  it('pruneContexts keeps a stale context the caller holds', function () {
    const kept = 'vessels.urn:mrn:imo:mmsi:230000001'
    const pruned = 'vessels.urn:mrn:imo:mmsi:230000002'
    const deltaCache = theServer.app.deltaCache
    for (const context of [kept, pruned]) {
      deltaCache.onValue({
        context,
        $source: 'ais.1',
        source: { label: 'ais.1' },
        timestamp: '2024-01-15T10:30:00.000Z',
        path: 'navigation.speedOverGround',
        value: 1
      })
      // Aged by hand so the sweep below reaches only these two contexts,
      // not the rest of the shared server's cache.
      deltaCache.lastModifieds[context] = 0
    }
    const ONE_HOUR_SECONDS = 3600

    deltaCache.pruneContexts(ONE_HOUR_SECONDS, (context) => context === kept)

    const vessels = deltaCache.cache.vessels
    vessels.should.have.property('urn:mrn:imo:mmsi:230000001')
    vessels.should.not.have.property('urn:mrn:imo:mmsi:230000002')

    deltaCache.pruneContexts(ONE_HOUR_SECONDS, () => false)
    vessels.should.not.have.property('urn:mrn:imo:mmsi:230000001')
  })

  it('deleteContext removes the context entries from preferredSources', function () {
    // Regression test for a memory leak: preferredSources is keyed
    // `${context}\0${path}` and previously only grew, since
    // deleteContext (called by pruneContexts for every aged-out
    // context) never removed the entries belonging to that context.
    // Over long uptime with many transient contexts (e.g. AIS
    // targets) this accumulates unboundedly.
    const context = 'vessels.urn:mrn:signalk:uuid:prune-leak-test'
    const path = 'navigation.speedOverGround'
    const prefKey = context + '\0' + path
    const deltaCache = theServer.app.deltaCache
    // onValue only records a winner for paths the priority engine
    // routes, and a server with no priorities configured gates every
    // path off — which would leave preferredSources empty and make
    // this test vacuous. Stand in for a configured engine.
    deltaCache.setRoutesPathPredicate(() => true)

    return doSendADelta({
      context,
      updates: [
        {
          $source: 'pruneLeakSource',
          timestamp: '2024-05-01T10:00:00.000Z',
          values: [{ path, value: 1 }]
        }
      ]
    })
      .then(() => {
        chai.expect(deltaCache.cachedContextPaths).to.have.property(context)
        deltaCache
          .getLivePreferredSources()
          .should.have.property(prefKey, 'pruneLeakSource')

        deltaCache.deleteContext(context)

        chai.expect(deltaCache.cachedContextPaths).to.not.have.property(context)
        deltaCache.getLivePreferredSources().should.not.have.property(prefKey)
      })
      .finally(() => deltaCache.setRoutesPathPredicate(null))
  })

  it('deleteContext tombstones the removed paths on the live preferred stream', function () {
    // The admin UI merges LIVEPREFERREDSOURCES over its snapshot and
    // only forgets a key on an empty-string tombstone, so a silent
    // server-side delete would move the leak into every long-lived
    // browser session.
    const context = 'vessels.urn:mrn:signalk:uuid:prune-tombstone-test'
    const path = 'navigation.speedOverGround'
    const prefKey = context + '\0' + path
    const deltaCache = theServer.app.deltaCache
    deltaCache.setRoutesPathPredicate(() => true)

    return doSendADelta({
      context,
      updates: [
        {
          $source: 'pruneTombstoneSource',
          timestamp: '2024-05-01T10:00:00.000Z',
          values: [{ path, value: 1 }]
        }
      ]
    })
      .then(() => {
        // Ingesting the delta marks the path dirty too, so let that
        // emit drain before deleting — otherwise the assertion could
        // race against an event announcing the winner rather than
        // retiring it.
        return delay(EMIT_DEBOUNCE_MS + 200)
      })
      .then(() => {
        const tombstoned = new Promise((resolve) => {
          const onServerEvent = (event) => {
            if (
              event.type === 'LIVEPREFERREDSOURCES' &&
              prefKey in (event.data || {})
            ) {
              theServer.app.removeListener('serverevent', onServerEvent)
              resolve(event.data[prefKey])
            }
          }
          theServer.app.on('serverevent', onServerEvent)
        })
        deltaCache.deleteContext(context)
        return tombstoned
      })
      .then((sourceRef) => sourceRef.should.equal(''))
      .finally(() => deltaCache.setRoutesPathPredicate(null))
  })
})
