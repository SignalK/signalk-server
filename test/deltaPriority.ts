import { SourceRef } from '@signalk/server-api'
import assert from 'assert'
import {
  getToPreferredDelta,
  isOverrideDormantUnderGroups,
  PriorityGroupConfig,
  SourcePrioritiesData
} from '../src/deltaPriority'
import chai from 'chai'
chai.should()

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeDelta(sourceRef: string, path: string, value: number | null): any {
  return {
    context: 'self',
    updates: [
      {
        $source: sourceRef,
        values: [{ path, value }]
      }
    ]
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function accepted(result: any): boolean {
  return result.updates[0].values.length > 0
}

describe('toPreferredDelta logic', () => {
  it('handles undefined values', () => {
    const sourcePreferences: SourcePrioritiesData = {}
    const toPreferredDelta = getToPreferredDelta({
      overrides: sourcePreferences,
      unknownSourceTimeout: 200
    })

    const delta = toPreferredDelta(
      {
        context: 'self',
        updates: [
          {
            meta: [
              {
                path: 'environment.wind.speedApparent',
                value: { units: 'A' }
              }
            ]
          }
        ]
      },
      new Date(),
      'self'
    )
    assert(delta.updates[0].values === undefined)
  })

  it('works', () => {
    const sourcePreferences: SourcePrioritiesData = {
      'environment.wind.speedApparent': [
        {
          sourceRef: 'a' as SourceRef,
          timeout: 0
        },
        {
          sourceRef: 'b' as SourceRef,
          timeout: 150
        },
        {
          sourceRef: 'c' as SourceRef,
          timeout: 150
        }
      ]
    }
    const toPreferredDelta = getToPreferredDelta({
      overrides: sourcePreferences,
      unknownSourceTimeout: 200
    })

    // The engine decides by comparing the `now` it is handed against the
    // configured timeouts, so the delays are advanced on a virtual clock
    // rather than slept through. Real timers put several of the steps
    // below within a few milliseconds of a 150ms boundary, where a late
    // callback flips the comparison and drops an emission.
    let clock = 0
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: any[] = []
    const expectedResult: string[] = []
    let n = 0
    function push(sourceRef: string, delay: number, shouldBeEmitted: boolean) {
      clock += delay
      if (shouldBeEmitted) {
        expectedResult.push(sourceRef)
      }
      result.push(
        toPreferredDelta(
          {
            context: 'self',
            updates: [
              {
                $source: sourceRef,
                values: [
                  {
                    path: 'environment.wind.speedApparent',
                    value: n++
                  }
                ]
              }
            ]
          },
          new Date(clock),
          'self'
        )
      )
    }

    push('a', 0, true)
    push('b', 50, false)
    push('c', 50, false)
    push('b', 100, true)
    push('a', 0, true)
    push('b', 10, false)
    push('c', 10, false)
    push('c', 150, true)
    push('b', 10, true)
    push('c', 10, false)
    push('c', 150, true)
    push('a', 10, true)
    push('b', 10, false)
    push('d', 0, false)
    push('c', 10, false)
    push('c', 150, true)
    push('d', 205, true)

    result
      .filter((r) => r.updates[0].values.length > 0)
      .map((r) => r.updates[0].$source)
      .should.eql(expectedResult)
  })
})

describe('disabled source (timeout=-1)', () => {
  const PATH = 'environment.wind.speedApparent'

  it('disabled source in path-level config is always rejected', () => {
    const pathConfig: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'a' as SourceRef, timeout: 0 },
        { sourceRef: 'b' as SourceRef, timeout: -1 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    const r1 = toPreferred(makeDelta('b', PATH, 1), new Date(t), 'self')
    assert(!accepted(r1), 'disabled b rejected initially')

    const r2 = toPreferred(
      makeDelta('b', PATH, 2),
      new Date(t + 999999),
      'self'
    )
    assert(!accepted(r2), 'disabled b rejected even after long delay')
  })

  it('enabled siblings still work when a source is disabled', () => {
    const pathConfig: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'a' as SourceRef, timeout: 0 },
        { sourceRef: 'b' as SourceRef, timeout: -1 },
        { sourceRef: 'c' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')

    const r1 = toPreferred(makeDelta('b', PATH, 2), new Date(t + 1), 'self')
    assert(!accepted(r1), 'disabled b rejected')

    const r2 = toPreferred(makeDelta('c', PATH, 3), new Date(t + 5001), 'self')
    assert(accepted(r2), 'enabled c accepted after timeout')
  })

  it('disabled preferred source allows next source to win', () => {
    const pathConfig: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'a' as SourceRef, timeout: -1 },
        { sourceRef: 'b' as SourceRef, timeout: 0 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    const r1 = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    assert(!accepted(r1), 'disabled preferred source a rejected')

    const r2 = toPreferred(makeDelta('b', PATH, 2), new Date(t), 'self')
    assert(accepted(r2), 'next source b accepted')

    const r3 = toPreferred(makeDelta('a', PATH, 3), new Date(t + 1), 'self')
    assert(!accepted(r3), 'disabled a still rejected')
  })
})

describe('path-level displaces unknown incumbent', () => {
  const PATH = 'environment.wind.speedApparent'

  it('configured source displaces unknown incumbent immediately', () => {
    // An unknown (unconfigured) source publishes the path first and
    // becomes 'latest'. When the user's configured source arrives, it
    // must win immediately — otherwise the configured source gets
    // permanently shadowed by the unconfigured one.
    const pathConfig: SourcePrioritiesData = {
      [PATH]: [{ sourceRef: 'venus' as SourceRef, timeout: 60000 }]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    const r1 = toPreferred(makeDelta('n2k', PATH, 1), new Date(t), 'self')
    assert(accepted(r1), 'first n2k delta accepted (nothing else seen yet)')

    const r2 = toPreferred(
      makeDelta('venus', PATH, 2),
      new Date(t + 100),
      'self'
    )
    assert(accepted(r2), 'configured venus displaces unconfigured n2k')

    const r3 = toPreferred(makeDelta('n2k', PATH, 3), new Date(t + 200), 'self')
    assert(!accepted(r3), 'n2k rejected while configured venus is winning')
  })

  it("configured source's timeout holds off unknown competitors", () => {
    // With a 60s timeout configured, an unknown source must not steal
    // the slot after just unknownSourceTimeout.
    const pathConfig: SourcePrioritiesData = {
      [PATH]: [{ sourceRef: 'plugin' as SourceRef, timeout: 60000 }]
    }
    const toPreferred = getToPreferredDelta({
      overrides: pathConfig,
      unknownSourceTimeout: 10000
    })
    const t = 1000000

    toPreferred(makeDelta('plugin', PATH, 1), new Date(t), 'self')

    const r1 = toPreferred(
      makeDelta('n2k', PATH, 2),
      new Date(t + 11000),
      'self'
    )
    assert(
      !accepted(r1),
      'unknown n2k rejected within configured timeout even past unknownSourceTimeout'
    )

    const r2 = toPreferred(
      makeDelta('n2k', PATH, 3),
      new Date(t + 60001),
      'self'
    )
    assert(accepted(r2), 'unknown n2k accepted after configured timeout')
  })

  it('unknown source that briefly won does not self-renew forever', () => {
    // If the configured source goes silent just long enough for an
    // unknown source to squeeze in, the unknown source must not then
    // self-renew via the "latest.sourceRef === sourceRef" rule —
    // otherwise a transient gap permanently shadows the configured
    // preference.
    const pathConfig: SourcePrioritiesData = {
      [PATH]: [{ sourceRef: 'plugin' as SourceRef, timeout: 1000 }]
    }
    const toPreferred = getToPreferredDelta({
      overrides: pathConfig,
      unknownSourceTimeout: 500
    })
    const t = 1000000

    toPreferred(makeDelta('plugin', PATH, 1), new Date(t), 'self')

    const r1 = toPreferred(
      makeDelta('n2k', PATH, 2),
      new Date(t + 1500),
      'self'
    )
    assert(accepted(r1), 'n2k accepted after plugin goes silent')

    const r2 = toPreferred(
      makeDelta('plugin', PATH, 3),
      new Date(t + 1501),
      'self'
    )
    assert(accepted(r2), 'plugin reclaims the slot from unknown incumbent')
  })
})

describe('alerts bypass priority', () => {
  const ALERT = 'alerts.propulsion.port.oilPressureLow'

  it('an alert from a low-priority source is accepted', () => {
    const pathConfig: SourcePrioritiesData = {
      [ALERT]: [
        { sourceRef: 'plotter' as SourceRef, timeout: 5000 },
        { sourceRef: 'i70' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    toPreferred(makeDelta('plotter', ALERT, 1), new Date(t), 'self')
    const r = toPreferred(makeDelta('i70', ALERT, 2), new Date(t + 1), 'self')
    assert(
      accepted(r),
      'i70 alert accepted despite plotter being higher priority'
    )
  })

  it('a path merely starting with the word alerts is still prioritised', () => {
    // The bypass covers `alerts` and `alerts.*`. A path such as
    // `alertsHistory.count` is an ordinary measurement, and a `startsWith`
    // that dropped the dot would quietly exempt it.
    const NEAR_MISS = 'alertsHistory.count'
    const pathConfig: SourcePrioritiesData = {
      [NEAR_MISS]: [
        { sourceRef: 'plotter' as SourceRef, timeout: 5000 },
        { sourceRef: 'i70' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    toPreferred(makeDelta('plotter', NEAR_MISS, 1), new Date(t), 'self')
    const r = toPreferred(
      makeDelta('i70', NEAR_MISS, 2),
      new Date(t + 1),
      'self'
    )
    assert(!accepted(r), 'a non-alert path must still obey source priority')
  })

  it('an alert from a disabled source is still accepted', () => {
    const pathConfig: SourcePrioritiesData = {
      [ALERT]: [{ sourceRef: 'i70' as SourceRef, timeout: -1 }]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const r = toPreferred(makeDelta('i70', ALERT, 1), new Date(1000000), 'self')
    assert(accepted(r), 'disabled source alert still accepted')
  })
})

describe('notifications bypass priority', () => {
  const NOTI = 'notifications.instrument.NoFix'

  it('notification from low-priority source is accepted', () => {
    const pathConfig: SourcePrioritiesData = {
      [NOTI]: [
        { sourceRef: 'plotter' as SourceRef, timeout: 5000 },
        { sourceRef: 'i70' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    toPreferred(makeDelta('plotter', NOTI, 1), new Date(t), 'self')
    const r = toPreferred(makeDelta('i70', NOTI, 2), new Date(t + 1), 'self')
    assert(
      accepted(r),
      'i70 notification accepted despite plotter being higher priority'
    )
  })

  it('notification from disabled source is still accepted', () => {
    const pathConfig: SourcePrioritiesData = {
      [NOTI]: [{ sourceRef: 'i70' as SourceRef, timeout: -1 }]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const r = toPreferred(makeDelta('i70', NOTI, 1), new Date(1000000), 'self')
    assert(accepted(r), 'disabled source notification still accepted')
  })

  it('path-level config on a notification path is ignored', () => {
    const pathConfig: SourcePrioritiesData = {
      [NOTI]: [{ sourceRef: 'plotter' as SourceRef, timeout: 5000 }]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const t = 1000000

    toPreferred(makeDelta('plotter', NOTI, 1), new Date(t), 'self')
    const r = toPreferred(makeDelta('i70', NOTI, 2), new Date(t + 1), 'self')
    assert(accepted(r), 'unconfigured source still wins on notification path')
  })

  it('non-notification path in same scenario still respects priority', () => {
    const pathConfig: SourcePrioritiesData = {
      'environment.wind.speedApparent': [
        { sourceRef: 'plotter' as SourceRef, timeout: 5000 },
        { sourceRef: 'i70' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const PATH = 'environment.wind.speedApparent'
    const t = 1000000

    toPreferred(makeDelta('plotter', PATH, 1), new Date(t), 'self')
    const r = toPreferred(makeDelta('i70', PATH, 2), new Date(t + 1), 'self')
    assert(
      !accepted(r),
      'i70 rejected on regular path because plotter is higher priority'
    )
  })
})

describe('non-self context', () => {
  it('non-self context deltas pass through unchanged', () => {
    const pathConfig: SourcePrioritiesData = {
      'environment.wind.speedApparent': [
        { sourceRef: 'a' as SourceRef, timeout: 0 },
        { sourceRef: 'b' as SourceRef, timeout: -1 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: pathConfig })
    const PATH = 'environment.wind.speedApparent'

    // Even disabled source b passes through for non-self context
    const delta = makeDelta('b', PATH, 1)
    delta.context = 'vessels.urn:mrn:imo:1234567'
    const r = toPreferred(delta, new Date(1000000), 'self')
    assert(accepted(r), 'non-self context should pass through unchanged')
  })
})

describe('transport-agnostic CAN Name matching', () => {
  const CAN = 'c0788c00e7e04312'
  const PATH = 'navigation.speedOverGround'

  it('accepts same CAN Name under a different provider', () => {
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: `YDEN02.${CAN}` as SourceRef, timeout: 0 },
        { sourceRef: 'derived-data' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: cfg })
    // Delta arrives via a remote Signal K server with the remote
    // providerId baked into $source.
    const r = toPreferred(
      makeDelta(`canhat.${CAN}`, PATH, 5),
      new Date(1000000),
      'self'
    )
    assert(
      accepted(r),
      'same CAN Name under a different provider should be treated as the ranked source'
    )
  })

  it('blocks a disabled CAN Name across providers', () => {
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'derived-data' as SourceRef, timeout: 0 },
        { sourceRef: `YDEN02.${CAN}` as SourceRef, timeout: -1 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: cfg })
    const r = toPreferred(
      makeDelta(`canhat.${CAN}`, PATH, 5),
      new Date(1000000),
      'self'
    )
    assert(
      !accepted(r),
      'blacklisting a CAN Name under one provider should block it under any provider'
    )
  })

  it('does not conflate NMEA 0183 talkers across providers', () => {
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'serial0.GP' as SourceRef, timeout: 0 },
        { sourceRef: 'tcp.GP' as SourceRef, timeout: -1 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides: cfg })
    // serial0.GP is the preferred source; tcp.GP is disabled.
    // Both share the suffix "GP" but that is not a unique identity.
    const rDisabled = toPreferred(
      makeDelta('tcp.GP', PATH, 1),
      new Date(1000000),
      'self'
    )
    assert(!accepted(rDisabled), 'tcp.GP is disabled, so blocked')
    const rAllowed = toPreferred(
      makeDelta('serial0.GP', PATH, 2),
      new Date(1000100),
      'self'
    )
    assert(accepted(rAllowed), 'serial0.GP is allowed')
  })
})

describe('canonicalise sourceRef (useCanName=false providers)', () => {
  const CAN = 'c0788c00e7e04312'
  const PATH = 'navigation.headingMagnetic'

  it('matches a saved canName ranking against numeric-form deltas', () => {
    // Provider has useCanName off so $source is "can0.4" but the admin
    // UI saved the priority in canName form (because multiSourcePaths
    // canonicalised on read). The canonicalise getter is what closes
    // the loop.
    const canonical = (ref: string) => (ref === 'can0.4' ? `can0.${CAN}` : ref)
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: `can0.${CAN}` as SourceRef, timeout: 0 },
        { sourceRef: 'derived-data' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({
      overrides: cfg,
      canonicalise: canonical
    })
    const r = toPreferred(
      makeDelta('can0.4', PATH, 5),
      new Date(1000000),
      'self'
    )
    assert(
      accepted(r),
      'numeric-form delta should match canName-form ranking via canonicalise'
    )
  })

  it('still respects rank order across canonicalised sources', () => {
    // Two canName devices both publish; rank-2 must wait for rank-1
    // to go silent past the timeout. Identity matching is required for
    // the timeout rule to engage at all.
    const CAN_A = 'c1111111111aaaaa'
    const CAN_B = 'c2222222222bbbbb'
    const canonical = (ref: string) => {
      if (ref === 'can0.5') return `can0.${CAN_A}`
      if (ref === 'can0.7') return `can0.${CAN_B}`
      return ref
    }
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: `can0.${CAN_A}` as SourceRef, timeout: 0 },
        { sourceRef: `can0.${CAN_B}` as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({
      overrides: cfg,
      canonicalise: canonical
    })
    // Rank-1 wins immediately.
    let r = toPreferred(makeDelta('can0.5', PATH, 1), new Date(1000000), 'self')
    assert(accepted(r), 'rank-1 should win')
    // Rank-2 within the timeout window: rejected.
    r = toPreferred(makeDelta('can0.7', PATH, 2), new Date(1001000), 'self')
    assert(!accepted(r), 'rank-2 should be held off while rank-1 is fresh')
    // Rank-2 after the timeout window: accepted.
    r = toPreferred(makeDelta('can0.7', PATH, 3), new Date(1010000), 'self')
    assert(accepted(r), 'rank-2 should take over after rank-1 timeout')
  })

  it('fan-out path passes every source unchanged regardless of ranking', () => {
    // Path is configured with the FANOUT sentinel; the engine must
    // deliver every source's value, including unconfigured ones,
    // without identity matching.
    const FAN_PATH = 'navigation.gnss.satellitesInView'
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: `can0.${CAN}` as SourceRef, timeout: 0 },
        { sourceRef: 'derived-data' as SourceRef, timeout: 5000 }
      ],
      [FAN_PATH]: [{ sourceRef: '*' as SourceRef, timeout: 0 }]
    }
    const toPreferred = getToPreferredDelta({ overrides: cfg })
    const r1 = toPreferred(
      makeDelta('can0.4', FAN_PATH, 5),
      new Date(1000000),
      'self'
    )
    const r2 = toPreferred(
      makeDelta('can0.7', FAN_PATH, 8),
      new Date(1000010),
      'self'
    )
    const r3 = toPreferred(
      makeDelta('whatever', FAN_PATH, 12),
      new Date(1000020),
      'self'
    )
    assert(accepted(r1), 'first source delivered')
    assert(accepted(r2), 'second source delivered')
    assert(accepted(r3), 'unconfigured source delivered too')
  })

  it('fan-out marker on one path does not affect other paths', () => {
    const FAN_PATH = 'navigation.gnss.satellitesInView'
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: `can0.${CAN}` as SourceRef, timeout: 0 },
        { sourceRef: 'other' as SourceRef, timeout: 5000 }
      ],
      [FAN_PATH]: [{ sourceRef: '*' as SourceRef, timeout: 0 }]
    }
    const canonical = (ref: string) => (ref === 'can0.9' ? `can0.${CAN}` : ref)
    const toPreferred = getToPreferredDelta({
      overrides: cfg,
      canonicalise: canonical
    })
    // PATH should still respect rank-1.
    const r1 = toPreferred(
      makeDelta('can0.9', PATH, 5),
      new Date(1000000),
      'self'
    )
    assert(accepted(r1), 'rank-1 wins on the non-fan-out path')
    // Unranked source on PATH within the timeout window is rejected.
    const r2 = toPreferred(
      makeDelta('whatever', PATH, 6),
      new Date(1001000),
      'self'
    )
    assert(!accepted(r2), 'unranked competitor blocked on non-fan-out path')
  })

  it('falls through unchanged when canonicalise has no translation', () => {
    // Cold-boot: address claim hasn't arrived yet, canonical map empty.
    // Engine must treat the delta as an unknown source per existing
    // semantics, not crash.
    const canonical = (ref: string) => ref
    const cfg: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: `can0.${CAN}` as SourceRef, timeout: 0 },
        { sourceRef: 'derived-data' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({
      overrides: cfg,
      canonicalise: canonical
    })
    const r = toPreferred(
      makeDelta('can0.4', PATH, 5),
      new Date(1000000),
      'self'
    )
    // Path is configured, the only known source has not appeared; the
    // unknown delta sneaks in as the first arrival per existing
    // "unknown that briefly wins" semantics. No fix from us — just
    // confirming we don't crash on missing translation.
    assert(accepted(r), 'unknown first-arrival is accepted (existing rule)')
  })
})

describe('group-aware resolution', () => {
  const PATH = 'environment.wind.speedApparent'

  it('group ranking applies dynamically when path has no override', () => {
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 5000
    })
    const t = 1000000

    // a wins immediately as rank-1
    let r = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'rank-1 a accepted')

    // b within fallback window: rejected
    r = toPreferred(makeDelta('b', PATH, 2), new Date(t + 1000), 'self')
    assert(!accepted(r), 'rank-2 b held off while a is fresh')

    // b after fallback: accepted
    r = toPreferred(makeDelta('b', PATH, 3), new Date(t + 6000), 'self')
    assert(accepted(r), 'rank-2 b takes over after fallback')
  })

  it('override outranks group ranking on the same path', () => {
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const overrides: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'c' as SourceRef, timeout: 0 },
        { sourceRef: 'a' as SourceRef, timeout: 5000 }
      ]
    }
    const toPreferred = getToPreferredDelta({
      groups,
      overrides,
      fallbackMs: 5000
    })
    const t = 1000000

    // c wins (override rank-1)
    let r = toPreferred(makeDelta('c', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'override rank-1 c accepted')

    // b is in the group but the override doesn't list it; resolver hits
    // the override (because path is in overrides) so b is unknown to that
    // precedences map. With a known incumbent (c), b is rejected.
    r = toPreferred(makeDelta('b', PATH, 2), new Date(t + 100), 'self')
    assert(!accepted(r), 'b in group but not in override is unknown')
  })

  it('inactive group is excluded from resolution', () => {
    const groups: PriorityGroupConfig[] = [
      { id: 'g1', sources: ['a', 'b'], inactive: true }
    ]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 5000
    })
    const t = 1000000

    // Both a and b accepted as they arrive — no active config.
    let r = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'a accepted (group inactive)')
    r = toPreferred(makeDelta('b', PATH, 2), new Date(t + 100), 'self')
    assert(accepted(r), 'b accepted (group inactive)')
  })

  it('source not in any group passes through', () => {
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 5000
    })
    const r = toPreferred(makeDelta('z', PATH, 1), new Date(1000000), 'self')
    assert(accepted(r), 'unconfigured source passes through')
  })

  it('group ranking applies dynamically as new publishers join', () => {
    // The frozen-snapshot bug: under the old engine, a path with one
    // publisher at save time got dropped from priorities entirely;
    // a second publisher joining later flowed through unfiltered.
    // With group-aware resolution, the group ranking applies the
    // moment the second source emits.
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 5000
    })
    const t = 1000000

    // Only a publishes for a while.
    let r = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'a accepted (sole publisher)')

    // Now b joins — it must be ranked behind a per the group order.
    r = toPreferred(makeDelta('b', PATH, 2), new Date(t + 100), 'self')
    assert(!accepted(r), 'b held off — group ranking applied dynamically')
  })

  it('group ranking honours canonicalise for canName matching', () => {
    const CAN_A = 'c1111111111aaaaa'
    const CAN_B = 'c2222222222bbbbb'
    const canonical = (ref: string) => {
      if (ref === 'can0.5') return `can0.${CAN_A}`
      if (ref === 'can0.7') return `can0.${CAN_B}`
      return ref
    }
    const groups: PriorityGroupConfig[] = [
      {
        id: 'g1',
        sources: [`YDEN02.${CAN_A}`, `YDEN02.${CAN_B}`]
      }
    ]
    const toPreferred = getToPreferredDelta({
      groups,
      canonicalise: canonical,
      fallbackMs: 5000
    })
    const t = 1000000

    // Numeric-form delta resolves via canonicalise + canName identity to
    // the group's rank-1 entry.
    let r = toPreferred(makeDelta('can0.5', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'rank-1 (canName) wins via canonicalise')

    r = toPreferred(makeDelta('can0.7', PATH, 2), new Date(t + 1000), 'self')
    assert(!accepted(r), 'rank-2 held off')
  })

  it('fan-out override on a path bypasses group ranking', () => {
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const overrides: SourcePrioritiesData = {
      [PATH]: [{ sourceRef: '*' as SourceRef, timeout: 0 }]
    }
    const toPreferred = getToPreferredDelta({
      groups,
      overrides
    })
    const t = 1000000
    const r1 = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    const r2 = toPreferred(makeDelta('b', PATH, 2), new Date(t + 100), 'self')
    const r3 = toPreferred(makeDelta('z', PATH, 3), new Date(t + 200), 'self')
    assert(accepted(r1) && accepted(r2) && accepted(r3), 'all sources fan out')
  })

  it('overlapping group sources: first match wins', () => {
    // The validator on the server rejects this, but the engine must
    // not crash if the config slips through. First-found-wins.
    const groups: PriorityGroupConfig[] = [
      { id: 'g1', sources: ['a', 'b'] },
      { id: 'g2', sources: ['a', 'c'] }
    ]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 5000
    })
    const t = 1000000

    // a is in g1 (first occurrence). g1's ranking [a, b] applies to its
    // paths; a wins, b would be rank-2.
    let r = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'a accepted as g1 rank-1')
    r = toPreferred(makeDelta('b', PATH, 2), new Date(t + 100), 'self')
    assert(!accepted(r), 'b held off as g1 rank-2')
  })

  it('path claimed by group blocks unconfigured source from passthrough', () => {
    // Real bug from the field: a group ranks two GPSes, but a separate
    // unconfigured source (e.g. derived-data WMM) also publishes the
    // same path. Without claim-on-publish, the unconfigured source
    // bypasses priority filtering and oscillates the cache's preferred
    // winner against the group's rank-1.
    const groups: PriorityGroupConfig[] = [
      { id: 'g1', sources: ['gps-a', 'gps-b'] }
    ]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 5000
    })
    const t = 1000000

    // Group rank-1 emits first → claims the path for g1.
    let r = toPreferred(makeDelta('gps-a', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'gps-a accepted as g1 rank-1')

    // Unconfigured source emits — must be rejected because g1 owns the
    // path now and gps-a is fresh.
    r = toPreferred(
      makeDelta('derived-data', PATH, 99),
      new Date(t + 100),
      'self'
    )
    assert(
      !accepted(r),
      'derived-data rejected: g1 owns path and gps-a is fresh'
    )

    // After gps-a goes silent past timeout, derived-data still loses
    // to gps-b (group rank-2) under the existing fallback rule, but
    // also loses to its own LOWESTPRECEDENCE timeout vs nobody.
    r = toPreferred(makeDelta('gps-b', PATH, 2), new Date(t + 6000), 'self')
    assert(accepted(r), 'gps-b takes over after gps-a timeout')

    // derived-data (unconfigured) still rejected — gps-b is now fresh.
    r = toPreferred(
      makeDelta('derived-data', PATH, 100),
      new Date(t + 6100),
      'self'
    )
    assert(!accepted(r), 'derived-data still rejected: gps-b is fresh')
  })

  it('unconfigured source on uncovered path still passes through', () => {
    // Negative case: a path NEVER touched by any group source must
    // not be claimed by any group, so unconfigured sources keep
    // working as today.
    const groups: PriorityGroupConfig[] = [
      { id: 'g1', sources: ['gps-a', 'gps-b'] }
    ]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 5000
    })
    // No group source ever publishes this path — derived-data is
    // alone here.
    const r = toPreferred(
      makeDelta('derived-data', 'environment.outside.pressure', 101300),
      new Date(1000000),
      'self'
    )
    assert(accepted(r), 'derived-data passthrough on uncovered path')
  })
})

describe('null values', () => {
  const PATH = 'navigation.position'
  const overrides: SourcePrioritiesData = {
    [PATH]: [
      { sourceRef: 'primary' as SourceRef, timeout: 0 },
      { sourceRef: 'backup' as SourceRef, timeout: 5000 }
    ]
  }
  const t = 1000000

  it('a backup takes over from a winner that keeps sending null', () => {
    const toPreferred = getToPreferredDelta({ overrides })

    let r = toPreferred(makeDelta('primary', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'primary accepted')

    r = toPreferred(
      makeDelta('primary', PATH, null),
      new Date(t + 1000),
      'self'
    )
    assert(accepted(r), "primary's null reaches consumers while it holds")

    r = toPreferred(makeDelta('backup', PATH, 2), new Date(t + 2000), 'self')
    assert(!accepted(r), 'backup waits out its timeout')

    for (let s = 3; s <= 5; s++) {
      toPreferred(
        makeDelta('primary', PATH, null),
        new Date(t + s * 1000),
        'self'
      )
    }

    r = toPreferred(makeDelta('backup', PATH, 3), new Date(t + 5100), 'self')
    assert(accepted(r), 'backup takes over 5 s after the last real value')

    r = toPreferred(
      makeDelta('primary', PATH, null),
      new Date(t + 6000),
      'self'
    )
    assert(!accepted(r), "primary's null does not displace backup")

    r = toPreferred(makeDelta('primary', PATH, 4), new Date(t + 7000), 'self')
    assert(accepted(r), 'primary takes the path back with a real value')
  })

  it('a null passes only while its source holds the path or none does', () => {
    const toPreferred = getToPreferredDelta({ overrides })

    let r = toPreferred(makeDelta('backup', PATH, null), new Date(t), 'self')
    assert(accepted(r), 'null passes before any source holds the path')

    r = toPreferred(makeDelta('backup', PATH, 1), new Date(t + 100), 'self')
    assert(accepted(r), 'backup takes the free path')

    r = toPreferred(makeDelta('backup', PATH, null), new Date(t + 200), 'self')
    assert(accepted(r), "the winner's own null passes")

    r = toPreferred(makeDelta('primary', PATH, null), new Date(t + 300), 'self')
    assert(!accepted(r), "another source's null does not displace the winner")
  })

  it('only the first null on a free path reaches consumers', () => {
    const toPreferred = getToPreferredDelta({ overrides })

    let r = toPreferred(makeDelta('primary', PATH, null), new Date(t), 'self')
    assert(accepted(r), "primary's null passes on the free path")

    r = toPreferred(makeDelta('backup', PATH, null), new Date(t + 100), 'self')
    assert(!accepted(r), "backup's null does not join it")

    r = toPreferred(makeDelta('backup', PATH, 1), new Date(t + 200), 'self')
    assert(accepted(r), "backup's real value takes over at once")
  })

  it("another source's null leaves a timed-out winner in place", () => {
    const toPreferred = getToPreferredDelta({ overrides })

    let r = toPreferred(makeDelta('backup', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'backup takes the free path')

    const timeout = makeDelta('backup', PATH, null)
    timeout.updates[0].values[0].state = { timedOut: true }
    r = toPreferred(timeout, new Date(t + 30000), 'self')
    assert(accepted(r), "backup's timeout reaches consumers")

    r = toPreferred(
      makeDelta('primary', PATH, null),
      new Date(t + 30100),
      'self'
    )
    assert(!accepted(r), "primary's null does not take over the path")

    r = toPreferred(makeDelta('primary', PATH, 2), new Date(t + 30200), 'self')
    assert(accepted(r), 'primary takes the path with a real value')
  })

  it("the winner's null passes after its canName became known", () => {
    const CAN = 'c0788c00e7e04312'
    let claimSeen = false
    const toPreferred = getToPreferredDelta({
      overrides: {
        [PATH]: [
          { sourceRef: `can0.${CAN}` as SourceRef, timeout: 0 },
          { sourceRef: 'backup' as SourceRef, timeout: 5000 }
        ]
      },
      canonicalise: (ref: string) =>
        claimSeen && ref === 'can0.4' ? `can0.${CAN}` : ref
    })

    let r = toPreferred(makeDelta('can0.4', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'can0.4 takes the free path under its numeric ref')

    claimSeen = true
    r = toPreferred(makeDelta('can0.4', PATH, null), new Date(t + 1000), 'self')
    assert(accepted(r), "the winner's null reaches consumers")

    r = toPreferred(makeDelta('backup', PATH, 2), new Date(t + 5100), 'self')
    assert(accepted(r), 'backup takes over 5 s after the last real value')
  })

  it("the winner's null passes through another provider", () => {
    const CAN = 'c0788c00e7e04312'
    const toPreferred = getToPreferredDelta({
      overrides: {
        [PATH]: [
          { sourceRef: `YDEN02.${CAN}` as SourceRef, timeout: 0 },
          { sourceRef: 'backup' as SourceRef, timeout: 5000 }
        ]
      }
    })

    let r = toPreferred(
      makeDelta(`YDEN02.${CAN}`, PATH, 1),
      new Date(t),
      'self'
    )
    assert(accepted(r), 'the device takes the path through YDEN02')

    r = toPreferred(
      makeDelta(`canhat.${CAN}`, PATH, null),
      new Date(t + 1000),
      'self'
    )
    assert(accepted(r), "the same device's null passes through canhat")
  })

  it('a disabled source never forwards a null', () => {
    const toPreferred = getToPreferredDelta({
      overrides: {
        [PATH]: [
          { sourceRef: 'primary' as SourceRef, timeout: 0 },
          { sourceRef: 'backup' as SourceRef, timeout: -1 }
        ]
      }
    })

    const r = toPreferred(makeDelta('backup', PATH, null), new Date(t), 'self')
    assert(!accepted(r), "disabled backup's null is dropped")
  })
})

describe('staleness timeouts', () => {
  const PATH = 'navigation.speedOverGround'

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function makeTimeoutDelta(sourceRef: string): any {
    return {
      context: 'self',
      updates: [
        {
          $source: sourceRef,
          values: [
            {
              path: PATH,
              value: null,
              state: {
                timedOut: true,
                lastValue: { timestamp: '2026-01-01T00:00:00.000Z', value: 1 }
              }
            }
          ]
        }
      ]
    }
  }

  it('a timeout from a source that lost the path does not take it back', () => {
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const toPreferred = getToPreferredDelta({ groups, fallbackMs: 5000 })
    const t = 1000000

    let r = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'rank-1 a accepted')

    r = toPreferred(makeDelta('b', PATH, 2), new Date(t + 6000), 'self')
    assert(accepted(r), 'rank-2 b takes over after a went silent')

    r = toPreferred(makeTimeoutDelta('a'), new Date(t + 6100), 'self')
    assert(!accepted(r), "a's timeout does not displace b")

    r = toPreferred(makeDelta('b', PATH, 3), new Date(t + 6200), 'self')
    assert(accepted(r), 'b keeps the path')
  })

  it("the winner's own timeout passes without restarting the hold window", () => {
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const toPreferred = getToPreferredDelta({ groups, fallbackMs: 5000 })
    const t = 1000000

    let r = toPreferred(makeDelta('a', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'rank-1 a accepted')

    r = toPreferred(makeTimeoutDelta('a'), new Date(t + 6000), 'self')
    assert(
      accepted(r),
      "a's timeout reaches consumers while a still holds the path"
    )

    r = toPreferred(makeDelta('b', PATH, 2), new Date(t + 6100), 'self')
    assert(accepted(r), 'b takes over at once: a has been silent since t')
  })

  it('a timeout passes when no source holds the path yet', () => {
    // A rebuilt engine starts without a winner while the delta cache
    // still holds values that are about to time out.
    const groups: PriorityGroupConfig[] = [{ id: 'g1', sources: ['a', 'b'] }]
    const toPreferred = getToPreferredDelta({ groups, fallbackMs: 5000 })

    const r = toPreferred(makeTimeoutDelta('a'), new Date(1000000), 'self')
    assert(accepted(r), "a's timeout reaches consumers")
  })

  it('a disabled source never forwards a timeout', () => {
    const overrides: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'a' as SourceRef, timeout: 0 },
        { sourceRef: 'b' as SourceRef, timeout: -1 }
      ]
    }
    const toPreferred = getToPreferredDelta({ overrides })

    const r = toPreferred(makeTimeoutDelta('b'), new Date(1000000), 'self')
    assert(!accepted(r), "disabled b's timeout is dropped")
  })

  it("the winner's timeout passes after its canName became known", () => {
    // A useCanName=false provider: the device won under its numeric ref
    // before its address claim was seen, and times out after it was.
    const CAN = 'c0788c00e7e04312'
    let claimSeen = false
    const canonical = (ref: string) =>
      claimSeen && ref === 'can0.4' ? `can0.${CAN}` : ref
    const groups: PriorityGroupConfig[] = [
      { id: 'g1', sources: [`can0.${CAN}`, 'b'] }
    ]
    const toPreferred = getToPreferredDelta({
      groups,
      fallbackMs: 1000,
      unknownSourceTimeout: 1000,
      canonicalise: canonical
    })
    const t = 1000000

    let r = toPreferred(makeDelta('b', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'b claims the path for g1')

    r = toPreferred(makeDelta('can0.4', PATH, 2), new Date(t + 5000), 'self')
    assert(accepted(r), 'can0.4 takes over after b went silent')

    claimSeen = true
    r = toPreferred(makeTimeoutDelta('can0.4'), new Date(t + 6000), 'self')
    assert(accepted(r), "can0.4's timeout reaches consumers")
  })

  it('a winner whose canName turns out disabled never forwards a timeout', () => {
    const CAN = 'c0788c00e7e04312'
    let claimSeen = false
    const canonical = (ref: string) =>
      claimSeen && ref === 'can0.4' ? `can0.${CAN}` : ref
    const overrides: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'b' as SourceRef, timeout: 0 },
        { sourceRef: `can0.${CAN}` as SourceRef, timeout: -1 }
      ]
    }
    const toPreferred = getToPreferredDelta({
      overrides,
      unknownSourceTimeout: 1000,
      canonicalise: canonical
    })
    const t = 1000000

    let r = toPreferred(makeDelta('b', PATH, 1), new Date(t), 'self')
    assert(accepted(r), 'b claims the path')

    r = toPreferred(makeDelta('can0.4', PATH, 2), new Date(t + 5000), 'self')
    assert(accepted(r), 'can0.4 takes over before its canName is known')

    claimSeen = true
    r = toPreferred(makeTimeoutDelta('can0.4'), new Date(t + 6000), 'self')
    assert(!accepted(r), "the disabled device's timeout is dropped")
  })
})

describe('isOverrideDormantUnderGroups', () => {
  it('returns false when no groups exist', () => {
    isOverrideDormantUnderGroups(
      [{ sourceRef: 'foo.A' as SourceRef, timeout: 0 }],
      []
    ).should.equal(false)
  })

  it('returns false when override is empty', () => {
    isOverrideDormantUnderGroups(
      [],
      [{ id: 'g', sources: ['foo.A'], inactive: true }]
    ).should.equal(false)
  })

  it('returns false for fan-out overrides', () => {
    isOverrideDormantUnderGroups(
      [{ sourceRef: '*' as SourceRef, timeout: 0 }],
      [{ id: 'g', sources: ['foo.A'], inactive: true }]
    ).should.equal(false)
  })

  it('returns true when every override source is in an inactive group', () => {
    isOverrideDormantUnderGroups(
      [
        { sourceRef: 'foo.A' as SourceRef, timeout: 0 },
        { sourceRef: 'foo.B' as SourceRef, timeout: 15000 }
      ],
      [{ id: 'g', sources: ['foo.A', 'foo.B'], inactive: true }]
    ).should.equal(true)
  })

  it('returns false when at least one source is in an active group', () => {
    isOverrideDormantUnderGroups(
      [
        { sourceRef: 'foo.A' as SourceRef, timeout: 0 },
        { sourceRef: 'bar.A' as SourceRef, timeout: 15000 }
      ],
      [
        { id: 'g1', sources: ['foo.A'], inactive: true },
        { id: 'g2', sources: ['bar.A'], inactive: false }
      ]
    ).should.equal(false)
  })

  it('returns false when at least one source belongs to no group', () => {
    isOverrideDormantUnderGroups(
      [
        { sourceRef: 'foo.A' as SourceRef, timeout: 0 },
        { sourceRef: 'plugin.derived' as SourceRef, timeout: 15000 }
      ],
      [{ id: 'g', sources: ['foo.A'], inactive: true }]
    ).should.equal(false)
  })

  it('matches sources by canName identity (transport-agnostic)', () => {
    // Override stored in canName form, group also in canName form
    // — both resolve to the same identity even if they came from
    // different transports.
    isOverrideDormantUnderGroups(
      [{ sourceRef: 'YDEN02.c0788c00e7e04312' as SourceRef, timeout: 0 }],
      [
        {
          id: 'g',
          sources: ['canhat.c0788c00e7e04312'],
          inactive: true
        }
      ]
    ).should.equal(true)
  })

  it('an active group claim wins on overlap', () => {
    // If the same canName is in both an inactive and an active group
    // (which the engine's first-active-wins rule prefers), the
    // override is NOT dormant.
    isOverrideDormantUnderGroups(
      [{ sourceRef: 'YDEN02.c0788c00e7e04312' as SourceRef, timeout: 0 }],
      [
        {
          id: 'g-inactive',
          sources: ['YDEN02.c0788c00e7e04312'],
          inactive: true
        },
        {
          id: 'g-active',
          sources: ['canhat.c0788c00e7e04312'],
          inactive: false
        }
      ]
    ).should.equal(false)
  })
})

describe('engine integration: dormant overrides bypass priority filtering', () => {
  it('an override whose sources all belong to an inactive group is bypassed', () => {
    const overrides: SourcePrioritiesData = {
      'environment.outside.temperature': [
        { sourceRef: 'gps.A' as SourceRef, timeout: 0 },
        { sourceRef: 'gps.B' as SourceRef, timeout: 15000 }
      ]
    }
    const groups: PriorityGroupConfig[] = [
      { id: 'g', sources: ['gps.A', 'gps.B'], inactive: true }
    ]
    const toPreferredDelta = getToPreferredDelta({ overrides, groups })

    const r = toPreferredDelta(
      makeDelta('gps.B', 'environment.outside.temperature', 17),
      new Date(),
      'self'
    )
    assert(
      accepted(r),
      'rank-2 source should pass through when its override is dormant'
    )
  })

  it('keeps the override active when at least one source has no group', () => {
    const overrides: SourcePrioritiesData = {
      'environment.outside.temperature': [
        { sourceRef: 'gps.A' as SourceRef, timeout: 0 },
        { sourceRef: 'plugin.derived' as SourceRef, timeout: 15000 }
      ]
    }
    const groups: PriorityGroupConfig[] = [
      { id: 'g', sources: ['gps.A'], inactive: true }
    ]
    const toPreferredDelta = getToPreferredDelta({ overrides, groups })

    // gps.A is rank 1 — let it claim "latest". Then plugin.derived
    // (rank 2 with timeout 15s) should be rejected since gps.A is
    // still fresh and the override is NOT dormant.
    toPreferredDelta(
      makeDelta('gps.A', 'environment.outside.temperature', 18),
      new Date(),
      'self'
    )
    const r = toPreferredDelta(
      makeDelta('plugin.derived', 'environment.outside.temperature', 17),
      new Date(),
      'self'
    )
    assert(
      !accepted(r),
      'rank-2 source should be rejected — override is alive because plugin.derived has no group'
    )
  })
})

describe('toPreferredDelta.routesPath', () => {
  it('returns false when no overrides and no active groups', () => {
    const fn = getToPreferredDelta({})
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(
      false
    )
  })

  it('returns true for a path with an explicit (non-dormant) override', () => {
    const fn = getToPreferredDelta({
      overrides: {
        'environment.outside.temperature': [
          { sourceRef: 'foo.A' as SourceRef, timeout: 0 }
        ]
      }
    })
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(true)
    // Even an unranked source touching the same path still counts as
    // routed — the engine will evaluate the override against it.
    fn.routesPath('environment.outside.temperature', 'bar.B').should.equal(true)
  })

  it('returns false for a path whose override is dormant under an inactive group', () => {
    const fn = getToPreferredDelta({
      overrides: {
        'environment.outside.temperature': [
          { sourceRef: 'foo.A' as SourceRef, timeout: 0 },
          { sourceRef: 'foo.B' as SourceRef, timeout: 15000 }
        ]
      },
      groups: [{ id: 'g', sources: ['foo.A', 'foo.B'], inactive: true }]
    })
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(
      false
    )
  })

  it('returns false for a single-publisher path even when source is in an active group', () => {
    const fn = getToPreferredDelta({
      groups: [{ id: 'g', sources: ['foo.A'], inactive: false }]
    })
    // Drive a delta from foo.A — the engine claims the path
    // internally but only one publisher has been seen, so the
    // routing predicate stays false. Otherwise the admin UI would
    // tag the lone publisher as "Preferred" even though no priority
    // decision was made.
    fn(
      makeDelta('foo.A', 'environment.outside.temperature', 1),
      new Date(),
      'self'
    )
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(
      false
    )
  })

  it('returns true once a second distinct publisher has emitted the path', () => {
    const fn = getToPreferredDelta({
      groups: [{ id: 'g', sources: ['foo.A', 'foo.B'], inactive: false }]
    })
    fn(
      makeDelta('foo.A', 'environment.outside.temperature', 1),
      new Date(),
      'self'
    )
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(
      false
    )
    fn(
      makeDelta('foo.B', 'environment.outside.temperature', 2),
      new Date(),
      'self'
    )
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(true)
  })

  it('returns false for a source in an inactive group on an unrouted path', () => {
    const fn = getToPreferredDelta({
      groups: [{ id: 'g', sources: ['foo.A'], inactive: true }]
    })
    // No override, source's group inactive — pass-through.
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(
      false
    )
  })

  it('an unconfigured second publisher on a group-claimed path also counts toward the routedPaths gate', () => {
    const fn = getToPreferredDelta({
      groups: [{ id: 'g', sources: ['foo.A'], inactive: false }]
    })
    // First delta from foo.A — group claims the path internally but
    // routesPath stays false (single publisher).
    fn(
      makeDelta('foo.A', 'environment.outside.temperature', 1),
      new Date(),
      'self'
    )
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(
      false
    )
    // Second publisher (an unconfigured plugin) emits the same path —
    // now there's contention, the engine demotes the unknown source,
    // and routesPath flips on so the admin UI tags the active winner.
    fn(
      makeDelta('bar.B', 'environment.outside.temperature', 2),
      new Date(),
      'self'
    )
    fn.routesPath('environment.outside.temperature', 'foo.A').should.equal(true)
    fn.routesPath('environment.outside.temperature', 'bar.B').should.equal(true)
  })

  describe('getMaxFailoverTimeoutMs', () => {
    it('returns the largest timeout across a path override', () => {
      const overrides: SourcePrioritiesData = {
        'environment.wind.speedApparent': [
          { sourceRef: 'a' as SourceRef, timeout: 0 },
          { sourceRef: 'b' as SourceRef, timeout: 5000 },
          { sourceRef: 'c' as SourceRef, timeout: 15000 }
        ]
      }
      const fn = getToPreferredDelta({ overrides, unknownSourceTimeout: 200 })
      fn.getMaxFailoverTimeoutMs('environment.wind.speedApparent').should.equal(
        15000
      )
    })

    it('excludes unknownSourceTimeout even when it exceeds the max', () => {
      const overrides: SourcePrioritiesData = {
        'environment.wind.speedApparent': [
          { sourceRef: 'a' as SourceRef, timeout: 5000 }
        ]
      }
      const fn = getToPreferredDelta({
        overrides,
        unknownSourceTimeout: 999999
      })
      fn.getMaxFailoverTimeoutMs('environment.wind.speedApparent').should.equal(
        5000
      )
    })

    it('returns fallbackMs for paths a group has claimed', () => {
      const groups: PriorityGroupConfig[] = [
        { id: 'g1', sources: ['foo.A', 'foo.B'] }
      ]
      const fn = getToPreferredDelta({ groups, fallbackMs: 7000 })
      // Trigger the group claim by routing a delta through the engine.
      fn(
        makeDelta('foo.A', 'environment.wind.speedApparent', 1),
        new Date(),
        'self'
      )
      fn(
        makeDelta('foo.B', 'environment.wind.speedApparent', 2),
        new Date(),
        'self'
      )
      fn.getMaxFailoverTimeoutMs('environment.wind.speedApparent').should.equal(
        7000
      )
    })

    it('returns 0 for unknown paths', () => {
      const overrides: SourcePrioritiesData = {
        'other.path': [{ sourceRef: 'a' as SourceRef, timeout: 9000 }]
      }
      const fn = getToPreferredDelta({ overrides })
      fn.getMaxFailoverTimeoutMs('navigation.position').should.equal(0)
    })

    it('returns 0 from the passthrough engine when no priorities are configured', () => {
      const fn = getToPreferredDelta({})
      fn.getMaxFailoverTimeoutMs('any.path').should.equal(0)
    })
  })
})

describe('excludeIdentities', () => {
  const PATH = 'environment.wind.speedApparent'

  function emit(
    engine: ReturnType<typeof getToPreferredDelta>,
    sourceRef: string,
    value: number,
    at: number
  ) {
    return engine(makeDelta(sourceRef, PATH, value), new Date(at), 'self')
  }

  it('drops deltas from an excluded source', () => {
    const fn = getToPreferredDelta({
      excludeIdentities: new Set(['c'])
    })
    accepted(emit(fn, 'c', 1, 0)).should.equal(false)
    accepted(emit(fn, 'a', 2, 1)).should.equal(true)
  })

  it('runs the priority cascade across the remaining sources', () => {
    // User ranking: c > b > a. Plugin owns c and excludes it, so the
    // engine should hand it b while b publishes and fall back to a
    // after b's fallback timeout.
    const overrides: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'c' as SourceRef, timeout: 0 },
        { sourceRef: 'b' as SourceRef, timeout: 100 },
        { sourceRef: 'a' as SourceRef, timeout: 200 }
      ]
    }
    const fn = getToPreferredDelta({
      overrides,
      excludeIdentities: new Set(['c'])
    })
    // a emits first and is the only candidate; accepted.
    accepted(emit(fn, 'a', 1, 0)).should.equal(true)
    // b emits — outranks a and is accepted immediately.
    accepted(emit(fn, 'b', 2, 1)).should.equal(true)
    // While b keeps winning, a is suppressed (lower rank, within a's
    // own takeover window — a's timeout=200 governs the gap a must
    // wait before it can displace the higher-ranked winner).
    accepted(emit(fn, 'a', 3, 50)).should.equal(false)
    // b goes silent past a's timeout (200ms). a finally takes over.
    accepted(emit(fn, 'a', 4, 250)).should.equal(true)
    // b returns — outranks a and is accepted immediately (timeout
    // governs the lower-ranked source's takeover wait, not the
    // higher-ranked source's re-entry).
    accepted(emit(fn, 'b', 5, 260)).should.equal(true)
  })

  it('an excluded source never wins even when ranked highest', () => {
    const overrides: SourcePrioritiesData = {
      [PATH]: [
        { sourceRef: 'c' as SourceRef, timeout: 0 },
        { sourceRef: 'b' as SourceRef, timeout: 100 }
      ]
    }
    const fn = getToPreferredDelta({
      overrides,
      excludeIdentities: new Set(['c'])
    })
    // c is rank 1 but excluded: every emission from c is dropped.
    accepted(emit(fn, 'c', 1, 0)).should.equal(false)
    accepted(emit(fn, 'c', 2, 50)).should.equal(false)
    // b emits — accepted because c is invisible to the engine.
    accepted(emit(fn, 'b', 3, 100)).should.equal(true)
    // c keeps publishing but stays excluded.
    accepted(emit(fn, 'c', 4, 150)).should.equal(false)
    accepted(emit(fn, 'b', 5, 200)).should.equal(true)
  })

  it('excluded source emissions do not pollute pathSeenPublishers', () => {
    // A path with only one real publisher should report routesPath=false
    // (single-publisher paths never get a Preferred badge). An excluded
    // source's emissions should not count toward the publisher gate.
    const fn = getToPreferredDelta({
      groups: [{ id: 'g', sources: ['real-source'], inactive: false }],
      excludeIdentities: new Set(['excluded-plugin'])
    })
    // Excluded source publishes first — should be invisible to the
    // engine including routesPath bookkeeping.
    emit(fn, 'excluded-plugin', 1, 0)
    fn.routesPath(PATH, 'real-source').should.equal(false)
    // Real source publishes — group claims the path but only one
    // publisher is known, so routesPath stays false.
    emit(fn, 'real-source', 2, 1)
    fn.routesPath(PATH, 'real-source').should.equal(false)
    // Excluded plugin emits again — must not count as a second
    // publisher even though it shares the path.
    emit(fn, 'excluded-plugin', 3, 2)
    fn.routesPath(PATH, 'real-source').should.equal(false)
  })

  it('exclusion applies on non-self contexts too', () => {
    // A plugin subscribed with context:"*" must not see its own output
    // even when the delta is for another vessel.
    const fn = getToPreferredDelta({
      excludeIdentities: new Set(['c'])
    })
    const otherVesselDelta = {
      context: 'vessels.urn:mrn:imo:mmsi:123',
      updates: [
        {
          $source: 'c',
          values: [{ path: PATH, value: 5 }]
        }
      ]
    }
    const result = fn(otherVesselDelta, new Date(), 'self')
    result.updates[0].values.length.should.equal(0)
  })
})
