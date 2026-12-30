import { expect } from 'chai'
import { Type } from '@sinclair/typebox'
import { check, parseInstant } from '../../src/api/validate'

const Point = Type.Object({
  name: Type.String(),
  position: Type.Object({
    latitude: Type.Number(),
    longitude: Type.Number()
  })
})

describe('check', () => {
  it('returns the value when it matches the schema', () => {
    const input = { name: 'a', position: { latitude: 60, longitude: 25 } }
    const result = check(Point, input, 'point')
    expect(result.ok).to.equal(true)
    if (result.ok) {
      // Typed access proves the result narrows to Static<typeof Point>
      expect(result.value.position.latitude).to.equal(60)
      expect(result.value).to.equal(input)
    }
  })

  it('names the field path of the first error', () => {
    const result = check(
      Point,
      { name: 'a', position: { latitude: 'north', longitude: 25 } },
      'point'
    )
    expect(result.ok).to.equal(false)
    if (!result.ok) {
      expect(result.error).to.match(/^Invalid point at \/position\/latitude: /)
    }
  })

  it('reports a missing required property', () => {
    const result = check(Point, { name: 'a' }, 'point')
    expect(result.ok).to.equal(false)
    if (!result.ok) {
      expect(result.error).to.contain('/position')
    }
  })

  it('reports a root-level mismatch with a root path', () => {
    const result = check(Point, 'not an object', 'point')
    expect(result.ok).to.equal(false)
    if (!result.ok) {
      expect(result.error).to.match(/^Invalid point at \/: /)
    }
  })
})

describe('parseInstant', () => {
  it('returns a UTC instant unchanged', () => {
    expect(parseInstant('2026-02-28T12:34:56Z', 'from')).to.deep.equal({
      ok: true,
      value: '2026-02-28T12:34:56Z'
    })
  })

  it('normalizes an offset to UTC, landing on the previous day', () => {
    expect(parseInstant('2026-02-28T00:00:00+02:00', 'from')).to.deep.equal({
      ok: true,
      value: '2026-02-27T22:00:00Z'
    })
  })

  it('keeps fractional-second precision, dropping trailing zeros', () => {
    expect(
      parseInstant('2026-02-28T00:00:00.123456789Z', 'from')
    ).to.deep.equal({ ok: true, value: '2026-02-28T00:00:00.123456789Z' })
    expect(parseInstant('2026-02-28T00:00:00.120Z', 'from')).to.deep.equal({
      ok: true,
      value: '2026-02-28T00:00:00.12Z'
    })
  })

  it('rejects an impossible calendar date', () => {
    const result = parseInstant('2026-02-30T00:00:00Z', 'from')
    expect(result.ok).to.equal(false)
    if (!result.ok) {
      expect(result.error).to.contain('from')
    }
  })

  it('rejects a date without a time', () => {
    expect(parseInstant('2026-02-28', 'from').ok).to.equal(false)
  })

  it('rejects a local time without an offset', () => {
    expect(parseInstant('2026-02-28T00:00:00', 'from').ok).to.equal(false)
  })

  it('rejects a non-string value', () => {
    for (const value of [1772236800000, null, undefined, {}]) {
      const result = parseInstant(value, 'to')
      expect(result.ok).to.equal(false)
      if (!result.ok) {
        expect(result.error).to.contain('to must be')
      }
    }
  })
})
