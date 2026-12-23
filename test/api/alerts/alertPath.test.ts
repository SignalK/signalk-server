import { expect } from 'chai'
import { isAlertsError } from '@signalk/server-api'
import { checkAlertPathSegments } from '../../../src/api/alerts/alertPath'

function refusal(path: string): unknown {
  try {
    checkAlertPathSegments(path)
  } catch (error) {
    return error
  }
  return expect.fail(`expected ${path} to be refused`)
}

describe('alert path segments', () => {
  it('accepts a path of ordinary segments', () => {
    expect(() =>
      checkAlertPathSegments('propulsion.port.oilPressureLow')
    ).to.not.throw()
  })

  for (const key of ['__proto__', 'constructor', 'prototype']) {
    it(`refuses ${key} in any position`, () => {
      for (const path of [key, `a.${key}`, `a.${key}.b`]) {
        expect(isAlertsError(refusal(path), 'INVALID_ALERT_PATH'), path).to.be
          .true
      }
    })
  }

  it('accepts a segment that only contains a prototype key', () => {
    expect(() => checkAlertPathSegments('a.constructorRoom')).to.not.throw()
  })
})
