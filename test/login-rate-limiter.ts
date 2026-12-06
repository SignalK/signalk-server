import { expect } from 'chai'
import { createLoginRateLimiter } from '../src/login-rate-limiter'

const WINDOW_MS = 60 * 1000
const MAX = 3

function attempts(addresses: string[]) {
  const limiter = createLoginRateLimiter(WINDOW_MS, MAX)
  try {
    return addresses.map((address) => limiter.check(address).allowed)
  } finally {
    limiter.dispose()
  }
}

describe('login rate limiter', () => {
  it('stops an IPv4 client after the allowed attempts', () => {
    expect(attempts(Array(MAX + 1).fill('192.0.2.7'))).to.deep.equal([
      true,
      true,
      true,
      false
    ])
  })

  it('stops an IPv6 client that changes its address within its prefix', () => {
    const addresses = Array.from(
      { length: MAX + 1 },
      (_, i) => `2001:db8:0:1::${(i + 1).toString(16)}`
    )
    expect(attempts(addresses)).to.deep.equal([true, true, true, false])
  })

  it('counts IPv6 clients of different sites apart', () => {
    const addresses = [
      ...Array(MAX).fill('2001:db8:0:100::1'),
      '2001:db8:0:200::1'
    ]
    expect(attempts(addresses)).to.deep.equal([true, true, true, true])
  })

  it('counts an IPv4 client the same with or without the IPv6 mapping', () => {
    expect(
      attempts([
        '192.0.2.7',
        '::ffff:192.0.2.7',
        '192.0.2.7',
        '::ffff:192.0.2.7'
      ])
    ).to.deep.equal([true, true, true, false])
  })
})
