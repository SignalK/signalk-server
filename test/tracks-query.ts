import { expect } from 'chai'
import { Temporal } from '@js-temporal/polyfill'
import { parseTracksQuery } from '../dist/api/tracks/query.js'

const parse = (query: Record<string, unknown>) => parseTracksQuery(query)
const errorsFrom = (query: Record<string, unknown>) =>
  parse(query).errors.join('; ')

const NOW_FIXED = Temporal.Instant.from('2026-08-31T12:00:00Z')

describe('Track API query parsing', () => {
  describe('time window', () => {
    // A duration is resolved into from/to rather than passed through, so these
    // assert the window it produces rather than the parsed Duration itself.
    const windowSeconds = (query: Record<string, unknown>) => {
      const { request } = parseTracksQuery(query, NOW_FIXED)
      return request.from && request.to
        ? request.to.epochMilliseconds / 1000 -
            request.from.epochMilliseconds / 1000
        : undefined
    }

    it('accepts an ISO 8601 duration', () => {
      const { errors } = parseTracksQuery({ duration: 'PT2H' }, NOW_FIXED)
      expect(errors).to.be.empty
      expect(windowSeconds({ duration: 'PT2H' })).to.equal(7200)
    })

    it('accepts a bare integer as seconds, as the History API does', () => {
      const { errors } = parseTracksQuery({ duration: '900' }, NOW_FIXED)
      expect(errors).to.be.empty
      expect(windowSeconds({ duration: '900' })).to.equal(900)
    })

    it('rejects a duration that is neither', () => {
      expect(errorsFrom({ duration: '2h' })).to.match(/ISO 8601 duration/)
    })

    it('rejects a negative duration', () => {
      // Temporal accepts a leading minus, but a negative window would end
      // before it starts.
      expect(errorsFrom({ duration: '-PT1H', context: 'self' })).to.match(
        /must be a positive duration/
      )
    })

    it('rejects a zero duration, in both forms', () => {
      expect(errorsFrom({ duration: 'PT0S', context: 'self' })).to.match(
        /must be a positive duration/
      )
      expect(errorsFrom({ duration: '0', context: 'self' })).to.match(
        /must be a positive duration/
      )
    })

    it('rejects an out-of-range duration rather than throwing', () => {
      // Temporal refuses a total above its safe range, so the seconds fallback
      // has to catch: otherwise a bad query string surfaces as a 500.
      expect(
        errorsFrom({ duration: '99999999999999999999', context: 'self' })
      ).to.match(/out of range/)
    })

    it('rejects a non-positive resolution', () => {
      expect(errorsFrom({ resolution: 'PT0S', duration: 'PT1H' })).to.match(
        /resolution must be a positive duration/
      )
    })

    it('accepts ISO 8601 instants for from and to', () => {
      const { request, errors } = parse({
        from: '2026-06-01T00:00:00Z',
        to: '2026-06-14T00:00:00Z'
      })
      expect(errors).to.be.empty
      expect(request.from?.toString()).to.contain('2026-06-01')
      expect(request.to?.toString()).to.contain('2026-06-14')
    })

    it('rejects a future from once to has defaulted to now', () => {
      // `to` defaults to now, so a from in the future makes the window run
      // backwards. Checking order before that default would not see it.
      const errorsAtFixedNow = (query: Record<string, unknown>) =>
        parseTracksQuery(query, NOW_FIXED).errors.join('; ')
      expect(errorsAtFixedNow({ from: '2027-01-01T00:00:00Z' })).to.match(
        /from must be before to/
      )
      expect(
        errorsAtFixedNow({ from: '2027-01-01T00:00:00Z', duration: 'P7D' })
      ).to.match(/from must be before to/)
    })

    it('allows a window that lies entirely in the future', () => {
      // Legitimate: an empty result, not a malformed query.
      const { errors } = parseTracksQuery(
        { from: '2027-01-01T00:00:00Z', to: '2027-02-01T00:00:00Z' },
        NOW_FIXED
      )
      expect(errors).to.be.empty
    })

    it('rejects from later than to', () => {
      expect(
        errorsFrom({ from: '2026-06-14T00:00:00Z', to: '2026-06-01T00:00:00Z' })
      ).to.match(/from must be before to/)
    })
  })

  describe('to defaults to now', () => {
    // The description always said so; leaving each provider to apply it
    // independently is how two of them answer the same query differently.
    const NOW = Temporal.Instant.from('2026-08-31T12:00:00Z')

    it('resolves an omitted to when from is given', () => {
      const { request } = parseTracksQuery(
        { from: '2026-08-01T00:00:00Z' },
        NOW
      )
      expect(request.to?.toString()).to.equal(NOW.toString())
    })

    it('resolves an omitted to when duration is given', () => {
      const { request } = parseTracksQuery({ duration: 'P7D' }, NOW)
      expect(request.to?.toString()).to.equal(NOW.toString())
    })

    it('leaves an explicit to alone', () => {
      const { request } = parseTracksQuery(
        { from: '2026-08-01T00:00:00Z', to: '2026-08-02T00:00:00Z' },
        NOW
      )
      expect(request.to?.toString()).to.contain('2026-08-02')
    })

    it('handles day-and-larger durations without throwing', () => {
      // Temporal.Instant.subtract refuses day units, since their length
      // depends on a timezone. These windows are absolute, so UTC is the
      // right frame — and P7D is the OpenAPI's own example.
      for (const duration of ['P7D', 'P1M', 'P1Y']) {
        const { errors } = parseTracksQuery({ duration }, NOW)
        expect(errors, duration).to.be.empty
      }
      const { request } = parseTracksQuery({ duration: 'P7D' }, NOW)
      expect(request.from?.toString()).to.contain('2026-08-24')
    })

    it('resolves duration into from, so providers see one window', () => {
      // Three fields describing one window is how two providers answer the
      // same query differently.
      const { request } = parseTracksQuery({ duration: 'P7D' }, NOW)
      expect(request.duration).to.equal(undefined)
      expect(request.from?.toString()).to.contain('2026-08-24')
      expect(request.to?.toString()).to.equal(NOW.toString())
    })

    it('keeps the later start when from and duration disagree', () => {
      // `from` is a floor the caller set deliberately; a longer duration must
      // not reach back past it.
      const { request } = parseTracksQuery(
        { from: '2026-08-29T00:00:00Z', duration: 'P30D' },
        NOW
      )
      expect(request.from?.toString()).to.contain('2026-08-29')
      expect(request.duration).to.equal(undefined)
    })

    it('lets a shorter duration narrow an earlier from', () => {
      const { request } = parseTracksQuery(
        { from: '2026-08-01T00:00:00Z', duration: 'P2D' },
        NOW
      )
      expect(request.from?.toString()).to.contain('2026-08-29')
    })

    it('leaves to unset on an unbounded single-context query', () => {
      // No window was asked for, so inventing an end would silently bound it.
      const { request, errors } = parseTracksQuery({ context: 'self' }, NOW)
      expect(errors).to.be.empty
      expect(request.to).to.equal(undefined)
    })
  })

  describe('unbounded queries', () => {
    // A single vessel over all time is the point of keeping own-vessel data
    // forever; the same query across every context the server has seen is not.
    it('allows no time window when a single context is given', () => {
      const { errors } = parse({ context: 'self' })
      expect(errors).to.be.empty
    })

    it('allows no time window for every context', () => {
      const { request, errors } = parse({ contexts: '*', imported: 'true' })
      expect(errors).to.be.empty
      expect(request.contexts).to.equal(undefined)
      expect(request.imported).to.equal(true)
    })

    it('does not exempt imported=true from the window', () => {
      expect(errorsFrom({ imported: 'true' })).to.match(
        /time window .* is required/
      )
    })

    it('rejects * given alongside context', () => {
      expect(errorsFrom({ contexts: '*', context: 'self' })).to.match(
        /cannot be given with both context and contexts/
      )
    })

    it('rejects * in context alongside contexts', () => {
      expect(errorsFrom({ contexts: 'self', context: '*' })).to.match(
        /cannot be given with both context and contexts/
      )
    })

    it('rejects * listed with other contexts', () => {
      expect(errorsFrom({ contexts: '*,self', duration: 'PT1H' })).to.match(
        /\* already means every context/
      )
    })

    it('rejects no time window with no context', () => {
      expect(errorsFrom({})).to.match(/time window .* is required/)
    })

    it('rejects no time window across several contexts', () => {
      expect(errorsFrom({ contexts: 'vessels.a,vessels.b' })).to.match(
        /time window .* is required/
      )
    })

    it('allows several contexts when a window is given', () => {
      const { errors } = parse({
        contexts: 'vessels.a,vessels.b',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
    })
  })

  describe('context', () => {
    it('qualifies a bare id with vessels.', () => {
      const { request } = parse({ context: 'urn:mrn:imo:mmsi:123456789' })
      expect(request.contexts).to.deep.equal([
        'vessels.urn:mrn:imo:mmsi:123456789'
      ])
    })

    it('leaves an explicit prefix alone, so aircraft can be queried', () => {
      const { request } = parse({
        context: 'aircraft.urn:mrn:imo:mmsi:111222333'
      })
      expect(request.contexts).to.deep.equal([
        'aircraft.urn:mrn:imo:mmsi:111222333'
      ])
    })

    it('deduplicates repeated contexts', () => {
      // Otherwise the same vessel appears twice in the FeatureCollection.
      const { request } = parse({ contexts: 'self,self', duration: 'PT1H' })
      expect(request.contexts).to.deep.equal(['vessels.self'])
    })

    it('splits a comma-separated list', () => {
      const { request } = parse({
        contexts: 'self, vessels.a ',
        duration: 'PT1H'
      })
      expect(request.contexts).to.have.length(2)
    })
  })

  describe('bbox', () => {
    it('reads west,south,east,north in GeoJSON order', () => {
      const { request, errors } = parse({
        bbox: '24.5,59.9,25.2,60.3',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
      expect(request.bbox).to.deep.equal([24.5, 59.9, 25.2, 60.3])
    })

    it('accepts a box crossing the antimeridian, where west > east', () => {
      const { request, errors } = parse({
        bbox: '175,-10,-175,10',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
      expect(request.bbox).to.deep.equal([175, -10, -175, 10])
    })

    it('rejects south greater than north', () => {
      expect(
        errorsFrom({ bbox: '24,60.3,25,59.9', duration: 'PT1H' })
      ).to.match(/south .* must not be greater than north/)
    })

    it('rejects the wrong number of values', () => {
      expect(errorsFrom({ bbox: '24,60,25', duration: 'PT1H' })).to.match(
        /four comma-separated numbers/
      )
    })

    it('rejects a blank component rather than reading it as zero', () => {
      // Number('') is 0, not NaN, so a missing value would otherwise pass the
      // finite check and silently place an edge on the equator.
      expect(
        errorsFrom({ bbox: '24.5,,25.2,60.3', duration: 'PT1H' })
      ).to.match(/four comma-separated numbers/)
      expect(
        errorsFrom({ bbox: '24.5, ,25.2,60.3', duration: 'PT1H' })
      ).to.match(/four comma-separated numbers/)
    })

    it('rejects out-of-range coordinates', () => {
      expect(errorsFrom({ bbox: '24,60,25,120', duration: 'PT1H' })).to.match(
        /latitudes must be between/
      )
    })
  })

  describe('clip', () => {
    const BOX = '24.5,59.9,25.2,60.3'

    it('clips by default when a bbox is given', () => {
      const { request, errors } = parse({ bbox: BOX, duration: 'PT1H' })
      expect(errors).to.be.empty
      expect(request.clip).to.equal(true)
    })

    it('returns whole tracks with clip=false', () => {
      const { request, errors } = parse({
        bbox: BOX,
        clip: 'false',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
      expect(request.clip).to.equal(false)
    })

    it('accepts the valueless form as true', () => {
      const { request } = parse({ bbox: BOX, clip: '', duration: 'PT1H' })
      expect(request.clip).to.equal(true)
    })

    it('passes nothing to clip to without a bbox', () => {
      const { request, errors } = parse({ clip: 'true', duration: 'PT1H' })
      expect(errors).to.be.empty
      expect(request).to.not.have.property('clip')
    })

    it('rejects a value that is not a boolean', () => {
      expect(
        errorsFrom({ bbox: BOX, clip: 'sometimes', duration: 'PT1H' })
      ).to.match(/clip must be true or false/)
    })
  })

  describe('thinning', () => {
    it('accepts maxPoints as a point budget', () => {
      const { request, errors } = parse({ maxPoints: '5000', duration: 'PT1H' })
      expect(errors).to.be.empty
      expect(request.maxPoints).to.equal(5000)
    })

    it('rejects hex and exponential maxPoints', () => {
      // Number() reads both, so a typo would silently become a different
      // budget rather than an error.
      expect(errorsFrom({ maxPoints: '0x10', duration: 'PT1H' })).to.match(
        /positive integer/
      )
      expect(errorsFrom({ maxPoints: '1e3', duration: 'PT1H' })).to.match(
        /positive integer/
      )
    })

    it('rejects a maxPoints above the safe integer range', () => {
      // Number() rounds above 2^53, so this would otherwise be accepted as
      // 9007199254740992 — a different budget than the one requested.
      expect(
        errorsFrom({ maxPoints: '9007199254740993', duration: 'PT1H' })
      ).to.match(/positive integer/)
    })

    it('rejects a non-positive maxPoints', () => {
      expect(errorsFrom({ maxPoints: '0', duration: 'PT1H' })).to.match(
        /positive integer/
      )
    })

    it('treats epsilon as implying simplify', () => {
      const { request, errors } = parse({ epsilon: '5', duration: 'PT1H' })
      expect(errors).to.be.empty
      expect(request.epsilon).to.equal(5)
      expect(request.simplify).to.equal(true)
    })

    it('accepts simplify on its own, leaving the tolerance to the provider', () => {
      const { request } = parse({
        simplify: 'true',
        bbox: '24,59,25,61',
        duration: 'PT1H'
      })
      expect(request.simplify).to.equal(true)
      expect(request.epsilon).to.equal(undefined)
    })

    it('rejects epsilon combined with simplify=false', () => {
      // epsilon implies simplification, so asking for both is contradictory.
      expect(
        errorsFrom({ epsilon: '5', simplify: 'false', duration: 'PT1H' })
      ).to.match(/cannot be combined with epsilon/)
    })

    it('accepts resolution as a duration', () => {
      const { request, errors } = parse({
        resolution: 'PT1M',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
      expect(request.resolution?.toString()).to.equal('PT1M')
    })

    // A provider needs this as a number of milliseconds, and
    // `Temporal.Duration.total()` refuses day-and-larger units without a
    // reference date. Both independent provider implementations tripped over
    // it, so the parser hands over hours-and-below.
    it('normalises a calendar-unit resolution to hours', () => {
      for (const [given, expected] of [
        ['P1D', 'PT24H'],
        ['P7D', 'PT168H'],
        ['P1W', 'PT168H']
      ]) {
        const { request, errors } = parse({
          resolution: given,
          duration: 'PT1H'
        })
        expect(errors, given).to.be.empty
        expect(request.resolution?.toString(), given).to.equal(expected)
      }
    })

    it('leaves a resolution that is already hours or below alone', () => {
      for (const given of ['PT30S', 'PT5M', 'PT2H']) {
        const { request } = parse({ resolution: given, duration: 'PT1H' })
        expect(request.resolution?.toString(), given).to.equal(given)
      }
    })

    // The property that matters: whatever the parser emits, a provider can call
    // total() on it without a reference date.
    it('emits a resolution every provider can total()', () => {
      for (const given of ['PT30S', 'P1D', 'P7D', 'P1W', '3600']) {
        const { request, errors } = parse({
          resolution: given,
          duration: 'PT1H'
        })
        // Asserted before the no-throw check: without these, a query that
        // failed to parse would leave resolution undefined and the optional
        // call would pass by doing nothing.
        expect(errors, given).to.be.empty
        expect(request.resolution, given).to.not.be.undefined
        expect(
          () => request.resolution!.total({ unit: 'milliseconds' }),
          given
        ).to.not.throw()
      }
    })

    // Temporal refuses a date beyond its supported range, so normalising a
    // duration large enough to overshoot it throws. That is a bad query string,
    // and it has to surface as a 400 rather than escaping as a 500.
    it('rejects a resolution too large to normalise', () => {
      expect(
        errorsFrom({ resolution: 'P100000001D', duration: 'PT1H' })
      ).to.match(/resolution is out of range/)
    })

    it('still accepts a large but representable resolution', () => {
      const { request, errors } = parse({
        resolution: 'P1000000D',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
      expect(request.resolution?.toString()).to.equal('PT24000000H')
    })

    // Timestamps carry milliseconds, so a finer spacing cannot thin anything.
    // Accepting it meant handing a provider a value no store could act on.
    it('rejects a resolution below one millisecond', () => {
      expect(
        errorsFrom({ resolution: 'PT0.0005S', duration: 'PT1H' })
      ).to.match(/resolution must be at least one millisecond/)
    })

    it('accepts a resolution of exactly one millisecond', () => {
      const { request, errors } = parse({
        resolution: 'PT0.001S',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
      expect(request.resolution?.total({ unit: 'milliseconds' })).to.equal(1)
    })

    // A month is 744h measured from January and 672h from February, so a
    // spacing expressed in one is ambiguous rather than merely awkward.
    it('rejects a resolution in years or months', () => {
      for (const given of ['P1M', 'P1Y', 'P2M']) {
        expect(
          errorsFrom({ resolution: given, duration: 'PT1H' }),
          given
        ).to.match(/must not use years or months/)
      }
    })
  })

  describe('properties', () => {
    it('splits a comma-separated list of paths', () => {
      const { request, errors } = parse({
        properties: 'navigation.speedOverGround,environment.wind.speedApparent',
        duration: 'PT1H'
      })
      expect(errors).to.be.empty
      expect(request.properties).to.deep.equal([
        'navigation.speedOverGround',
        'environment.wind.speedApparent'
      ])
    })

    it('trims and deduplicates', () => {
      const { request } = parse({
        properties: ' navigation.speedOverGround , navigation.speedOverGround ',
        duration: 'PT1H'
      })
      expect(request.properties).to.deep.equal(['navigation.speedOverGround'])
    })

    it('is absent when not asked for', () => {
      expect(parse({ duration: 'PT1H' }).request.properties).to.equal(undefined)
    })

    it('rejects a path that is not a Signal K path', () => {
      // These arrive from a client, and Path is a branded type whose guarantee
      // would be hollow if anything were cast into it.
      expect(
        errorsFrom({
          properties: 'navigation/speedOverGround',
          duration: 'PT1H'
        })
      ).to.match(/invalid Signal K path/)
      expect(errorsFrom({ properties: 'a..b', duration: 'PT1H' })).to.match(
        /invalid Signal K path/
      )
    })

    it('rejects a blank value', () => {
      expect(errorsFrom({ properties: '  ', duration: 'PT1H' })).to.match(
        /properties must not be empty/
      )
      expect(errorsFrom({ properties: ' , ', duration: 'PT1H' })).to.match(
        /properties must not be empty/
      )
    })
  })

  describe('flags', () => {
    it('reads a valueless times as true', () => {
      const { request } = parse({ times: '', duration: 'PT1H' })
      expect(request.times).to.equal(true)
    })

    it('honours times=false', () => {
      const { request } = parse({ times: 'false', duration: 'PT1H' })
      expect(request.times).to.equal(false)
    })

    it('rejects an unparseable flag', () => {
      expect(errorsFrom({ times: 'maybe', duration: 'PT1H' })).to.match(
        /must be true or false/
      )
    })

    it('reads geometry=false for a metadata-only listing', () => {
      const { request } = parse({ geometry: 'false', duration: 'PT1H' })
      expect(request.geometry).to.equal(false)
    })
  })

  // A present-but-blank value is a malformed query, not an omitted parameter.
  // Reading `?duration=` as absent would skip the time-window check instead of
  // telling the client what was wrong.
  describe('blank values', () => {
    it('rejects a blank duration rather than treating it as omitted', () => {
      expect(errorsFrom({ duration: '   ', context: 'self' })).to.match(
        /duration must not be empty/
      )
    })

    it('rejects a blank from and to', () => {
      expect(errorsFrom({ from: '', duration: 'PT1H' })).to.match(
        /from must not be empty/
      )
      expect(errorsFrom({ to: '', duration: 'PT1H' })).to.match(
        /to must not be empty/
      )
    })

    it('rejects a blank context', () => {
      expect(errorsFrom({ context: '', duration: 'PT1H' })).to.match(
        /context must not be empty/
      )
    })

    it('rejects a blank bbox, maxPoints and epsilon', () => {
      expect(errorsFrom({ bbox: '  ', duration: 'PT1H' })).to.match(
        /bbox must not be empty/
      )
      expect(errorsFrom({ maxPoints: ' ', duration: 'PT1H' })).to.match(
        /positive integer/
      )
      expect(errorsFrom({ epsilon: '', duration: 'PT1H' })).to.match(
        /positive number of metres/
      )
    })

    it('still treats an absent parameter as omitted', () => {
      const { request, errors } = parse({ context: 'self' })
      expect(errors).to.be.empty
      expect(request.duration).to.equal(undefined)
    })
  })

  // The shapes below are what express produces: `?maxPoints[x]=1` parses into
  // an object, a repeated key into an array, and a bare `?times` into ''.
  describe('parameters', () => {
    it('rejects an unknown parameter rather than ignoring it', () => {
      // Silently dropping a filter a client asked for is how a client ends up
      // trusting an unfiltered answer.
      expect(errorsFrom({ duration: 'PT1H', circle: '500' })).to.match(
        /unknown query parameter: circle/
      )
    })

    it('rejects a known parameter whose value is not a single scalar', () => {
      // Dropped rather than refused, the value would be lost; and a flag reads
      // a missing scalar as '', which is true, so geometry[x]=1 would mean
      // geometry=true.
      expect(errorsFrom({ duration: 'PT1H', maxPoints: { x: '1' } })).to.match(
        /maxPoints must be a single value/
      )
      expect(errorsFrom({ duration: 'PT1H', geometry: { x: '1' } })).to.match(
        /geometry must be a single value/
      )
    })

    it('rejects a repeated parameter rather than keeping its first value', () => {
      // Taking the first element would answer a query the client did not send.
      expect(
        errorsFrom({ duration: 'PT1H', contexts: ['self', 'vessels.x'] })
      ).to.match(/contexts must be a single value/)
      expect(
        errorsFrom({ duration: 'PT1H', bbox: ['0,0,1,1', '2,2,3,3'] })
      ).to.match(/bbox must be a single value/)
    })

    it('still accepts a valueless flag', () => {
      expect(parse({ duration: 'PT1H', times: '' }).errors).to.be.empty
    })

    it('accepts the singular context as well as contexts', () => {
      expect(parse({ context: 'self' }).errors).to.be.empty
    })
  })

  it('collects several errors rather than stopping at the first', () => {
    const { errors } = parse({ duration: '2h', bbox: 'nope', maxPoints: '-1' })
    expect(errors.length).to.be.greaterThan(1)
  })
})
