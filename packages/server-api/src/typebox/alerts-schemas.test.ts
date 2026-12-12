import { Value } from '@sinclair/typebox/value'
import { expect } from 'chai'
import {
  ALERT_PRIORITIES,
  ALERT_STATES,
  AcknowledgeAlertRequestSchema,
  AlertFilterSchema,
  AlertHistoryQuerySchema,
  AlertSchema,
  HISTORY_EVENT_TYPES,
  MAX_ALERT_CONTEXT_LENGTH,
  MAX_ALERT_MESSAGE_LENGTH,
  MAX_ALERT_PATH_LENGTH,
  MAX_ALERT_REFERENCES,
  MAX_ALERT_GROUP_LENGTH,
  RaiseAlertRequestSchema,
  SilenceAlertRequestSchema
} from './alerts-schemas'

const raise = (overrides: object = {}) => ({
  path: 'propulsion.port.oilPressureLow',
  priority: 'alarm',
  message: 'Oil pressure low',
  ...overrides
})

const validRaise = (overrides: object = {}) =>
  Value.Check(RaiseAlertRequestSchema, raise(overrides))

describe('RaiseAlertRequestSchema', () => {
  it('accepts a minimal request', () => {
    expect(validRaise()).to.equal(true)
  })

  it('accepts every optional field', () => {
    expect(
      validRaise({
        references: ['propulsion.port.oilPressure'],
        context: 'vessels.urn:mrn:imo:mmsi:230000000',
        group: 'engine',
        latching: true,
        data: { pressure: 1.2 }
      })
    ).to.equal(true)
  })

  it('accepts a message of the maximum length and refuses a longer one', () => {
    expect(
      validRaise({ message: 'x'.repeat(MAX_ALERT_MESSAGE_LENGTH) })
    ).to.equal(true)
    expect(
      validRaise({ message: 'x'.repeat(MAX_ALERT_MESSAGE_LENGTH + 1) })
    ).to.equal(false)
  })

  it('refuses an empty message', () => {
    expect(validRaise({ message: '' })).to.equal(false)
  })

  it('refuses a group longer than the maximum', () => {
    expect(validRaise({ group: 'g'.repeat(MAX_ALERT_GROUP_LENGTH) })).to.equal(
      true
    )
    expect(
      validRaise({ group: 'g'.repeat(MAX_ALERT_GROUP_LENGTH + 1) })
    ).to.equal(false)
  })

  it('refuses more references than the maximum', () => {
    const references = (count: number) =>
      Array.from({ length: count }, (_, i) => `electrical.batteries.b${i}`)
    expect(
      validRaise({ references: references(MAX_ALERT_REFERENCES) })
    ).to.equal(true)
    expect(
      validRaise({ references: references(MAX_ALERT_REFERENCES + 1) })
    ).to.equal(false)
  })

  it('refuses a reference that is not a path', () => {
    expect(validRaise({ references: ['a..b'] })).to.equal(false)
  })

  it('refuses a path with an empty segment', () => {
    for (const path of ['a..b', '.a', 'a.', '']) {
      expect(validRaise({ path }), path).to.equal(false)
    }
  })

  it('refuses a path segment outside the grammar', () => {
    expect(validRaise({ path: 'a.b c' })).to.equal(false)
    expect(validRaise({ path: 'a/b' })).to.equal(false)
  })

  it('accepts a path of the maximum length and refuses a longer one', () => {
    const path = (length: number) => 'a'.repeat(length)
    expect(validRaise({ path: path(MAX_ALERT_PATH_LENGTH) })).to.equal(true)
    expect(validRaise({ path: path(MAX_ALERT_PATH_LENGTH + 1) })).to.equal(
      false
    )
  })

  it('accepts real vessel contexts and refuses one longer than the maximum', () => {
    for (const context of [
      'vessels.urn:mrn:imo:mmsi:230099999',
      'vessels.urn:mrn:signalk:uuid:c0d79334-4e25-4245-8892-54e8ccc8021d'
    ]) {
      expect(validRaise({ context }), context).to.equal(true)
    }
    const context = (length: number) =>
      'vessels.' + 'c'.repeat(length - 'vessels.'.length)
    expect(validRaise({ context: context(MAX_ALERT_CONTEXT_LENGTH) })).to.equal(
      true
    )
    expect(
      validRaise({ context: context(MAX_ALERT_CONTEXT_LENGTH + 1) })
    ).to.equal(false)
  })

  it('accepts the self alias and refuses a context without an identity or with a NUL', () => {
    expect(validRaise({ context: 'vessels.self' })).to.equal(true)
    for (const context of [
      'foo',
      'vessels',
      'vessels.',
      '.self',
      'vessels.a\u0000b'
    ]) {
      expect(validRaise({ context }), context).to.equal(false)
    }
  })

  it('refuses an unknown priority', () => {
    expect(validRaise({ priority: 'urgent' })).to.equal(false)
  })

  it('refuses wrongly typed optional fields', () => {
    expect(validRaise({ latching: 'yes' })).to.equal(false)
    expect(validRaise({ data: [1, 2] })).to.equal(false)
    expect(validRaise({ context: 1 })).to.equal(false)
  })
})

describe('AlertFilterSchema', () => {
  it('accepts a single value or a list of states and priorities', () => {
    expect(
      Value.Check(AlertFilterSchema, {
        state: ['unacknowledged', 'acknowledged'],
        priority: 'alarm',
        group: 'engine',
        stale: false
      })
    ).to.equal(true)
  })

  it('refuses an unknown state in a list', () => {
    expect(
      Value.Check(AlertFilterSchema, { state: ['unacknowledged', 'open'] })
    ).to.equal(false)
  })
})

describe('AlertHistoryQuerySchema', () => {
  it('accepts a full query', () => {
    expect(
      Value.Check(AlertHistoryQuerySchema, {
        from: '2026-02-28T00:00:00+02:00',
        to: '2026-03-01T00:00:00Z',
        alertId: 'a',
        path: 'navigation.anchor.drag',
        eventType: ['raise', 'clear'],
        limit: 0,
        before: 'cursor'
      })
    ).to.equal(true)
  })

  it('refuses a context longer than the maximum', () => {
    expect(
      Value.Check(AlertHistoryQuerySchema, {
        context: 'c'.repeat(MAX_ALERT_CONTEXT_LENGTH + 1)
      })
    ).to.equal(false)
  })

  it('refuses a negative or fractional limit', () => {
    expect(Value.Check(AlertHistoryQuerySchema, { limit: -1 })).to.equal(false)
    expect(Value.Check(AlertHistoryQuerySchema, { limit: 1.5 })).to.equal(false)
  })
})

describe('action request schemas', () => {
  it('silence takes a positive duration or none', () => {
    expect(Value.Check(SilenceAlertRequestSchema, {})).to.equal(true)
    expect(Value.Check(SilenceAlertRequestSchema, { duration: 30 })).to.equal(
      true
    )
    expect(Value.Check(SilenceAlertRequestSchema, { duration: 0 })).to.equal(
      false
    )
  })

  it('acknowledge takes an optional occurrence of at least 1', () => {
    expect(Value.Check(AcknowledgeAlertRequestSchema, {})).to.equal(true)
    expect(
      Value.Check(AcknowledgeAlertRequestSchema, { occurrence: 2 })
    ).to.equal(true)
    expect(
      Value.Check(AcknowledgeAlertRequestSchema, { occurrence: 0 })
    ).to.equal(false)
  })
})

describe('AlertSchema', () => {
  it('requires an occurrence', () => {
    const now = '2026-02-28T00:00:00Z'
    const alert = {
      id: 'a',
      path: 'propulsion.port.oilPressureLow',
      $source: 'plugin-x',
      priority: 'alarm',
      state: 'unacknowledged',
      occurrence: 1,
      condition: true,
      latching: false,
      silenced: false,
      message: 'Oil pressure low',
      raisedAt: now,
      stateChangedAt: now,
      sourceOnline: true,
      lastSourceUpdate: now,
      stale: false
    }
    expect(Value.Check(AlertSchema, alert)).to.equal(true)
    const { occurrence: _omitted, ...withoutOccurrence } = alert
    expect(Value.Check(AlertSchema, withoutOccurrence)).to.equal(false)
  })
})

describe('runtime enum lists', () => {
  it('list the members of the union schemas in order', () => {
    expect(ALERT_PRIORITIES).to.deep.equal([
      'emergency',
      'alarm',
      'warning',
      'caution'
    ])
    expect(ALERT_STATES).to.deep.equal([
      'normal',
      'unacknowledged',
      'acknowledged',
      'rtn-unacknowledged'
    ])
    expect(HISTORY_EVENT_TYPES).to.include.members(['raise', 'gap'])
  })
})
