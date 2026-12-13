import chai from 'chai'
import { freeport } from './ts-servertestutilities'
import { startServerP, getAdminToken } from './servertestutilities'
import WebSocket from 'ws'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(chai as any).Should()

// The radar spoke stream is served as a binary-stream WebSocket at the
// alias path /signalk/v2/api/vessels/self/radars/:id/spokes. WebSocket
// upgrade requests bypass the Express middleware chain, so the handler
// must parse the cookie header and query string itself before calling
// authorizeWS() — otherwise a browser's same-origin HttpOnly
// JAUTHENTICATION cookie is ignored and every connection is rejected.
describe('Binary stream WebSocket authentication', function () {
  const RADAR_SPOKES = '/signalk/v2/api/vessels/self/radars/test-radar/spokes'

  let host: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any
  let adminToken: string

  before(async function () {
    this.timeout(60000)
    const port = await freeport()
    host = `ws://0.0.0.0:${port}`
    server = await startServerP(port, true)
    adminToken = await getAdminToken(server)
  })

  after(async function () {
    await server.stop()
  })

  // Resolve to the HTTP status on a rejected upgrade, or 101 on success.
  function upgradeStatus(
    path: string,
    headers: Record<string, string> = {}
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${host}${path}`, { headers })
      const done = (n: number) => {
        try {
          ws.close()
        } catch {
          // ignore
        }
        resolve(n)
      }
      ws.on('open', () => done(101))
      ws.on('unexpected-response', (_req, res) => done(res.statusCode ?? 0))
      ws.on('error', (err) => reject(err))
    })
  }

  it('rejects an unauthenticated connection with 401', async function () {
    const status = await upgradeStatus(RADAR_SPOKES)
    status.should.equal(401)
  })

  it('rejects an invalid token with 401', async function () {
    const status = await upgradeStatus(RADAR_SPOKES, {
      Cookie: 'JAUTHENTICATION=not-a-real-token'
    })
    status.should.equal(401)
  })

  it('accepts a valid token via the JAUTHENTICATION cookie', async function () {
    const status = await upgradeStatus(RADAR_SPOKES, {
      Cookie: `JAUTHENTICATION=${adminToken}`
    })
    status.should.equal(101)
  })

  it('keeps cross-origin token access when security is configured', async function () {
    const status = await upgradeStatus(RADAR_SPOKES, {
      Origin: 'https://other.example',
      Authorization: `Bearer ${adminToken}`
    })
    status.should.equal(101)
  })

  it('leaves cross-origin login to the configured security strategy', async function () {
    const response = await fetch(
      host.replace('ws:', 'http:') + '/signalk/v1/auth/login',
      {
        method: 'POST',
        headers: {
          Origin: 'https://other.example',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ username: 'unknown', password: 'bad' })
      }
    )
    response.status.should.equal(401)
  })

  it('accepts a valid token via the ?token= query parameter', async function () {
    const status = await upgradeStatus(`${RADAR_SPOKES}?token=${adminToken}`)
    status.should.equal(101)
  })

  it('accepts a valid token via the Authorization header', async function () {
    const status = await upgradeStatus(RADAR_SPOKES, {
      Authorization: `Bearer ${adminToken}`
    })
    status.should.equal(101)
  })
})
