import { expect } from 'chai'
import { isAlertsError } from '@signalk/server-api'
import { MAX_ALERT_DATA_BYTES } from '@signalk/server-api/typebox'
import { checkAlertDataSize } from '../../../src/api/alerts/description'

/** Room the `{"note":""}` wrapper takes in the serialization. */
const WRAPPER_BYTES = JSON.stringify({ note: '' }).length

function refusal(data: Record<string, unknown>): unknown {
  try {
    checkAlertDataSize(data)
  } catch (error) {
    return error
  }
  return expect.fail('expected the data to be refused')
}

describe('alert data size', () => {
  it('accepts absent data', () => {
    expect(() => checkAlertDataSize(undefined)).to.not.throw()
  })

  it('accepts data exactly at the byte bound', () => {
    const data = { note: 'a'.repeat(MAX_ALERT_DATA_BYTES - WRAPPER_BYTES) }
    expect(Buffer.byteLength(JSON.stringify(data))).to.equal(
      MAX_ALERT_DATA_BYTES
    )
    expect(() => checkAlertDataSize(data)).to.not.throw()
  })

  it('refuses data one byte over the bound', () => {
    const data = {
      note: 'a'.repeat(MAX_ALERT_DATA_BYTES - WRAPPER_BYTES + 1)
    }
    const error = refusal(data)
    expect(isAlertsError(error, 'INVALID_ALERT_DESCRIPTION')).to.equal(true)
  })

  it('measures serialized bytes, not code units', () => {
    // One UTF-16 code unit and three UTF-8 bytes each, so a length check
    // would admit about three times the bound.
    const data = { note: '€'.repeat(MAX_ALERT_DATA_BYTES / 2) }
    expect(JSON.stringify(data).length).to.be.below(MAX_ALERT_DATA_BYTES)
    const error = refusal(data)
    expect(isAlertsError(error, 'INVALID_ALERT_DESCRIPTION')).to.equal(true)
    expect((error as Error).message).to.contain('bytes')
  })
})
