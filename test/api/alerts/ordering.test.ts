import { expect } from 'chai'
import type { Alert } from '@signalk/server-api'
import { sortForDisplay } from '../../../src/api/alerts/ordering'
import { alertFixture } from './helpers/fakeProvider'

const at = (second: number) =>
  `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`

const ids = (alerts: Alert[]) => alerts.map((alert) => alert.id)

describe('sortForDisplay', () => {
  it('puts an emergency first even once acknowledged', () => {
    const sorted = sortForDisplay([
      alertFixture({ id: 'alarm', priority: 'alarm' }),
      alertFixture({
        id: 'emergency',
        priority: 'emergency',
        state: 'acknowledged'
      })
    ])

    expect(ids(sorted)).to.deep.equal(['emergency', 'alarm'])
  })

  it('puts what still needs an operator above what does not', () => {
    const sorted = sortForDisplay([
      alertFixture({ id: 'acked', priority: 'alarm', state: 'acknowledged' }),
      alertFixture({
        id: 'rtn',
        priority: 'caution',
        state: 'rtn-unacknowledged'
      }),
      alertFixture({ id: 'unacked', priority: 'caution' })
    ])

    expect(ids(sorted)).to.deep.equal(['unacked', 'rtn', 'acked'])
  })

  it('orders by urgency, then most recent first', () => {
    const sorted = sortForDisplay([
      alertFixture({
        id: 'caution',
        priority: 'caution',
        stateChangedAt: at(9)
      }),
      alertFixture({
        id: 'old-alarm',
        priority: 'alarm',
        stateChangedAt: at(1)
      }),
      alertFixture({
        id: 'warning',
        priority: 'warning',
        stateChangedAt: at(8)
      }),
      alertFixture({
        id: 'new-alarm',
        priority: 'alarm',
        stateChangedAt: at(2)
      })
    ])

    expect(ids(sorted)).to.deep.equal([
      'new-alarm',
      'old-alarm',
      'warning',
      'caution'
    ])
  })

  it('does not move a silenced alert', () => {
    const alerts = [
      alertFixture({ id: 'newer', stateChangedAt: at(2), silenced: true }),
      alertFixture({ id: 'older', stateChangedAt: at(1) })
    ]

    expect(ids(sortForDisplay(alerts))).to.deep.equal(['newer', 'older'])
  })

  it('orders by instant, whatever form the provider writes it in', () => {
    const alerts = [
      alertFixture({ id: 'older', stateChangedAt: '2026-01-01T00:00:00Z' }),
      alertFixture({ id: 'newer', stateChangedAt: '2026-01-01T00:00:00.100Z' }),
      alertFixture({
        id: 'offset',
        stateChangedAt: '2026-01-01T01:00:00.5+01:00'
      })
    ]

    expect(ids(sortForDisplay(alerts))).to.deep.equal([
      'offset',
      'newer',
      'older'
    ])
  })

  it('leaves its input as it was', () => {
    const alerts = [
      alertFixture({ id: 'older', stateChangedAt: at(1) }),
      alertFixture({ id: 'newer', stateChangedAt: at(2) })
    ]

    sortForDisplay(alerts)

    expect(ids(alerts)).to.deep.equal(['older', 'newer'])
  })
})
