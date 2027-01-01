import { describe, it, expect } from 'vitest'
import {
  parseSourceRef,
  getDeviceInfo,
  buildSourceLabel,
  buildSourceLabelMap,
  canonicaliseSourceRef,
  detectInstanceConflicts,
  isProprietaryPGN,
  isRemoveSourceFailure,
  type SourcesData,
  type N2kDeviceEntry
} from './sourceLabels'

// Realistic sources API response shape (subset of a real server)
const sourcesData: SourcesData = {
  YDEN02: {
    type: 'NMEA2000',
    '44': {
      n2k: {
        src: '44',
        manufacturerCode: 'Furuno',
        canName: '00:11:22:33:44:55:66:77'
      }
    },
    '37': {
      n2k: {
        src: '37',
        manufacturerCode: 'Victron Energy',
        modelId: 'SmartSolar Charger MPPT 100/50'
      }
    },
    '73': {
      n2k: {
        src: '73',
        manufacturerCode: 'Maretron'
      }
    },
    '226': {
      n2k: {
        src: '226',
        manufacturerCode: 'Victron Energy',
        modelId: 'Quattro 24/8000/200-2x100'
      }
    },
    '99': {
      n2k: {
        src: '99'
      }
    }
  },
  SERIAL1: {
    type: 'NMEA0183',
    sentences: ['RMC', 'GGA']
  }
}

describe('parseSourceRef', () => {
  it('parses N2K sourceRef into connection and src', () => {
    expect(parseSourceRef('YDEN02.44')).toEqual({
      connection: 'YDEN02',
      src: '44'
    })
  })

  it('splits on first dot only (connection names do not contain dots)', () => {
    expect(parseSourceRef('some.host.99')).toEqual({
      connection: 'some',
      src: 'host.99'
    })
  })

  it('returns null for plugin sources without a dot', () => {
    expect(parseSourceRef('derived-data')).toBeNull()
    expect(parseSourceRef('autopilot')).toBeNull()
  })

  it('returns null for empty string', () => {
    expect(parseSourceRef('')).toBeNull()
  })
})

describe('getDeviceInfo', () => {
  it('returns n2k info for a known N2K device', () => {
    const info = getDeviceInfo('YDEN02.44', sourcesData)
    expect(info).toEqual({
      src: '44',
      manufacturerCode: 'Furuno',
      canName: '00:11:22:33:44:55:66:77'
    })
  })

  it('returns null for plugin sources', () => {
    expect(getDeviceInfo('derived-data', sourcesData)).toBeNull()
  })

  it('returns null for unknown connection', () => {
    expect(getDeviceInfo('UNKNOWN.44', sourcesData)).toBeNull()
  })

  it('returns null for unknown src address on known connection', () => {
    expect(getDeviceInfo('YDEN02.999', sourcesData)).toBeNull()
  })

  it('returns null for NMEA0183 sources (no n2k sub-object)', () => {
    expect(getDeviceInfo('SERIAL1.sentences', sourcesData)).toBeNull()
  })
})

describe('buildSourceLabel', () => {
  it('shows manufacturer + model when both available', () => {
    expect(buildSourceLabel('YDEN02.37', sourcesData)).toBe(
      'Victron Energy SmartSolar Charger MPPT 100/50 (YDEN02.37)'
    )
    expect(buildSourceLabel('YDEN02.226', sourcesData)).toBe(
      'Victron Energy Quattro 24/8000/200-2x100 (YDEN02.226)'
    )
  })

  it('shows manufacturer only when no model', () => {
    expect(buildSourceLabel('YDEN02.44', sourcesData)).toBe(
      'Furuno (YDEN02.44)'
    )
    expect(buildSourceLabel('YDEN02.73', sourcesData)).toBe(
      'Maretron (YDEN02.73)'
    )
  })

  it('returns raw sourceRef when no manufacturer and no model', () => {
    expect(buildSourceLabel('YDEN02.99', sourcesData)).toBe('YDEN02.99')
  })

  it('returns raw sourceRef for plugin sources', () => {
    expect(buildSourceLabel('derived-data', sourcesData)).toBe('derived-data')
  })

  it('returns raw sourceRef when sourcesData is null', () => {
    expect(buildSourceLabel('YDEN02.44', null)).toBe('YDEN02.44')
  })

  it('returns raw sourceRef for unknown connections', () => {
    expect(buildSourceLabel('UNKNOWN.1', sourcesData)).toBe('UNKNOWN.1')
  })
})

describe('canonicaliseSourceRef', () => {
  it('translates numeric form to canName form when canName is known', () => {
    expect(canonicaliseSourceRef('YDEN02.44', sourcesData)).toBe(
      'YDEN02.00:11:22:33:44:55:66:77'
    )
  })

  it('returns the ref unchanged when it is already in canName form', () => {
    expect(
      canonicaliseSourceRef('YDEN02.00:11:22:33:44:55:66:77', sourcesData)
    ).toBe('YDEN02.00:11:22:33:44:55:66:77')
  })

  it('returns the raw ref when the device has no canName', () => {
    expect(canonicaliseSourceRef('YDEN02.37', sourcesData)).toBe('YDEN02.37')
  })

  it('returns the raw ref for unknown connections', () => {
    expect(canonicaliseSourceRef('UNKNOWN.1', sourcesData)).toBe('UNKNOWN.1')
  })

  it('returns the raw ref for plugin sources (no dot)', () => {
    expect(canonicaliseSourceRef('derived-data', sourcesData)).toBe(
      'derived-data'
    )
  })

  it('returns the raw ref when sourcesData is null', () => {
    expect(canonicaliseSourceRef('YDEN02.44', null)).toBe('YDEN02.44')
  })
})

describe('buildSourceLabelMap', () => {
  it('builds a map of enriched labels for all known N2K devices', () => {
    const map = buildSourceLabelMap(sourcesData)

    // Device 44 has canName, so sourceRef uses it
    expect(map.get('YDEN02.00:11:22:33:44:55:66:77')).toBe(
      'Furuno (YDEN02.00:11:22:33:44:55:66:77)'
    )
    // Devices without canName fall back to numeric address
    expect(map.get('YDEN02.37')).toBe(
      'Victron Energy SmartSolar Charger MPPT 100/50 (YDEN02.37)'
    )
    expect(map.get('YDEN02.73')).toBe('Maretron (YDEN02.73)')
    expect(map.get('YDEN02.226')).toBe(
      'Victron Energy Quattro 24/8000/200-2x100 (YDEN02.226)'
    )
  })

  it('excludes devices with no useful metadata', () => {
    const map = buildSourceLabelMap(sourcesData)
    expect(map.has('YDEN02.99')).toBe(false)
  })

  it('excludes non-N2K sources', () => {
    const map = buildSourceLabelMap(sourcesData)
    const serial1Keys = [...map.keys()].filter((k) => k.startsWith('SERIAL1'))
    expect(serial1Keys).toHaveLength(0)
  })

  it('returns empty map for empty sourcesData', () => {
    const map = buildSourceLabelMap({})
    expect(map.size).toBe(0)
  })
})

describe('detectInstanceConflicts', () => {
  const makeDevice = (
    overrides: Partial<N2kDeviceEntry> & {
      sourceRef: string
      connection: string
    }
  ): N2kDeviceEntry => ({
    src: '0',
    srcAddr: '0',
    ...overrides
  })

  it('returns no conflicts when devices have different instances', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 0,
        pgns: { '127505': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 1,
        pgns: { '127505': '' }
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('detects conflict when two devices share instance and PGNs', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 0,
        pgns: { '127505': '', '130312': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 0,
        pgns: { '127505': '', '127506': '' }
      })
    ]
    const conflicts = detectInstanceConflicts(devices)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].deviceInstance).toBe(0)
    expect(conflicts[0].sharedPGNs).toEqual(['127505'])
    expect(conflicts[0].deviceA.sourceRef).toBe('C.1')
    expect(conflicts[0].deviceB.sourceRef).toBe('C.2')
  })

  it('returns no conflict when devices share instance but have disjoint PGNs', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 0,
        pgns: { '127505': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 0,
        pgns: { '130312': '' }
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('handles devices with no pgns', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 0
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 0
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('skips devices with undefined deviceInstance', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        pgns: { '127505': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        pgns: { '127505': '' }
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('ignores protocol/management PGNs (every device sends those)', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 0,
        pgns: { '60928': '', '126996': '', '126993': '', '59904': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 0,
        pgns: { '60928': '', '126996': '', '126993': '', '59904': '' }
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('detects conflict on data PGNs even when protocol PGNs also overlap', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 0,
        pgns: { '60928': '', '126996': '', '127505': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 0,
        pgns: { '60928': '', '126996': '', '127505': '' }
      })
    ]
    const conflicts = detectInstanceConflicts(devices)
    expect(conflicts).toHaveLength(1)
    // Only the data PGN should be listed, not protocol PGNs
    expect(conflicts[0].sharedPGNs).toEqual(['127505'])
  })

  it('detects multiple conflicts in a group of three', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 5,
        pgns: { '127505': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 5,
        pgns: { '127505': '' }
      }),
      makeDevice({
        sourceRef: 'C.3',
        connection: 'C',
        src: '3',
        deviceInstance: 5,
        pgns: { '127505': '' }
      })
    ]
    // 3 devices → 3 pairs: (1,2), (1,3), (2,3)
    expect(detectInstanceConflicts(devices)).toHaveLength(3)
  })

  it('no conflict when devices share PGN but have different data instances', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 3,
        pgns: { '127508': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 3,
        pgns: { '127508': '' }
      })
    ]
    const pgnDataInstances = {
      'C.1': { '127508': [0] },
      'C.2': { '127508': [100, 101, 102, 103] }
    }
    expect(detectInstanceConflicts(devices, pgnDataInstances)).toHaveLength(0)
  })

  it('conflict when devices share PGN with overlapping data instances', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 3,
        pgns: { '127508': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 3,
        pgns: { '127508': '' }
      })
    ]
    const pgnDataInstances = {
      'C.1': { '127508': [0, 1] },
      'C.2': { '127508': [1, 2] }
    }
    const conflicts = detectInstanceConflicts(devices, pgnDataInstances)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].sharedPGNs).toEqual(['127508'])
  })

  it('conservative fallback when pgnDataInstances not provided', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 3,
        pgns: { '127508': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 3,
        pgns: { '127508': '' }
      })
    ]
    // No pgnDataInstances → flags conservatively
    expect(detectInstanceConflicts(devices)).toHaveLength(1)
  })

  it('mixed: PGN with non-overlapping instances excluded, PGN without data flagged', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 3,
        pgns: { '127501': '', '127508': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 3,
        pgns: { '127501': '', '127508': '' }
      })
    ]
    // 127501: different instances → no conflict
    // 127508: no instance data → conservative flag
    const pgnDataInstances = {
      'C.1': { '127501': [20] },
      'C.2': { '127501': [21] }
    }
    const conflicts = detectInstanceConflicts(devices, pgnDataInstances)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].sharedPGNs).toEqual(['127508'])
  })

  it('uses pgnInstances from sources API over pgnDataInstances', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 3,
        pgns: { '127505': '' },
        pgnInstances: { '127505': [0] }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 3,
        pgns: { '127505': '' },
        pgnInstances: { '127505': [1] }
      })
    ]
    // pgnInstances on device takes priority — different instances → no conflict
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('no conflict when temp PGN has same instance but different source (compound key)', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '111',
        deviceInstance: 0,
        pgns: { '130312': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '109',
        deviceInstance: 0,
        pgns: { '130312': '' }
      })
    ]
    const pgnSourceKeys = {
      'C.1': { '130312': ['0:Inside Temperature'] },
      'C.2': { '130312': ['0:Main Cabin Temperature'] }
    }
    // Same instance 0 but different source → no conflict
    expect(
      detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    ).toHaveLength(0)
  })

  it('conflict when temp PGN has same instance AND same source (compound key)', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '111',
        deviceInstance: 0,
        pgns: { '130312': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '109',
        deviceInstance: 0,
        pgns: { '130312': '' }
      })
    ]
    const pgnSourceKeys = {
      'C.1': { '130312': ['0:Inside Temperature'] },
      'C.2': { '130312': ['0:Inside Temperature'] }
    }
    const conflicts = detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].sharedPGNs).toEqual(['130312'])
  })

  it('temp PGN with no pgnSourceKeys data for either device clears the conflict', () => {
    // Temp/humidity PGNs are keyed by full SK path. If neither device
    // currently publishes the PGN to the SK tree, there is nothing to
    // collide on — falling back to the bare device instance would
    // re-introduce false positives for separately-keyed sources.
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '111',
        deviceInstance: 0,
        pgns: { '130312': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '109',
        deviceInstance: 0,
        pgns: { '130312': '' }
      })
    ]
    const pgnSourceKeys = {}
    expect(
      detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    ).toHaveLength(0)
  })

  it('temp PGN with pgnSourceKeys for only one device clears the conflict', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '111',
        deviceInstance: 0,
        pgns: { '130312': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '109',
        deviceInstance: 0,
        pgns: { '130312': '' }
      })
    ]
    const pgnSourceKeys = {
      'C.1': { '130312': ['environment.inside.temperature'] }
    }
    expect(
      detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    ).toHaveLength(0)
  })

  it('non-temp PGNs still use instance-only check even when pgnSourceKeys present', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'C.1',
        connection: 'C',
        src: '1',
        deviceInstance: 0,
        pgns: { '127505': '' }
      }),
      makeDevice({
        sourceRef: 'C.2',
        connection: 'C',
        src: '2',
        deviceInstance: 0,
        pgns: { '127505': '' }
      })
    ]
    const pgnSourceKeys = {
      'C.1': { '127505': ['0:Fuel'] },
      'C.2': { '127505': ['0:Water'] }
    }
    // 127505 is NOT a compound key PGN — pgnSourceKeys ignored, falls through
    // to conservative check (no pgnDataInstances → conflict flagged)
    expect(
      detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    ).toHaveLength(1)
  })

  it('no conflict for same deviceInstance on different connections (multi-bus)', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'can0.1',
        connection: 'can0',
        src: '1',
        deviceInstance: 0,
        pgns: { '127505': '', '130312': '' }
      }),
      makeDevice({
        sourceRef: 'can1.1',
        connection: 'can1',
        src: '1',
        deviceInstance: 0,
        pgns: { '127505': '', '130312': '' }
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('ignores proprietary PGNs when they are the only shared PGN', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'can0.189',
        connection: 'can0',
        src: '189',
        deviceInstance: 0,
        pgns: { '65284': '' }
      }),
      makeDevice({
        sourceRef: 'can0.169',
        connection: 'can0',
        src: '169',
        deviceInstance: 0,
        pgns: { '65284': '' }
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(0)
  })

  it('excludes proprietary PGNs from sharedPGNs but still reports real conflicts', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'can0.1',
        connection: 'can0',
        src: '1',
        deviceInstance: 0,
        pgns: { '65284': '', '127488': '' }
      }),
      makeDevice({
        sourceRef: 'can0.2',
        connection: 'can0',
        src: '2',
        deviceInstance: 0,
        pgns: { '65284': '', '127488': '' }
      })
    ]
    const conflicts = detectInstanceConflicts(devices)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].sharedPGNs).toEqual(['127488'])
  })

  // Reproduces the false-positive nmbath reported: a YDTC-13 (Main Cabin
  // Temperature, instance 0) and a YDHS-01 (Inside Temperature,
  // instance 0) share PGN 130312 but route to disjoint SK leaf paths,
  // so they are not in conflict. The keys here are the same shape
  // buildPgnSourceKeysFromTree produces server-side from the live tree.
  it('YDTC-13 vs YDHS-01 on instance 0 is not a 130312 conflict', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'N2K.c096820059aabb99',
        connection: 'N2K',
        src: '109',
        deviceInstance: 0,
        pgns: { '130312': '', '130316': '' }
      }),
      makeDevice({
        sourceRef: 'N2K.c096aa0059a164be',
        connection: 'N2K',
        src: '111',
        deviceInstance: 0,
        pgns: { '130312': '', '130316': '' }
      })
    ]
    const pgnSourceKeys = {
      'N2K.c096820059aabb99': {
        '130312': ['environment.inside.mainCabin.temperature'],
        '130316': ['environment.inside.mainCabin.temperature']
      },
      'N2K.c096aa0059a164be': {
        '130312': ['environment.inside.temperature'],
        '130316': ['environment.inside.temperature']
      }
    }
    expect(
      detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    ).toHaveLength(0)
  })

  // PGN 130310 (legacy combined Environmental Parameters) has no
  // instance or source field — the only meaningful key is which fixed
  // fields a device populates, visible as disjoint SK leaf paths. A
  // DST810 (sea temperature) and an SCX-20 (outside temperature +
  // pressure) both on device instance 0 are not in conflict.
  it('DST810 vs SCX-20 on instance 0 is not a 130310 conflict', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'IPG100.35',
        connection: 'IPG100',
        src: '35',
        deviceInstance: 0,
        pgns: { '130310': '' }
      }),
      makeDevice({
        sourceRef: 'IPG100.4',
        connection: 'IPG100',
        src: '4',
        deviceInstance: 0,
        pgns: { '130310': '' }
      })
    ]
    const pgnSourceKeys = {
      'IPG100.35': {
        '130310': ['environment.water.temperature']
      },
      'IPG100.4': {
        '130310': [
          'environment.outside.pressure',
          'environment.outside.temperature'
        ]
      }
    }
    expect(
      detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    ).toHaveLength(0)
  })

  it('flags 130310 overlaps keyed by bus address for CAN-name devices', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'IPG100.c0ffee0000000004',
        connection: 'IPG100',
        srcAddr: '4',
        src: '4',
        deviceInstance: 0,
        pgns: { '130310': '' }
      }),
      makeDevice({
        sourceRef: 'IPG100.c0ffee0000000007',
        connection: 'IPG100',
        srcAddr: '7',
        src: '7',
        deviceInstance: 0,
        pgns: { '130310': '' }
      })
    ]
    const pgnSourceKeys = {
      'IPG100.4': { '130310': ['environment.outside.pressure'] },
      'IPG100.7': { '130310': ['environment.outside.pressure'] }
    }
    expect(
      detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    ).toHaveLength(1)
  })

  it('still flags 130310 when published leaf paths overlap', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'IPG100.4',
        connection: 'IPG100',
        src: '4',
        deviceInstance: 0,
        pgns: { '130310': '' }
      }),
      makeDevice({
        sourceRef: 'IPG100.7',
        connection: 'IPG100',
        src: '7',
        deviceInstance: 0,
        pgns: { '130310': '' }
      })
    ]
    const pgnSourceKeys = {
      'IPG100.4': {
        '130310': ['environment.outside.pressure']
      },
      'IPG100.7': {
        '130310': [
          'environment.outside.pressure',
          'environment.outside.temperature'
        ]
      }
    }
    const conflicts = detectInstanceConflicts(devices, undefined, pgnSourceKeys)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].sharedPGNs).toEqual(['130310'])
  })

  it('flags 130310 conservatively when no source-key data exists', () => {
    const devices: N2kDeviceEntry[] = [
      makeDevice({
        sourceRef: 'IPG100.35',
        connection: 'IPG100',
        src: '35',
        deviceInstance: 0,
        pgns: { '130310': '' }
      }),
      makeDevice({
        sourceRef: 'IPG100.4',
        connection: 'IPG100',
        src: '4',
        deviceInstance: 0,
        pgns: { '130310': '' }
      })
    ]
    expect(detectInstanceConflicts(devices)).toHaveLength(1)
  })
})

describe('isProprietaryPGN', () => {
  it('recognises the single-frame addressed slot', () => {
    expect(isProprietaryPGN(61184)).toBe(true)
    expect(isProprietaryPGN(61183)).toBe(false)
    expect(isProprietaryPGN(61185)).toBe(false)
  })

  it('recognises the single-frame non-addressed range', () => {
    expect(isProprietaryPGN(65279)).toBe(false)
    expect(isProprietaryPGN(65280)).toBe(true)
    expect(isProprietaryPGN(65284)).toBe(true)
    expect(isProprietaryPGN(65535)).toBe(true)
    expect(isProprietaryPGN(65536)).toBe(false)
  })

  it('recognises the fast-packet addressed slot', () => {
    expect(isProprietaryPGN(126720)).toBe(true)
    expect(isProprietaryPGN(126719)).toBe(false)
    expect(isProprietaryPGN(126721)).toBe(false)
  })

  it('recognises the fast-packet non-addressed range', () => {
    expect(isProprietaryPGN(130815)).toBe(false)
    expect(isProprietaryPGN(130816)).toBe(true)
    expect(isProprietaryPGN(131071)).toBe(true)
    expect(isProprietaryPGN(131072)).toBe(false)
  })

  it('accepts string input', () => {
    expect(isProprietaryPGN('65284')).toBe(true)
    expect(isProprietaryPGN('127488')).toBe(false)
  })

  it('rejects non-numeric input', () => {
    expect(isProprietaryPGN('not-a-number')).toBe(false)
  })
})

describe('isRemoveSourceFailure', () => {
  it('treats a 2xx response as success', () => {
    expect(isRemoveSourceFailure(200, true, false)).toBe(false)
    expect(isRemoveSourceFailure(200, true, true)).toBe(false)
  })

  it('treats a 404 on a missing-from-status ref as success', () => {
    // The stale-saved-ref case: a device that re-registered under a new
    // transport leaves an old ref in the saved group. The server 404s
    // because that ref is genuinely gone — which is exactly the outcome
    // the user wanted, so the optimistic removal must stick.
    expect(isRemoveSourceFailure(404, false, true)).toBe(false)
  })

  it('treats a 404 on a still-tracked ref as a failure', () => {
    // Not missing from status: a 404 here is unexpected, so revert.
    expect(isRemoveSourceFailure(404, false, false)).toBe(true)
  })

  it('treats auth and server errors as failures regardless of status flag', () => {
    expect(isRemoveSourceFailure(401, false, true)).toBe(true)
    expect(isRemoveSourceFailure(403, false, true)).toBe(true)
    expect(isRemoveSourceFailure(500, false, true)).toBe(true)
    expect(isRemoveSourceFailure(401, false, false)).toBe(true)
    expect(isRemoveSourceFailure(403, false, false)).toBe(true)
    expect(isRemoveSourceFailure(500, false, false)).toBe(true)
  })
})
