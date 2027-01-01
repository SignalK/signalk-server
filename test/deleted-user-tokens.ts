import { expect } from 'chai'
import jwt from 'jsonwebtoken'
import type { User } from '../src/security'
import { freeport } from './ts-servertestutilities'
import { startServerP, getAdminToken } from './servertestutilities'

interface TestServer {
  app: {
    securityStrategy: {
      securityConfig: { secretKey: string; users: User[] }
    }
  }
  stop: () => Promise<void>
}

const USERS = '/skServer/security/users'

describe('Tokens of deleted users', function () {
  let server: TestServer
  let url: string
  let adminToken: string

  before(async function () {
    this.timeout(60000)
    const port = await freeport()
    url = `http://0.0.0.0:${port}`
    server = (await startServerP(
      port,
      true,
      {},
      { expiration: '30s' }
    )) as unknown as TestServer
    adminToken = await getAdminToken(server)
  })

  after(async function () {
    await server.stop()
  })

  function asAdmin(
    method: string,
    path: string,
    body?: object
  ): Promise<Response> {
    return fetch(`${url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: body && JSON.stringify(body)
    })
  }

  async function login(username: string, password: string): Promise<string> {
    const res = await fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password })
    })
    expect(res.status).to.equal(200)
    return ((await res.json()) as { token: string }).token
  }

  function readSelf(token: string): Promise<Response> {
    return fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: { Authorization: `Bearer ${token}` }
    })
  }

  function findUser(username: string): User | undefined {
    return server.app.securityStrategy.securityConfig.users.find(
      (u) => u.username === username
    )
  }

  it('rejects a token of a deleted user for a new user of the same name', async function () {
    const created = await asAdmin('POST', `${USERS}/carol`, {
      type: 'readwrite',
      password: 'first'
    })
    expect(created.status).to.equal(200)
    const oldToken = await login('carol', 'first')
    expect((await readSelf(oldToken)).status).to.equal(200)

    expect((await asAdmin('DELETE', `${USERS}/carol`)).status).to.equal(200)
    const recreated = await asAdmin('POST', `${USERS}/carol`, {
      type: 'readwrite',
      password: 'second'
    })
    expect(recreated.status).to.equal(200)

    expect((await readSelf(oldToken)).status).to.equal(401)
    const newToken = await login('carol', 'second')
    expect((await readSelf(newToken)).status).to.equal(200)
  })

  it('accepts tokens without a version for users that have none', async function () {
    server.app.securityStrategy.securityConfig.users.push({
      username: 'legacy',
      type: 'readonly'
    })
    const { secretKey } = server.app.securityStrategy.securityConfig
    const token = jwt.sign({ id: 'legacy' }, secretKey, { expiresIn: '1h' })
    expect((await readSelf(token)).status).to.equal(200)
  })

  it('keeps the version in a refreshed token', async function () {
    const created = await asAdmin('POST', `${USERS}/dave`, {
      type: 'readonly',
      password: 'pass'
    })
    expect(created.status).to.equal(200)
    const ver = findUser('dave')!.tokenVersion
    expect(ver).to.be.a('number')

    const now = Math.floor(Date.now() / 1000)
    const { secretKey } = server.app.securityStrategy.securityConfig
    const token = jwt.sign(
      { id: 'dave', ver, iat: now - 20, exp: now + 10 },
      secretKey
    )
    const res = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: { Cookie: `JAUTHENTICATION=${token}` }
    })
    expect(res.status).to.equal(200)
    const cookie = res.headers
      .getSetCookie()
      .find((c) => c.startsWith('JAUTHENTICATION='))!
    const refreshed = jwt.decode(
      cookie.split(';')[0].replace('JAUTHENTICATION=', '')
    ) as { ver?: number }
    expect(refreshed.ver).to.equal(ver)
  })
})
