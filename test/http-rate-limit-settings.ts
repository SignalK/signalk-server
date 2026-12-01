import { expect } from 'chai'
import { startServerP } from './servertestutilities'
import { freeport } from './ts-servertestutilities'

describe('HTTP rate limit settings', () => {
  const original = process.env.HTTP_RATE_LIMITS
  let server: { stop: () => Promise<void> } | undefined

  afterEach(async () => {
    if (server) await server.stop()
    server = undefined
    if (original === undefined) delete process.env.HTTP_RATE_LIMITS
    else process.env.HTTP_RATE_LIMITS = original
  })

  for (const invalid of ['0', '-1', '1.5', '2oops', '9007199254740992']) {
    it(`keeps usable defaults for invalid maximum ${invalid}`, async () => {
      process.env.HTTP_RATE_LIMITS = `api=${invalid},loginStatus=${invalid},windowMs=${invalid},login=${invalid}`
      const port = await freeport()
      server = await startServerP(port, true, {}, {})
      for (const route of ['/signalk/v1/requests/missing', '/loginStatus']) {
        const response = await fetch(`http://127.0.0.1:${port}${route}`)
        await response.text()
        expect(response.status).not.to.equal(429)
        expect(response.headers.get('x-ratelimit-limit')).to.equal('1000')
        const resetSeconds =
          Number(response.headers.get('x-ratelimit-reset')) - Date.now() / 1000
        expect(resetSeconds).to.be.within(590, 601)
      }
      for (let attempt = 1; attempt <= 101; attempt++) {
        const login = await fetch(
          `http://127.0.0.1:${port}/signalk/v1/auth/login`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              username: 'missing-user',
              password: 'invalid'
            })
          }
        )
        await login.text()
        expect(login.status).to.equal(attempt <= 100 ? 401 : 429)
      }
    })
  }

  it('rejects a window beyond the timer range', async () => {
    process.env.HTTP_RATE_LIMITS = 'api=1,windowMs=2147483648'
    const port = await freeport()
    server = await startServerP(port, true, {}, {})
    const url = `http://127.0.0.1:${port}/signalk/v1/requests/missing`
    const first = await fetch(url)
    await first.text()
    expect(first.headers.get('x-ratelimit-limit')).to.equal('1')
    const resetSeconds =
      Number(first.headers.get('x-ratelimit-reset')) - Date.now() / 1000
    expect(resetSeconds).to.be.within(590, 601)
    const second = await fetch(url)
    await second.text()
    expect(second.status).to.equal(429)
  })

  it('honours a positive integer override', async () => {
    process.env.HTTP_RATE_LIMITS = 'apiMax=1,loginStatusMax=1,windowMs=60000'
    const port = await freeport()
    server = await startServerP(port, true, {}, {})
    for (const route of ['/signalk/v1/requests/missing', '/loginStatus']) {
      const url = `http://127.0.0.1:${port}${route}`
      const first = await fetch(url)
      await first.text()
      expect(first.status).not.to.equal(429)
      expect(first.headers.get('x-ratelimit-limit')).to.equal('1')
      const second = await fetch(url)
      await second.text()
      expect(second.status).to.equal(429)
    }
  })
})
