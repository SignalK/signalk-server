import { expect } from 'chai'
import { parseConfig } from '../../packages/alerts-provider-plugin/src/config'

const DEFAULTS = {
  escalation: { enabled: true, timeoutSeconds: 300 },
  silencing: { defaultMaxSilenceSeconds: 120, emergencyMaxSilenceSeconds: 30 },
  retentionDays: 90,
  maxActiveAlerts: 1000,
  sourceTimeoutSeconds: 60
}

/** One second past the longest delay setTimeout honours. */
const ABOVE_TIMER_MAXIMUM = Math.ceil((2 ** 31 - 1) / 1000)

describe('alerts provider configuration', () => {
  it('runs an unconfigured install on the defaults', () => {
    expect(parseConfig(undefined)).to.deep.equal(DEFAULTS)
    expect(parseConfig({})).to.deep.equal(DEFAULTS)
  })

  it('fills in the settings a partial configuration leaves out', () => {
    const config = parseConfig({
      escalation: { enabled: false },
      retentionDays: 7
    })

    expect(config.escalation).to.deep.equal({
      enabled: false,
      timeoutSeconds: 300
    })
    expect(config.silencing).to.deep.equal(DEFAULTS.silencing)
    expect(config.retentionDays).to.equal(7)
  })

  it('accepts an escalation timeout of zero', () => {
    expect(
      parseConfig({ escalation: { timeoutSeconds: 0 } }).escalation
        .timeoutSeconds
    ).to.equal(0)
  })

  it('leaves the options it was given untouched', () => {
    const options = { escalation: { enabled: false } }

    parseConfig(options)

    expect(options).to.deep.equal({ escalation: { enabled: false } })
  })

  const unusable: Array<[string, object]> = [
    ['/maxActiveAlerts', { maxActiveAlerts: 0 }],
    ['/maxActiveAlerts', { maxActiveAlerts: 2.5 }],
    ['/sourceTimeoutSeconds', { sourceTimeoutSeconds: 0 }],
    ['/sourceTimeoutSeconds', { sourceTimeoutSeconds: ABOVE_TIMER_MAXIMUM }],
    [
      '/escalation/timeoutSeconds',
      { escalation: { timeoutSeconds: ABOVE_TIMER_MAXIMUM } }
    ],
    [
      '/silencing/defaultMaxSilenceSeconds',
      { silencing: { defaultMaxSilenceSeconds: ABOVE_TIMER_MAXIMUM } }
    ],
    [
      '/silencing/emergencyMaxSilenceSeconds',
      { silencing: { emergencyMaxSilenceSeconds: ABOVE_TIMER_MAXIMUM } }
    ],
    ['/retentionDays', { retentionDays: 1.5 }],
    ['/retentionDays', { retentionDays: -1 }],
    ['/escalation/timeoutSeconds', { escalation: { timeoutSeconds: -1 } }],
    [
      '/silencing/defaultMaxSilenceSeconds',
      { silencing: { defaultMaxSilenceSeconds: 0 } }
    ],
    [
      '/silencing/emergencyMaxSilenceSeconds',
      { silencing: { emergencyMaxSilenceSeconds: 'thirty' } }
    ]
  ]

  for (const [setting, options] of unusable) {
    it(`refuses ${JSON.stringify(options)}, naming the setting`, () => {
      expect(() => parseConfig(options)).to.throw(setting)
    })
  }
})
