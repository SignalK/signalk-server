import { expect } from 'chai'
import {
  ALERTS_ERROR_CODES,
  AlertLimitReachedError,
  AlertNotFoundError,
  AlertOccurrenceMismatchError,
  AlertsProvider,
  AlertsProviderAlreadyRegisteredError,
  AlertsProviderUnavailableError,
  InvalidAlertDescriptionError,
  InvalidAlertPathError,
  InvalidAlertPriorityError,
  InvalidAlertRequestError,
  InvalidEscalationError,
  InvalidHistoryCursorError,
  InvalidSilenceDurationError,
  isAlertsError,
  isAlertsProvider
} from './alertsprovider'

const notCalled = () => {
  throw new Error('not called')
}

const provider = (): AlertsProvider => ({
  raise: notCalled,
  acknowledge: notCalled,
  silence: notCalled,
  silenceAll: notCalled,
  escalate: notCalled,
  clearCondition: notCalled,
  list: () => [],
  get: () => null,
  getByPath: () => null,
  history: notCalled
})

describe('isAlertsProvider', () => {
  it('accepts an object with every provider method', () => {
    expect(isAlertsProvider(provider())).to.equal(true)
  })

  it('accepts a provider that also reports status', () => {
    expect(
      isAlertsProvider({ ...provider(), status: () => ({ degraded: false }) })
    ).to.equal(true)
  })

  it('refuses a status that is not a method', () => {
    expect(isAlertsProvider({ ...provider(), status: 'ok' })).to.equal(false)
  })

  it('refuses an object missing history', () => {
    const { history: _omitted, ...withoutHistory } = provider()
    expect(isAlertsProvider(withoutHistory)).to.equal(false)
  })

  it('refuses non-objects', () => {
    expect(isAlertsProvider(null)).to.equal(false)
    expect(isAlertsProvider('provider')).to.equal(false)
  })
})

describe('isAlertsError', () => {
  it('recognises each alerts error by its code', () => {
    const error = new AlertNotFoundError('a1')
    expect(isAlertsError(error)).to.equal(true)
    expect(isAlertsError(error, 'ALERT_NOT_FOUND')).to.equal(true)
    expect(isAlertsError(error, 'ALERT_LIMIT_REACHED')).to.equal(false)
  })

  it('recognises an error built by another copy of the class', () => {
    // A plugin resolving its own copy of server-api throws its own class.
    class ForeignUnavailableError extends Error {
      readonly code = 'ALERTS_PROVIDER_UNAVAILABLE'
    }
    const foreign = new ForeignUnavailableError('no provider')
    expect(foreign).to.not.be.instanceOf(AlertsProviderUnavailableError)
    expect(isAlertsError(foreign, 'ALERTS_PROVIDER_UNAVAILABLE')).to.equal(true)
  })

  it('refuses an error whose code is not an alerts code', () => {
    const other = Object.assign(new Error('x'), { code: 'ENOENT' })
    expect(isAlertsError(other)).to.equal(false)
  })

  it('refuses a coded value without a message', () => {
    expect(isAlertsError({ code: 'ALERT_NOT_FOUND' })).to.equal(false)
  })

  it('refuses non-errors', () => {
    expect(isAlertsError(undefined)).to.equal(false)
    expect(isAlertsError('ALERT_NOT_FOUND')).to.equal(false)
  })
})

describe('alerts errors', () => {
  it('are each recognised by their own code, every code covered', () => {
    const errors = [
      new AlertNotFoundError('a1'),
      new InvalidEscalationError('alarm', 'caution'),
      new InvalidSilenceDurationError(),
      new AlertLimitReachedError(1),
      new InvalidHistoryCursorError(),
      new InvalidAlertPathError('empty'),
      new InvalidAlertPriorityError('urgent'),
      new InvalidAlertDescriptionError('too long'),
      new AlertOccurrenceMismatchError('a1', 1, 2),
      new AlertsProviderUnavailableError(),
      new AlertsProviderAlreadyRegisteredError('plugin-a'),
      new InvalidAlertRequestError('Invalid raise request at /message')
    ]
    for (const error of errors) {
      expect(isAlertsError(error, error.code), error.name).to.equal(true)
    }
    expect(errors.map((error) => error.code)).to.have.members([
      ...ALERTS_ERROR_CODES
    ])
  })

  it('name the plugin holding the provider slot', () => {
    const error = new AlertsProviderAlreadyRegisteredError('plugin-a')
    expect(error.message).to.contain('plugin-a')
    expect(error.code).to.equal('ALERTS_PROVIDER_ALREADY_REGISTERED')
  })

  it('carry the schema failure as the message of an invalid request', () => {
    const error = new InvalidAlertRequestError(
      'Invalid raise request at /message: Expected string'
    )
    expect(error.message).to.equal(
      'Invalid raise request at /message: Expected string'
    )
    expect(error.code).to.equal('INVALID_ALERT_REQUEST')
  })

  it('report the expected and current occurrence on a mismatch', () => {
    const error = new AlertOccurrenceMismatchError('a1', 1, 2)
    expect(error.message).to.contain('1').and.contain('2')
    expect(error.code).to.equal('ALERT_OCCURRENCE_MISMATCH')
  })
})
