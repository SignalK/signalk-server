import { describe, it, expect } from 'vitest'
import {
  convertValue,
  convertValueToSI,
  getAvailableUnits,
  type PresetDetails,
  type UnitDefinitions
} from './unitConversion'

const DEFINITIONS: UnitDefinitions = {
  'm/s': {
    conversions: {
      kn: {
        formula: 'value * 1.94384',
        inverseFormula: 'value * 0.514444',
        symbol: 'kn'
      },
      'km/h': {
        formula: 'value * 3.6',
        inverseFormula: 'value * 0.277778',
        symbol: 'km/h'
      }
    }
  }
}

const PRESET: PresetDetails = {
  categories: { speed: { targetUnit: 'kn' } }
}

describe('convertValue', () => {
  it('converts to the path-specific override unit', () => {
    const converted = convertValue(10, 'm/s', 'speed', PRESET, DEFINITIONS, {
      targetUnit: 'km/h'
    })
    expect(converted).toEqual({ value: 36, unit: 'km/h' })
  })

  it('converts to the preset target unit when there is no override', () => {
    const converted = convertValue(10, 'm/s', 'speed', PRESET, DEFINITIONS)
    expect(converted?.unit).toBe('kn')
  })

  it('converts to the target unit without a preset', () => {
    const converted = convertValue(10, 'm/s', 'speed', null, DEFINITIONS, {
      targetUnit: 'km/h'
    })
    expect(converted).toEqual({ value: 36, unit: 'km/h' })
  })

  it('reports no conversion when the target unit is the SI unit', () => {
    expect(
      convertValue(10, 'm/s', 'speed', PRESET, DEFINITIONS, {
        targetUnit: 'm/s'
      })
    ).toBeNull()
  })

  it('uses the formula a custom unit carries', () => {
    const converted = convertValue(10, 'm/s', 'custom', PRESET, DEFINITIONS, {
      targetUnit: 'kn',
      formula: 'value * 2',
      symbol: 'kn'
    })
    expect(converted).toEqual({ value: 20, unit: 'kn' })
  })

  it('leaves the base category in SI units', () => {
    expect(convertValue(10, 'm/s', 'base', PRESET, DEFINITIONS)).toEqual({
      value: 10,
      unit: 'm/s'
    })
  })
})

describe('convertValueToSI', () => {
  it('converts back from the preset target unit', () => {
    expect(
      convertValueToSI(10, 'm/s', 'speed', PRESET, DEFINITIONS)
    ).toBeCloseTo(5.14444)
  })

  it('converts back from the path-specific override unit', () => {
    expect(
      convertValueToSI(36, 'm/s', 'speed', PRESET, DEFINITIONS, {
        targetUnit: 'km/h'
      })
    ).toBeCloseTo(10)
  })

  it('uses the inverse formula a custom unit carries', () => {
    expect(
      convertValueToSI(20, 'm/s', 'custom', PRESET, DEFINITIONS, {
        formula: 'value * 2',
        inverseFormula: 'value / 2'
      })
    ).toBe(10)
  })

  it('has no way back from a custom unit without an inverse formula', () => {
    expect(
      convertValueToSI(20, 'm/s', 'custom', PRESET, DEFINITIONS, {
        formula: 'value * 2'
      })
    ).toBeNull()
  })

  it('returns a value shown in SI as it is', () => {
    expect(convertValueToSI(3, 'm/s', 'base', PRESET, DEFINITIONS)).toBe(3)
  })

  it('has no way back without a category or a known target unit', () => {
    expect(
      convertValueToSI(3, 'm/s', undefined, PRESET, DEFINITIONS)
    ).toBeNull()
    expect(convertValueToSI(3, 'm/s', 'speed', null, DEFINITIONS)).toBeNull()
    expect(convertValueToSI(3, 'm/s', 'speed', PRESET, null)).toBeNull()
  })
})

describe('getAvailableUnits', () => {
  it('offers the SI unit even when its definition does not list it', () => {
    expect(getAvailableUnits('m/s', DEFINITIONS).map((u) => u.unit)).toEqual([
      'm/s',
      'kn',
      'km/h'
    ])
  })
})
