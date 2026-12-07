import { expect } from 'chai'
import { metadataRegistry } from '@signalk/path-metadata'
import { FullSignalK } from './fullsignalk'

const BUILTINS: Array<[string, object]> = [
  ['Object.prototype', Object.prototype],
  ['Object', Object],
  ['Object.prototype.toString', Object.prototype.toString]
]

function snapshotBuiltins(): Map<PropertyKey, PropertyDescriptor>[] {
  return BUILTINS.map(
    ([, target]) =>
      new Map(
        Reflect.ownKeys(target).map((key) => [
          key,
          Object.getOwnPropertyDescriptor(target, key)!
        ])
      )
  )
}

// Returns what changed since the snapshot and puts the builtins back.
function restoreBuiltins(
  before: Map<PropertyKey, PropertyDescriptor>[]
): string[] {
  const changes: string[] = []
  BUILTINS.forEach(([name, target], i) => {
    const original = before[i]!
    for (const key of Reflect.ownKeys(target)) {
      const desc = Object.getOwnPropertyDescriptor(target, key)!
      const orig = original.get(key)
      if (!orig) {
        changes.push(`${name}.${String(key)} added`)
        Reflect.deleteProperty(target, key)
      } else if (orig.value !== desc.value || orig.get !== desc.get) {
        changes.push(`${name}.${String(key)} replaced`)
        Object.defineProperty(target, key, orig)
      }
    }
  })
  return changes
}

describe('FullSignalK', function () {
  afterEach(function () {
    // Guard against a regression leaking prototype pollution into sibling tests.
    delete (Object.prototype as Record<string, unknown>).polluted
  })

  it('does not pollute Object.prototype via a __proto__ path segment', function () {
    const delta = {
      updates: [
        {
          source: { label: 'evil', type: 'NMEA0183' },
          timestamp: '2014-08-15T19:03:21.532Z',
          values: [{ path: 'navigation.__proto__.polluted', value: 'pwned' }]
        }
      ],
      context: 'vessels.foo'
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(delta)
    expect(({} as Record<string, unknown>).polluted).to.equal(undefined)
  })

  it('does not pollute via a constructor path segment', function () {
    const delta = {
      updates: [
        {
          source: { label: 'evil', type: 'NMEA0183' },
          timestamp: '2014-08-15T19:03:21.532Z',
          values: [
            {
              path: 'navigation.constructor.prototype.polluted',
              value: 'pwned'
            }
          ]
        }
      ],
      context: 'vessels.foo'
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(delta)
    expect(({} as Record<string, unknown>).polluted).to.equal(undefined)
  })

  for (const [context, path] of [
    ['vessels.__proto__', ''],
    ['vessels.constructor', ''],
    ['vessels.toString', ''],
    ['__proto__.polluted', ''],
    ['__proto__.polluted', 'navigation']
  ] as const) {
    it(`does not pollute builtins via context ${context} with path "${path}"`, function () {
      const builtins = [Object.prototype, Object, Object.prototype.toString]
      const fullSignalK = new FullSignalK()
      fullSignalK.addDelta({
        context,
        updates: [
          {
            $source: 'evil',
            values: [{ path, value: { polluted: 'pwned' } }]
          }
        ]
      })
      for (const builtin of builtins) {
        const keys = Object.keys(builtin)
        for (const key of keys) {
          delete (builtin as Record<string, unknown>)[key]
        }
        expect(keys).to.deep.equal([])
      }
    })
  }

  it('does not replace the prototype of a context via an empty path', function () {
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta({
      context: 'vessels.foo',
      updates: [
        {
          $source: 'evil',
          values: [
            { path: '', value: JSON.parse('{"__proto__": {"polluted": 1}}') }
          ]
        }
      ]
    })
    const vessel = fullSignalK.retrieve().vessels.foo
    expect(Object.getPrototypeOf(vessel)).to.equal(Object.prototype)
    expect(vessel.polluted).to.equal(undefined)
  })

  const unsafeSources: Array<[string, Record<string, unknown>]> = [
    ['$source __proto__', { $source: '__proto__' }],
    ['$source __proto__.polluted', { $source: '__proto__.polluted' }],
    ['$source constructor.prototype.x', { $source: 'constructor.prototype.x' }],
    ['$source toString', { $source: 'toString' }],
    ['$source toString.x', { $source: 'toString.x' }],
    ['$source as an array', { $source: ['__proto__'] }],
    [
      'N2K source label __proto__',
      {
        source: {
          label: '__proto__',
          type: 'NMEA2000',
          src: 'polluted',
          pgn: 1
        }
      }
    ],
    [
      'N2K source src __proto__',
      { source: { label: 'n2k', type: 'NMEA2000', src: '__proto__', pgn: 1 } }
    ],
    [
      'NMEA0183 source talker toString',
      {
        source: {
          label: 'nmea',
          type: 'NMEA0183',
          talker: 'toString',
          sentence: 'RMC'
        }
      }
    ]
  ]

  for (const [name, source] of unsafeSources) {
    it(`ignores an update with ${name}`, function () {
      const fullSignalK = new FullSignalK('self')
      const before = snapshotBuiltins()
      // A path with two sources already takes the values[sourceId] branch.
      for (const update of [{ $source: 'a' }, { $source: 'b' }, source]) {
        fullSignalK.addDelta({
          context: 'vessels.self',
          updates: [
            {
              ...update,
              timestamp: '2014-08-15T19:03:21.532Z',
              values: [{ path: 'navigation.log', value: 1 }]
            }
          ]
        })
      }
      expect(restoreBuiltins(before)).to.deep.equal([])
      expect(
        Object.keys(fullSignalK.retrieve().vessels.self.navigation.log.values)
      ).to.deep.equal(['a', 'b'])
    })
  }

  it('stores a toString path as an own leaf', function () {
    const fullSignalK = new FullSignalK('self')
    const before = snapshotBuiltins()
    fullSignalK.addDelta({
      context: 'vessels.self',
      updates: [
        {
          $source: 'a',
          timestamp: '2014-08-15T19:03:21.532Z',
          values: [{ path: 'toString', value: 1 }]
        }
      ]
    })
    expect(restoreBuiltins(before)).to.deep.equal([])
    const vessel = fullSignalK.retrieve().vessels.self
    expect(Object.hasOwn(vessel, 'toString')).to.equal(true)
    expect(vessel.toString.value).to.equal(1)
  })

  it('Delta with object value should produce full tree leaf without the .value', function () {
    const delta = {
      updates: [
        {
          source: {
            label: 'n2kFromFile',
            type: 'NMEA2000',
            pgn: 129038,
            src: '43'
          },
          timestamp: '2014-08-15T19:03:21.532Z',
          values: [
            {
              path: 'navigation.speedOverGround',
              value: 7.09
            },
            {
              path: 'navigation.courseOverGroundTrue',
              value: 4.8171
            },
            {
              path: 'navigation.position',
              value: {
                longitude: 25.4398883,
                latitude: 59.969895
              }
            }
          ]
        }
      ],
      context: 'vessels.foo'
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(delta)
    const full = fullSignalK.retrieve()
    expect(full.vessels.foo.navigation.position.value).to.have.property(
      'longitude'
    )
    expect(full.vessels.foo.navigation.position).to.have.property('$source')
  })

  it('Two deltas from different sources results in values structure', function () {
    const delta = {
      updates: [
        {
          source: {
            label: 'n2kFromFile',
            type: 'NMEA2000',
            pgn: 129038,
            src: '43'
          },
          timestamp: '2014-08-15T19:03:21.532Z',
          values: [
            {
              path: 'navigation.speedOverGround',
              value: 7.09
            }
          ]
        }
      ],
      context: 'vessels.foo'
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(delta)
    delta.updates[0]!.source.src = '48'
    delta.updates[0]!.values[0]!.value = 8
    fullSignalK.addDelta(delta)
    const sog = fullSignalK.retrieve().vessels.foo.navigation.speedOverGround
    expect(sog).to.have.property('value', 8)
    expect(sog).to.have.property('$source')
    expect(sog.values['n2kFromFile.43']).to.have.property('value', 7.09)
    expect(sog.values['n2kFromFile.48']).to.have.property('value', 8)
  })

  it('applies a meta delta to an existing value-only leaf', function () {
    // A value-only source (e.g. an N2K device echoing a path a plugin also
    // owns) creates the leaf, then a meta delta arrives for the same path
    // with no further value. The leaf must carry the metadata.
    metadataRegistry.reset()
    const path = 'electrical.displays.raymarine.helm1.brightness'
    const ctx = 'vessels.foo'
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta({
      context: ctx,
      updates: [
        {
          source: { label: 'can0', type: 'NMEA2000', pgn: 126720, src: '1' },
          timestamp: '2017-04-15T15:50:48.664Z',
          values: [{ path, value: 0.98 }]
        }
      ]
    })
    const leaf = () =>
      fullSignalK.retrieve().vessels.foo.electrical.displays.raymarine.helm1
        .brightness
    expect(leaf().meta?.supportsPut).to.equal(undefined)

    fullSignalK.addDelta({
      context: ctx,
      updates: [
        {
          $source: 'a-plugin',
          timestamp: '2017-04-15T15:50:49.664Z',
          meta: [{ path, value: { supportsPut: true } }]
        }
      ]
    })
    expect(leaf().meta?.supportsPut).to.equal(true)
    expect(leaf().value).to.equal(0.98)
    metadataRegistry.reset()
  })

  it('lets a later meta delta overwrite an existing field on the leaf', function () {
    // Last-writer-wins, consistent with the metadata registry: a second meta
    // delta that changes the value of a field the leaf already carries must
    // replace it, not be dropped in favour of the existing value.
    metadataRegistry.reset()
    const path = 'electrical.displays.raymarine.helm1.brightness'
    const ctx = 'vessels.foo'
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta({
      context: ctx,
      updates: [
        {
          source: { label: 'can0', type: 'NMEA2000', pgn: 126720, src: '1' },
          timestamp: '2017-04-15T15:50:48.664Z',
          values: [{ path, value: 0.98 }]
        }
      ]
    })
    const leaf = () =>
      fullSignalK.retrieve().vessels.foo.electrical.displays.raymarine.helm1
        .brightness
    const sendMeta = (value: object, ts: string) =>
      fullSignalK.addDelta({
        context: ctx,
        updates: [
          { $source: 'a-plugin', timestamp: ts, meta: [{ path, value }] }
        ]
      })

    sendMeta({ supportsPut: true, description: 'old' }, '2017-04-15T15:50:49Z')
    expect(leaf().meta?.supportsPut).to.equal(true)
    expect(leaf().meta?.description).to.equal('old')

    sendMeta({ supportsPut: false, description: 'new' }, '2017-04-15T15:50:50Z')
    expect(leaf().meta?.supportsPut).to.equal(false)
    expect(leaf().meta?.description).to.equal('new')
    expect(leaf().value).to.equal(0.98)
    metadataRegistry.reset()
  })

  it('does not seed an orphan tree entry for an identity-less context', function () {
    metadataRegistry.reset()
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta({
      context: 'meteo',
      updates: [
        {
          $source: 'a-plugin',
          timestamp: '2017-04-15T15:50:48.664Z',
          meta: [
            { path: 'environment.outside.temperature', value: { units: 'K' } }
          ]
        }
      ]
    })
    expect(fullSignalK.retrieve()).to.not.have.property('environment')
    expect(fullSignalK.retrieve()).to.not.have.property('meteo')
    metadataRegistry.reset()
  })

  it('AIS delta produces Signal K tree with expected shape', function () {
    const aisDelta = {
      updates: [
        {
          source: {
            label: 'N2K-1',
            type: 'NMEA2000',
            pgn: 129038,
            src: '43'
          },
          timestamp: '2014-08-15T19:00:15.402Z',
          values: [
            {
              path: 'navigation.speedOverGround',
              value: 14.81
            },
            {
              path: 'navigation.courseOverGroundTrue',
              value: 3.4889
            },
            {
              path: 'navigation.position',
              value: {
                longitude: 24.8142433,
                latitude: 59.865655
              }
            }
          ]
        }
      ],
      context: 'vessels.urn:mrn:imo:mmsi:276780000'
    }
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:276799999', 'mmsi')
    fullSignalK.addDelta(aisDelta)
    const full = fullSignalK.retrieve()
    const vessel = full.vessels['urn:mrn:imo:mmsi:276780000']
    expect(vessel.navigation.speedOverGround).to.have.property('value', 14.81)
    expect(vessel.navigation.courseOverGroundTrue).to.have.property(
      'value',
      3.4889
    )
    expect(vessel.navigation.position.value).to.deep.equal({
      longitude: 24.8142433,
      latitude: 59.865655
    })
  })

  it('Delta with empty path sets content under root', function () {
    const msg = {
      updates: [
        {
          source: {
            label: 'n2kFromFile',
            type: 'NMEA2000',
            pgn: 129794,
            src: '43'
          },
          timestamp: '2014-08-15T19:02:31.507Z',
          values: [
            {
              path: '',
              value: {
                name: 'WRANGO'
              }
            }
          ]
        }
      ],
      context: 'vessels.urn:mrn:imo:mmsi:276810000'
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(msg)
    const vessel = fullSignalK.retrieve().vessels['urn:mrn:imo:mmsi:276810000']
    expect(vessel).to.have.property('name', 'WRANGO')
    expect(vessel).to.not.have.property('$source')
    expect(vessel).to.not.have.property('timestamp')
    expect(vessel).to.not.have.property('pgn')
  })

  it('Delta with instance produces proper sources hierarchy', function () {
    const msg = {
      updates: [
        {
          source: {
            label: 'N2K',
            type: 'NMEA2000',
            pgn: 130312,
            src: '36',
            instance: '0'
          },
          timestamp: '2015-01-15T16:15:19.628Z',
          values: [
            {
              path: 'environment.water.temperature',
              value: 15.2
            }
          ]
        }
      ],
      context: 'vessels.urn:mrn:imo:mmsi:276810000'
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(msg)
    const full = fullSignalK.retrieve()
    const vessel = full.vessels['urn:mrn:imo:mmsi:276810000']
    expect(vessel.environment.water.temperature).to.have.property('value', 15.2)
    expect(full.sources).to.have.property('N2K')
    expect(full.sources['N2K']).to.have.property('36')
    expect(full.sources['N2K']['36']).to.have.property('0')
  })

  it('Delta with $source produces sources hierarchy and correct $source reference', function () {
    const msg = {
      context: 'vessels.urn:mrn:imo:mmsi:276810000',
      updates: [
        {
          $source: '1W.0316013faeff',
          values: [
            {
              path: 'propulsion.engine1.temperature',
              value: 301.837
            }
          ]
        }
      ]
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(msg)
    const full = fullSignalK.retrieve()
    expect(full.sources).to.have.property('1W')
    expect(full.sources['1W']).to.have.property('0316013faeff')
    const vessel = full.vessels['urn:mrn:imo:mmsi:276810000']
    expect(vessel.propulsion.engine1.temperature).to.have.property(
      '$source',
      '1W.0316013faeff'
    )
  })

  it('MMSI self is set correctly in full tree', function () {
    const fullSignalK = new FullSignalK(
      'urn:mrn:imo:mmsi:276810000',
      undefined,
      {}
    )
    expect(fullSignalK.retrieve().self).to.equal(
      'vessels.urn:mrn:imo:mmsi:276810000'
    )
  })

  it('UUID self is set correctly in full tree', function () {
    const fullSignalK = new FullSignalK(
      'urn:mrn:signalk:uuid:c0d79334-4e25-4245-8892-54e8ccc8021d',
      undefined,
      {}
    )
    expect(fullSignalK.retrieve().self).to.equal(
      'vessels.urn:mrn:signalk:uuid:c0d79334-4e25-4245-8892-54e8ccc8021d'
    )
  })

  it('Generates expected Signal K tree even when it adds some meta information', function () {
    const delta = {
      context: 'vessels.urn:mrn:imo:mmsi:276810000',
      updates: [
        {
          source: {
            label: '',
            type: 'NMEA2000',
            pgn: 129029,
            src: '3'
          },
          timestamp: '2017-04-15T15:50:48.664Z',
          values: [
            {
              path: 'navigation.position',
              value: { longitude: -76.3972731, latitude: 39.0536632 }
            },
            { path: 'navigation.gnss.antennaAltitude', value: 1 },
            { path: 'navigation.gnss.satellites', value: 18 },
            { path: 'navigation.gnss.horizontalDilution', value: 0.73 },
            { path: 'navigation.gnss.positionDilution', value: 1.2 },
            { path: 'navigation.gnss.geoidalSeparation', value: -0.01 },
            { path: 'navigation.gnss.differentialAge', value: 30 },
            { path: 'navigation.gnss.differentialReference', value: 22 },
            { path: 'navigation.gnss.type', value: 'Combined GPS/GLONASS' },
            { path: 'navigation.gnss.methodQuality', value: 'GNSS Fix' },
            {
              path: 'navigation.gnss.integrity',
              value: 'no Integrity checking'
            }
          ]
        }
      ]
    }

    const fullSignalK = new FullSignalK(
      'urn:mrn:imo:mmsi:276810000',
      undefined,
      {}
    )
    fullSignalK.addDelta(delta)
    const full = fullSignalK.retrieve()
    const vessel = full.vessels['urn:mrn:imo:mmsi:276810000']
    expect(vessel.navigation.position.value).to.deep.equal({
      longitude: -76.3972731,
      latitude: 39.0536632
    })
    expect(vessel.navigation.gnss.satellites).to.have.property('value', 18)
    expect(vessel.navigation.gnss.type).to.have.property(
      'value',
      'Combined GPS/GLONASS'
    )
  })
})

describe('Sources in delta', function () {
  const deltaWithMiscSources = {
    context: 'vessels.urn:mrn:imo:mmsi:200000000',
    updates: [
      {
        source: {
          sentence: 'HDT',
          label: '0183-1',
          talker: 'II'
        },
        timestamp: '2016-08-03T07:55:57.000Z',
        values: [{ path: 'navigation.headingTrue', value: 0.2231 }]
      },
      {
        source: {
          src: '37',
          pgn: 127251,
          label: 'N2000-01'
        },
        timestamp: '2016-06-20T10:33:36Z',
        values: [{ path: 'navigation.rateOfTurn', value: 0.108908 }]
      },
      {
        $source: '1W.0316013faeff',
        timestamp: '2016-07-28T18:18:46.074Z',
        values: [{ path: 'propulsion.engine1.temperature', value: 301.837 }]
      },
      {
        $source: 'i2c-0.0x48.volts',
        timestamp: '2016-07-28T18:18:46.074Z',
        values: [{ path: 'electrical.batteries.house.voltage', value: 12.837 }]
      },
      {
        $source: 'i2c-0.0x48.amps',
        timestamp: '2016-07-28T18:18:46.074Z',
        values: [{ path: 'electrical.batteries.house.current', value: -0.837 }]
      },
      {
        timestamp: '2016-08-03T07:55:57.000Z',
        values: [{ path: 'navigation.headingTrue', value: 0.2231 }]
      }
    ]
  }

  it('build the expected sources hierarchy', function () {
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    fullSignalK.addDelta(deltaWithMiscSources)
    const full = fullSignalK.retrieve()
    expect(full.sources['0183-1']['II'].talker).to.equal('II')
    expect(full.sources['N2000-01']['37']['n2k']['src']).to.equal('37')
    expect(full.sources['i2c-0']['0x48']).to.exist
    expect(full.sources['1W']['0316013faeff']).to.exist
  })
})

describe('Source freshness tracking', function () {
  it('stamps lastSeen on N2K sources (in sourceMeta, not on tree)', function () {
    const before = Date.now()
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    fullSignalK.addDelta({
      context: 'vessels.urn:mrn:imo:mmsi:200000000',
      updates: [
        {
          source: {
            label: 'can0',
            type: 'NMEA2000',
            pgn: 127250,
            src: '44'
          },
          timestamp: '2024-01-01T00:00:00.000Z',
          values: [{ path: 'navigation.headingTrue', value: 0.1 }]
        }
      ]
    })
    const after = Date.now()
    const meta = fullSignalK.sourceMeta['can0.44']!
    expect(meta).to.exist
    expect(meta.lastSeen).to.be.at.least(before)
    expect(meta.lastSeen).to.be.at.most(after)
    // The /sources tree must NOT carry lastSeen — it would break the
    // Signal K spec schema's banUnknownProperties check.
    const leaf = fullSignalK.retrieve().sources['can0']['44']
    expect(leaf).to.not.have.property('lastSeen')
  })

  it('stamps lastSeen on NMEA 0183 talker (in sourceMeta)', function () {
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    fullSignalK.addDelta({
      context: 'vessels.urn:mrn:imo:mmsi:200000000',
      updates: [
        {
          source: {
            sentence: 'HDT',
            label: '0183-1',
            talker: 'II'
          },
          timestamp: '2016-08-03T07:55:57.000Z',
          values: [{ path: 'navigation.headingTrue', value: 0.2231 }]
        }
      ]
    })
    expect(fullSignalK.sourceMeta['0183-1.II']!.lastSeen).to.be.a('number')
  })

  it('stamps lastSeen on $source-only sources (in sourceMeta)', function () {
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    fullSignalK.addDelta({
      context: 'vessels.urn:mrn:imo:mmsi:200000000',
      updates: [
        {
          $source: '1W.0316013faeff',
          timestamp: '2024-01-01T00:00:00.000Z',
          values: [{ path: 'propulsion.engine1.temperature', value: 301.837 }]
        }
      ]
    })
    expect(fullSignalK.sourceMeta['1W.0316013faeff']!.lastSeen).to.be.a(
      'number'
    )
  })

  it('stamps both source-derived and $source keys when they disagree', function () {
    // Remote upstreams can ship deltas carrying a structured `source`
    // AND a $source string that disagree (e.g. legacy label.src vs
    // sourceRef-style label.canName). Both keys must be stamped so
    // SOURCESTATUS lookups by either form keep returning fresh.
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    fullSignalK.addDelta({
      context: 'vessels.urn:mrn:imo:mmsi:200000000',
      updates: [
        {
          source: {
            label: 'N2K',
            type: 'NMEA2000',
            src: '44'
          },
          $source: 'N2K.c0789182e765cef5',
          timestamp: '2024-01-01T00:00:00.000Z',
          values: [
            {
              path: 'navigation.position',
              value: { latitude: 0, longitude: 0 }
            }
          ]
        }
      ]
    })
    expect(fullSignalK.sourceMeta['N2K.c0789182e765cef5']!.lastSeen).to.be.a(
      'number'
    )
    expect(fullSignalK.sourceMeta['N2K.44']!.lastSeen).to.be.a('number')
  })

  it('records pgnInstances per PGN for instanced N2K sources', function () {
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    const send = (pgn: number, instance: string, timestamp: string) =>
      fullSignalK.addDelta({
        context: 'vessels.urn:mrn:imo:mmsi:200000000',
        updates: [
          {
            source: {
              label: 'can0',
              type: 'NMEA2000',
              pgn,
              src: '44',
              instance
            },
            timestamp,
            values: [{ path: 'environment.water.temperature', value: 15.2 }]
          }
        ]
      })
    send(130312, '0', '2024-01-01T00:00:00.000Z')
    send(130312, '1', '2024-01-01T00:00:01.000Z')
    send(130312, '0', '2024-01-01T00:00:02.000Z')
    send(127508, '2', '2024-01-01T00:00:03.000Z')

    const meta = fullSignalK.sourceMeta['can0.44']!
    expect(meta.pgnInstances).to.exist
    expect(meta.pgnInstances!['130312']).to.deep.equal([0, 1])
    expect(meta.pgnInstances!['127508']).to.deep.equal([2])
    // pgnInstances must NOT appear on the n2k tree leaf.
    const n2k = fullSignalK.retrieve().sources['can0']['44'].n2k
    expect(n2k).to.not.have.property('pgnInstances')
  })

  it('does not record pgnInstances when source has no instance field', function () {
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    fullSignalK.addDelta({
      context: 'vessels.urn:mrn:imo:mmsi:200000000',
      updates: [
        {
          source: {
            label: 'can0',
            type: 'NMEA2000',
            pgn: 127250,
            src: '44'
          },
          timestamp: '2024-01-01T00:00:00.000Z',
          values: [{ path: 'navigation.headingTrue', value: 0.1 }]
        }
      ]
    })
    expect(fullSignalK.sourceMeta['can0.44']!.pgnInstances).to.equal(undefined)
  })
})

describe('Delta with source.instance', function () {
  it('produces valid full tree', function () {
    const delta = {
      context: 'vessels.urn:mrn:imo:mmsi:200000000',
      updates: [
        {
          source: {
            label: 'aLabel',
            type: 'NMEA2000',
            pgn: 130312,
            src: '41',
            instance: '5'
          },
          timestamp: '2015-01-15T16:15:18.136Z',
          values: [
            {
              path: 'environment.inside.engineRoom.temperature',
              value: 70
            }
          ]
        }
      ]
    }

    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    fullSignalK.addDelta(delta)
    const full = fullSignalK.retrieve()
    const vessel = full.vessels['urn:mrn:imo:mmsi:200000000']
    expect(vessel.environment.inside.engineRoom.temperature).to.have.property(
      'value',
      70
    )
    expect(full.sources).to.have.property('aLabel')
    expect(full.sources['aLabel']['41']).to.have.property('5')
  })

  it('does not split a dotted $source suffix into phantom keys', function () {
    const msg = {
      context: 'vessels.foo',
      updates: [
        {
          // Remote SK providerId contains dots in hostname / IP
          $source: 'ws-pi4.local:3000 (192.168.0.125).pi4.local:3000',
          values: [{ path: 'navigation.headingTrue', value: 0 }]
        }
      ]
    }
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta(msg)
    const sources = fullSignalK.retrieve().sources
    expect(sources).to.have.property('ws-pi4')
    expect(sources['ws-pi4']).to.have.property(
      'local:3000 (192.168.0.125).pi4.local:3000'
    )
    // Phantom chain from naive split should not exist.
    expect(sources['ws-pi4']).to.not.have.property('local:3000 (192')
  })
})

describe('Mixed source shapes for one N2K source', function () {
  const bareDollarSourceFirst = {
    context: 'vessels.urn:mrn:imo:mmsi:200000000',
    updates: [
      {
        $source: 'N2000-01.37',
        timestamp: '2016-07-28T18:18:46.000Z',
        values: [{ path: 'electrical.batteries.0.voltage', value: 12.6 }]
      },
      {
        source: {
          label: 'N2000-01',
          type: 'NMEA2000',
          src: '37',
          pgn: 127508
        },
        timestamp: '2016-07-28T18:18:47.000Z',
        values: [{ path: 'electrical.batteries.0.voltage', value: 12.7 }]
      }
    ]
  }

  it('accepts a structured N2K source after a bare $source created the key', function () {
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    expect(() => fullSignalK.addDelta(bareDollarSourceFirst)).to.not.throw()

    const entry = fullSignalK.retrieve().sources['N2000-01']['37']
    expect(entry.n2k.src).to.equal('37')
    expect(entry.n2k.pgns).to.have.property('127508')
  })
})

describe('Mixed source shapes for one NMEA0183 source', function () {
  const bareDollarSourceFirst = {
    context: 'vessels.urn:mrn:imo:mmsi:200000000',
    updates: [
      {
        $source: '0183-1.II',
        timestamp: '2016-07-28T18:18:46.000Z',
        values: [{ path: 'navigation.headingTrue', value: 0.1 }]
      },
      {
        source: {
          label: '0183-1',
          type: 'NMEA0183',
          talker: 'II',
          sentence: 'HDM'
        },
        timestamp: '2016-07-28T18:18:47.000Z',
        values: [{ path: 'navigation.headingTrue', value: 0.2 }]
      }
    ]
  }

  it('accepts a structured 0183 source after a bare $source created the key', function () {
    const fullSignalK = new FullSignalK('urn:mrn:imo:mmsi:200000000')
    expect(() => fullSignalK.addDelta(bareDollarSourceFirst)).to.not.throw()

    const entry = fullSignalK.retrieve().sources['0183-1']['II']
    expect(entry.talker).to.equal('II')
    expect(entry.sentences).to.have.property('HDM', '2016-07-28T18:18:47.000Z')
  })
})

describe('FullSignalK.pruneContexts', function () {
  const KEPT = 'vessels.urn:mrn:imo:mmsi:200000001'
  const PRUNED = 'vessels.urn:mrn:imo:mmsi:200000002'
  const PRUNE_ALL_SECONDS = -1

  function withContexts(): FullSignalK {
    const fullSignalK = new FullSignalK()
    for (const context of [KEPT, PRUNED]) {
      fullSignalK.addDelta({
        context,
        updates: [
          {
            $source: 'ais.1',
            timestamp: '2026-01-01T00:00:00.000Z',
            values: [{ path: 'navigation.speedOverGround', value: 1 }]
          }
        ]
      })
    }
    return fullSignalK
  }

  it('keeps a stale context the caller holds', function () {
    const fullSignalK = withContexts()

    fullSignalK.pruneContexts(PRUNE_ALL_SECONDS, (context) => context === KEPT)

    expect(Object.keys(fullSignalK.retrieve().vessels)).to.deep.equal([
      'urn:mrn:imo:mmsi:200000001'
    ])
  })

  it('prunes a context once the caller no longer holds it', function () {
    const fullSignalK = withContexts()
    let held = true
    fullSignalK.pruneContexts(
      PRUNE_ALL_SECONDS,
      (context) => held && context === KEPT
    )

    held = false
    fullSignalK.pruneContexts(PRUNE_ALL_SECONDS, () => held)

    expect(fullSignalK.retrieve().vessels).to.deep.equal({})
  })
})

describe('FullSignalK.deletePath', function () {
  const CONTEXT = 'vessels.urn:mrn:imo:mmsi:200000000'

  function withValues(paths: string[]): FullSignalK {
    const fullSignalK = new FullSignalK()
    fullSignalK.addDelta({
      context: CONTEXT,
      updates: [
        {
          $source: 'alertsApi',
          timestamp: '2026-01-01T00:00:00.000Z',
          values: paths.map((path) => ({ path, value: { state: 'normal' } }))
        }
      ]
    })
    return fullSignalK
  }

  const vessel = (fullSignalK: FullSignalK) =>
    fullSignalK.retrieve().vessels['urn:mrn:imo:mmsi:200000000']

  it('removes the leaf and the branches it leaves empty', function () {
    const fullSignalK = withValues(['alerts.engine.overheat'])

    fullSignalK.deletePath(CONTEXT, 'alerts.engine.overheat')

    expect(vessel(fullSignalK)).to.not.have.property('alerts')
  })

  it('keeps sibling leaves', function () {
    const fullSignalK = withValues([
      'alerts.engine.overheat',
      'alerts.engine.oilPressureLow'
    ])

    fullSignalK.deletePath(CONTEXT, 'alerts.engine.overheat')

    expect(Object.keys(vessel(fullSignalK).alerts.engine)).to.deep.equal([
      'oilPressureLow'
    ])
  })

  it('keeps the leaves nested under a removed path', function () {
    const fullSignalK = withValues([
      'alerts.engine.overheat',
      'alerts.engine.overheat.severe'
    ])

    fullSignalK.deletePath(CONTEXT, 'alerts.engine.overheat')

    expect(vessel(fullSignalK).alerts.engine.overheat).to.deep.equal({
      severe: {
        value: { state: 'normal' },
        $source: 'alertsApi',
        timestamp: '2026-01-01T00:00:00.000Z'
      }
    })
  })

  it('stops pruning at a branch that still holds a value', function () {
    const fullSignalK = withValues([
      'alerts.engine.overheat',
      'alerts.engine.overheat.severe'
    ])

    fullSignalK.deletePath(CONTEXT, 'alerts.engine.overheat.severe')

    expect(vessel(fullSignalK).alerts.engine.overheat).to.deep.equal({
      value: { state: 'normal' },
      $source: 'alertsApi',
      timestamp: '2026-01-01T00:00:00.000Z'
    })
  })

  it('leaves a branch alone when no value sits at it', function () {
    const fullSignalK = withValues(['alerts.engine.overheat'])

    fullSignalK.deletePath(CONTEXT, 'alerts.engine')

    expect(Object.keys(vessel(fullSignalK).alerts.engine)).to.deep.equal([
      'overheat'
    ])
  })

  it('ignores a path that is not there', function () {
    const fullSignalK = withValues(['alerts.engine.overheat'])

    fullSignalK.deletePath(CONTEXT, 'alerts.hull.leak')
    fullSignalK.deletePath('vessels.unknown', 'alerts.engine.overheat')

    expect(Object.keys(vessel(fullSignalK).alerts.engine)).to.deep.equal([
      'overheat'
    ])
  })

  it('does not step onto an object prototype', function () {
    const fullSignalK = withValues(['alerts.engine.overheat'])

    fullSignalK.deletePath(CONTEXT, 'alerts.__proto__.toString')

    expect(Object.prototype).to.have.property('toString')
  })
})
