import { expect } from 'chai'
import {
  buildPgnDataInstancesFromTree,
  buildPgnSourceKeysFromTree,
  mergeSourceKeys,
  RECENT_SOURCE_KEY_MS,
  RecentSourceKeys
} from '../src/n2k-discovery-instances'

// The SK self-vessel tree has paths like
//   electrical.batteries.<n>.voltage = { value, $source }
// Two devices each with their own $source publishing their own
// instance must produce non-overlapping entries — no false conflicts.

describe('buildPgnDataInstancesFromTree', function () {
  it('reads currently-published battery instances per source from the tree', function () {
    const tree = {
      electrical: {
        batteries: {
          '0': {
            voltage: { value: 24.1, $source: 'N2K.lynx-bms' }
          },
          '2': {
            voltage: { value: 13.8, $source: 'N2K.virtual-battery' }
          }
        }
      }
    }
    const out = buildPgnDataInstancesFromTree(tree)
    expect(out).to.have.property('N2K.lynx-bms')
    expect(out).to.have.property('N2K.virtual-battery')
    // PGN 127508 paths share electrical.batteries.<n> with 127506 and
    // 127513, so the helper credits all three to whoever publishes the
    // path. That's fine for conflict detection — those PGNs all share
    // the same primary key (instance) and would conflict together.
    expect(out['N2K.lynx-bms']['127508']).to.deep.equal([0])
    expect(out['N2K.virtual-battery']['127508']).to.deep.equal([2])
  })

  it('reads switch bank instances from electrical.switches.bank.<n>', function () {
    const tree = {
      electrical: {
        switches: {
          bank: {
            '20': {
              '1': {
                state: { value: 1, $source: 'N2K.ydcc-04-a' }
              }
            },
            '21': {
              '1': {
                state: { value: 0, $source: 'N2K.ydcc-04-b' }
              }
            },
            '100': {
              '1': {
                order: { value: 1, $source: 'N2K.ydri-04' }
              }
            }
          }
        }
      }
    }
    const out = buildPgnDataInstancesFromTree(tree)
    expect(out['N2K.ydcc-04-a']['127501']).to.deep.equal([20])
    expect(out['N2K.ydcc-04-b']['127501']).to.deep.equal([21])
    expect(out['N2K.ydri-04']['127501']).to.deep.equal([100])
  })

  it('handles multi-source leaves (values block)', function () {
    const tree = {
      electrical: {
        batteries: {
          '0': {
            voltage: {
              value: 24.1,
              $source: 'N2K.preferred',
              values: {
                'N2K.preferred': { value: 24.1 },
                'N2K.backup': { value: 24.0 }
              }
            }
          }
        }
      }
    }
    const out = buildPgnDataInstancesFromTree(tree)
    expect(out['N2K.preferred']['127508']).to.deep.equal([0])
    expect(out['N2K.backup']['127508']).to.deep.equal([0])
  })

  it('returns an empty object for an empty tree', function () {
    expect(buildPgnDataInstancesFromTree({})).to.deep.equal({})
    expect(buildPgnDataInstancesFromTree(undefined)).to.deep.equal({})
  })

  it('skips non-numeric instance keys', function () {
    const tree = {
      electrical: {
        batteries: {
          notes: { value: 'meta', $source: 'N2K.x' }, // not a real path
          '0': {
            voltage: { value: 24, $source: 'N2K.x' }
          }
        }
      }
    }
    const out = buildPgnDataInstancesFromTree(tree)
    expect(out['N2K.x']['127508']).to.deep.equal([0])
  })
})

describe('buildPgnSourceKeysFromTree', function () {
  it('credits a leaf only to the PGN its source published it with', function () {
    const tree = {
      environment: {
        water: {
          temperature: { value: 293, $source: 'N2K.dst810', pgn: 130310 }
        },
        outside: {
          temperature: {
            value: 285,
            $source: 'N2K.dst810',
            pgn: 130312,
            values: {
              'N2K.dst810': { value: 285, pgn: 130312 },
              'N2K.scx20': { value: 286, pgn: 130310 }
            }
          }
        }
      }
    }
    const out = buildPgnSourceKeysFromTree(tree)
    expect(out['N2K.dst810']['130310']).to.deep.equal([
      'environment.water.temperature'
    ])
    expect(out['N2K.dst810']['130312']).to.deep.equal([
      'environment.outside.temperature'
    ])
    expect(out['N2K.scx20']['130310']).to.deep.equal([
      'environment.outside.temperature'
    ])
    expect(out['N2K.scx20']['130312']).to.equal(undefined)
  })

  it('keys temperature publishers by their full SK leaf path', function () {
    // Reflects the real n2k-signalk mapping for PGN 130312: each
    // source-type enum routes to a fixed flat path. Two devices on
    // the same instance but different source-type publish different
    // paths and must not be flagged as conflicts.
    const tree = {
      environment: {
        inside: {
          temperature: { value: 295, $source: 'N2K.inside-sensor' },
          mainCabin: {
            temperature: { value: 296, $source: 'N2K.cabin-sensor' }
          }
        },
        outside: {
          temperature: { value: 285, $source: 'N2K.outdoor-sensor' }
        }
      }
    }
    const out = buildPgnSourceKeysFromTree(tree)
    expect(out['N2K.inside-sensor']['130312']).to.deep.equal([
      'environment.inside.temperature'
    ])
    expect(out['N2K.cabin-sensor']['130312']).to.deep.equal([
      'environment.inside.mainCabin.temperature'
    ])
    expect(out['N2K.outdoor-sensor']['130312']).to.deep.equal([
      'environment.outside.temperature'
    ])
  })

  it('handles multi-source leaves (values block)', function () {
    const tree = {
      environment: {
        outside: {
          temperature: {
            value: 285,
            $source: 'N2K.preferred',
            values: {
              'N2K.preferred': { value: 285 },
              'N2K.backup': { value: 285.5 }
            }
          }
        }
      }
    }
    const out = buildPgnSourceKeysFromTree(tree)
    expect(out['N2K.preferred']['130312']).to.deep.equal([
      'environment.outside.temperature'
    ])
    expect(out['N2K.backup']['130312']).to.deep.equal([
      'environment.outside.temperature'
    ])
  })

  it('keys 130310 (combined Environmental Parameters) by leaf path', function () {
    // A DST810 populates only the water-temperature field of 130310;
    // an SCX-20 populates only outside temperature + pressure. Their
    // leaf paths are disjoint, so sharing device instance 0 must not
    // read as a conflict.
    const tree = {
      environment: {
        water: {
          temperature: { value: 293, $source: 'IPG100.35' }
        },
        outside: {
          temperature: { value: 288, $source: 'IPG100.4' },
          pressure: { value: 101325, $source: 'IPG100.4' }
        }
      }
    }
    const out = buildPgnSourceKeysFromTree(tree)
    expect(out['IPG100.35']['130310']).to.deep.equal([
      'environment.water.temperature'
    ])
    expect(out['IPG100.4']['130310']).to.deep.equal([
      'environment.outside.pressure',
      'environment.outside.temperature'
    ])
  })

  it('returns empty object for tree without temp/humidity paths', function () {
    expect(
      buildPgnSourceKeysFromTree({ electrical: { batteries: {} } })
    ).to.deep.equal({})
  })
})

describe('RecentSourceKeys', function () {
  const SELF = 'vessels.urn:mrn:imo:mmsi:123456789'
  const delta = (
    sourceRef: string,
    pgn: number,
    paths: string[],
    context = SELF
  ) => ({
    context,
    updates: [
      {
        $source: sourceRef,
        source: { pgn },
        values: paths.map((path) => ({ path, value: 1 }))
      }
    ]
  })

  it('keeps every PGN a source sent a path with', function () {
    const recent = new RecentSourceKeys()
    recent.record(
      delta('N2K.35', 130310, ['environment.water.temperature']),
      SELF,
      1000
    )
    recent.record(
      delta('N2K.35', 130312, ['environment.water.temperature']),
      SELF,
      2000
    )
    expect(recent.keys(2000)).to.deep.equal({
      'N2K.35': {
        '130310': ['environment.water.temperature'],
        '130312': ['environment.water.temperature']
      }
    })
  })

  it('forgets a path a source has not sent for a while', function () {
    const recent = new RecentSourceKeys()
    recent.record(
      delta('N2K.35', 130310, ['environment.water.temperature']),
      SELF,
      0
    )
    expect(recent.keys(RECENT_SOURCE_KEY_MS)).to.have.property('N2K.35')
    expect(recent.keys(RECENT_SOURCE_KEY_MS + 1)).to.deep.equal({})
  })

  it('ignores other vessels, other PGNs and paths outside environment', function () {
    const recent = new RecentSourceKeys()
    recent.record(
      delta(
        'N2K.35',
        130310,
        ['environment.water.temperature'],
        'vessels.other'
      ),
      SELF,
      0
    )
    recent.record(
      delta('N2K.35', 127508, ['electrical.batteries.0.voltage']),
      SELF,
      0
    )
    recent.record(
      delta('N2K.35', 130310, ['navigation.speedOverGround']),
      SELF,
      0
    )
    expect(recent.keys(0)).to.deep.equal({})
  })
})

describe('mergeSourceKeys', function () {
  it('joins the paths of both maps per source and PGN', function () {
    expect(
      mergeSourceKeys(
        { 'N2K.4': { '130310': ['environment.outside.pressure'] } },
        {
          'N2K.4': {
            '130310': [
              'environment.outside.temperature',
              'environment.outside.pressure'
            ]
          },
          'N2K.7': { '130312': ['environment.inside.temperature'] }
        }
      )
    ).to.deep.equal({
      'N2K.4': {
        '130310': [
          'environment.outside.pressure',
          'environment.outside.temperature'
        ]
      },
      'N2K.7': { '130312': ['environment.inside.temperature'] }
    })
  })
})
