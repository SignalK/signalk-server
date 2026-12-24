import chai from 'chai'
import fs from 'fs'
import jwt from 'jsonwebtoken'
import os from 'os'
import path from 'path'
import { rimraf } from 'rimraf'
import WebSocket from 'ws'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import {
  startServerP,
  startServerFromConfigP,
  getAdminToken,
  getReadOnlyToken,
  LIMITED_USER_NAME,
  serverTestConfigDirectory
} from './servertestutilities'
import { DeviceTracker, type DeviceStateEvent } from '../src/deviceTracker'
import { parseDeviceInfo } from '../src/security'
import * as distSecurity from '../dist/security'

const expect = chai.expect
// Past the one-hour expiry of the test token and the socket's next check.
const TOKEN_EXPIRED_MS = 2 * 60 * 60 * 1000
const SOCKET_CLOSE_WAIT_MS = 2000
// A 2 s token's exp is rounded to whole seconds.
const SHORT_TOKEN_EXPIRED_MS = 3500

interface TestServer {
  app: {
    securityStrategy: {
      securityConfig: {
        secretKey: string
        devices: Array<{ clientId: string } & Record<string, unknown>>
      }
      registerPluginRoutePermissions: (
        pluginId: string,
        permissions: Array<{ method: string; path: string; permission: string }>
      ) => void
    }
    deviceTracker: DeviceTracker
  }
  stop: () => Promise<void>
}

describe('Device Manager', function () {
  let url: string
  let server: TestServer
  let adminToken: string
  let readToken: string
  let secretKey: string

  function adminHeaders() {
    return {
      Cookie: `JAUTHENTICATION=${adminToken}`,
      'Content-Type': 'application/json'
    }
  }

  function tokenHeaders(token: string) {
    return {
      Cookie: `JAUTHENTICATION=${token}`,
      'Content-Type': 'application/json'
    }
  }

  function createDeviceToken(clientId: string): string {
    return jwt.sign({ device: clientId }, secretKey)
  }

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    const port = await freeport()
    url = `http://0.0.0.0:${port}`
    server = await startServerP(port, true)
    adminToken = await getAdminToken(server)
    readToken = await getReadOnlyToken(server)
    secretKey = server.app.securityStrategy.securityConfig.secretKey
  })

  after(async function () {
    // Remove devices created through the API so no device state persists in
    // the shared test security config beyond this suite.
    const res = await fetch(`${url}/skServer/security/devices`, {
      headers: adminHeaders()
    })
    if (res.ok) {
      const devices = await res.json()
      for (const d of devices) {
        await fetch(`${url}/skServer/security/devices/${d.clientId}`, {
          method: 'DELETE',
          headers: adminHeaders()
        })
      }
    }
    await server.stop()
  })

  describe('?token= HTTP auth', function () {
    afterEach(function () {
      const config = server.app.securityStrategy.securityConfig
      config.devices = (config.devices || []).filter(
        (d: { clientId: string }) => d.clientId !== 'token-auth-test-device'
      )
    })

    it('authenticates via query parameter', async function () {
      const result = await fetch(
        `${url}/skServer/loginStatus?token=${adminToken}`
      )
      expect(result.status).to.equal(200)
      const body = await result.json()
      expect(body.status).to.equal('loggedIn')
    })

    it('rejects invalid token in query parameter', async function () {
      const result = await fetch(
        `${url}/skServer/loginStatus?token=invalid.jwt.token`
      )
      expect(result.status).to.equal(200)
      const body = await result.json()
      expect(body.status).to.equal('notLoggedIn')
    })

    it('authenticates device token via query parameter', async function () {
      const config = server.app.securityStrategy.securityConfig
      config.devices = config.devices || []
      config.devices.push({
        clientId: 'token-auth-test-device',
        permissions: 'readonly',
        config: {},
        description: 'token auth test',
        requestedPermissions: ''
      })

      const deviceToken = createDeviceToken('token-auth-test-device')
      const result = await fetch(
        `${url}/skServer/loginStatus?token=${deviceToken}`
      )
      expect(result.status).to.equal(200)
      const body = await result.json()
      expect(body.status).to.equal('loggedIn')
      expect(body.userLevel).to.equal('readonly')
    })
  })

  describe('Device CRUD', function () {
    it('rejects unauthenticated device list', async function () {
      const result = await fetch(`${url}/skServer/security/devices`)
      expect(result.status).to.equal(401)
    })

    it('rejects non-admin device list', async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        headers: tokenHeaders(readToken)
      })
      expect(result.status).to.equal(401)
    })

    it('returns empty device list', async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        headers: adminHeaders()
      })
      expect(result.status).to.equal(200)
      const devices = await result.json()
      expect(devices).to.be.an('array').that.is.empty
    })

    it('creates a device', async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Test Helm Display',
          permissions: 'readonly'
        })
      })
      expect(result.status).to.equal(200)
      const body = await result.json()
      expect(body.clientId).to.be.a('string')
      expect(body.token).to.be.a('string')

      const decoded = jwt.decode(body.token) as { device: string }
      expect(decoded.device).to.equal(body.clientId)
    })

    it('creates a device with dashboard', async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Nav iPad',
          permissions: 'readonly',
          dashboard: { mode: 'redirect', url: '/@signalk/freeboard-sk/' }
        })
      })
      expect(result.status).to.equal(200)
      const body = await result.json()

      const listResult = await fetch(`${url}/skServer/security/devices`, {
        headers: adminHeaders()
      })
      const devices = await listResult.json()
      const device = devices.find(
        (d: { clientId: string }) => d.clientId === body.clientId
      )
      expect(device).to.exist
      expect(device.displayName).to.equal('Nav iPad')
      expect(device.dashboard.mode).to.equal('redirect')
      expect(device.dashboard.url).to.equal('/@signalk/freeboard-sk/')
    })

    it('rejects a device with an invalid dashboard', async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Bad Dashboard',
          permissions: 'readonly',
          dashboard: { mode: 'popup', url: 42 }
        })
      })
      expect(result.status).to.equal(400)
    })

    it('rejects a device with a non-string expiration', async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Bad Expiration',
          permissions: 'readonly',
          expiration: { days: 1 }
        })
      })
      expect(result.status).to.equal(400)
    })

    it('updates a device', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Before Update',
          permissions: 'readonly'
        })
      })
      const { clientId } = await createResult.json()

      const updateResult = await fetch(
        `${url}/skServer/security/devices/${clientId}`,
        {
          method: 'PUT',
          headers: adminHeaders(),
          body: JSON.stringify({
            displayName: 'After Update',
            permissions: 'readwrite',
            dashboard: { mode: 'metadata', metadata: { layout: 'helm' } }
          })
        }
      )
      expect(updateResult.status).to.equal(200)

      const listResult = await fetch(`${url}/skServer/security/devices`, {
        headers: adminHeaders()
      })
      const devices = await listResult.json()
      const device = devices.find(
        (d: { clientId: string }) => d.clientId === clientId
      )
      expect(device.displayName).to.equal('After Update')
      expect(device.permissions).to.equal('readwrite')
      expect(device.dashboard.mode).to.equal('metadata')
    })

    it('deletes a device', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'To Delete',
          permissions: 'readonly'
        })
      })
      const { clientId } = await createResult.json()

      const deleteResult = await fetch(
        `${url}/skServer/security/devices/${clientId}`,
        {
          method: 'DELETE',
          headers: adminHeaders()
        }
      )
      expect(deleteResult.status).to.equal(200)

      const listResult = await fetch(`${url}/skServer/security/devices`, {
        headers: adminHeaders()
      })
      const devices = await listResult.json()
      expect(devices.find((d: { clientId: string }) => d.clientId === clientId))
        .to.be.undefined
    })
  })

  describe('Token regeneration', function () {
    it('regenerates a valid token for an existing device', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Token Regen Test',
          permissions: 'readwrite'
        })
      })
      const { clientId } = await createResult.json()

      const regenResult = await fetch(
        `${url}/skServer/security/devices/${clientId}/token`,
        {
          method: 'POST',
          headers: adminHeaders()
        }
      )
      expect(regenResult.status).to.equal(200)
      const { token } = await regenResult.json()
      expect(token).to.be.a('string')

      const decoded = jwt.decode(token) as { device: string }
      expect(decoded.device).to.equal(clientId)

      const statusResult = await fetch(
        `${url}/skServer/loginStatus?token=${token}`
      )
      const status = await statusResult.json()
      expect(status.status).to.equal('loggedIn')
    })

    it('revokes earlier tokens when a token is regenerated', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Token Revoke Test',
          permissions: 'readonly'
        })
      })
      const { clientId, token: originalToken } = await createResult.json()

      const regenerate = async (): Promise<string> => {
        const result = await fetch(
          `${url}/skServer/security/devices/${clientId}/token`,
          { method: 'POST', headers: adminHeaders() }
        )
        return (await result.json()).token
      }
      const loginStatus = async (token: string): Promise<string> => {
        const result = await fetch(`${url}/skServer/loginStatus?token=${token}`)
        return (await result.json()).status
      }

      const firstRegenerated = await regenerate()
      const secondRegenerated = await regenerate()

      expect(await loginStatus(originalToken)).to.equal('notLoggedIn')
      expect(await loginStatus(firstRegenerated)).to.equal('notLoggedIn')
      expect(await loginStatus(secondRegenerated)).to.equal('loggedIn')
    })

    it('reports an expired device as expired, not missing', async function () {
      const config = server.app.securityStrategy.securityConfig
      config.devices = config.devices || []
      config.devices.push({
        clientId: 'expired-token-device',
        permissions: 'readonly',
        config: {},
        description: 'expired token test',
        requestedPermissions: '',
        tokenExpiry: Math.floor(Date.now() / 1000) - 60
      })

      const result = await fetch(
        `${url}/skServer/security/devices/expired-token-device/token`,
        {
          method: 'POST',
          headers: adminHeaders()
        }
      )
      expect(result.status).to.equal(409)
      const body = await result.json()
      expect(body.error).to.include('expired')
    })

    it('returns 404 for nonexistent device', async function () {
      const result = await fetch(
        `${url}/skServer/security/devices/nonexistent-id/token`,
        {
          method: 'POST',
          headers: adminHeaders()
        }
      )
      expect(result.status).to.equal(404)
    })

    it('rejects non-admin request', async function () {
      const result = await fetch(
        `${url}/skServer/security/devices/any-id/token`,
        {
          method: 'POST',
          headers: tokenHeaders(readToken)
        }
      )
      expect(result.status).to.equal(401)
    })
  })

  describe('loginStatus device identity', function () {
    let deviceClientId: string
    let deviceToken: string

    before(async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'LoginStatus Test Device',
          permissions: 'readonly',
          dashboard: {
            mode: 'metadata',
            metadata: { layout: 'helm', theme: 'dark' }
          }
        })
      })
      const body = await result.json()
      deviceClientId = body.clientId
      deviceToken = body.token
    })

    it('returns device identity in loginStatus', async function () {
      const result = await fetch(
        `${url}/skServer/loginStatus?token=${deviceToken}`
      )
      expect(result.status).to.equal(200)
      const body = await result.json()
      expect(body.status).to.equal('loggedIn')
      expect(body.principalType).to.equal('device')
      expect(body.deviceId).to.equal(deviceClientId)
      expect(body.deviceName).to.equal('LoginStatus Test Device')
      expect(body.deviceDashboard).to.deep.include({ mode: 'metadata' })
      expect(body.deviceDashboard.metadata).to.deep.equal({
        layout: 'helm',
        theme: 'dark'
      })
    })

    it('does not describe a user as a device that shares its name', async function () {
      const config = server.app.securityStrategy.securityConfig
      config.devices = config.devices || []
      config.devices.push({
        clientId: 'testuser',
        permissions: 'readonly',
        config: {},
        description: 'shares the read-only user name',
        requestedPermissions: ''
      })
      try {
        const result = await fetch(`${url}/skServer/loginStatus`, {
          headers: tokenHeaders(readToken)
        })
        const body = await result.json()
        expect(body.username).to.equal('testuser')
        expect(body).not.to.have.property('principalType')
        expect(body).not.to.have.property('deviceId')
      } finally {
        config.devices = config.devices.filter((d) => d.clientId !== 'testuser')
      }
    })
  })

  describe('WebSocket device tracking', function () {
    function openStream(token: string): Promise<WebSocket> {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(
          `${url.replace('http', 'ws')}/signalk/v1/stream?subscribe=none`,
          { headers: { Cookie: `JAUTHENTICATION=${token}` } }
        )
        ws.once('message', () => resolve(ws))
        ws.once('error', reject)
      })
    }

    it('tracks device connections but not user connections', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'WebSocket Tracking Test',
          permissions: 'readonly'
        })
      })
      const { clientId, token } = await createResult.json()
      const adminUsername = (jwt.decode(adminToken) as { id: string }).id
      const tracker = server.app.deviceTracker

      const userSocket = await openStream(adminToken)
      const deviceSocket = await openStream(token)
      try {
        expect(tracker.getState(adminUsername)).to.be.undefined
        expect(tracker.getState(clientId)?.isConnected).to.equal(true)
      } finally {
        userSocket.close()
        deviceSocket.close()
      }
    })

    async function createDeviceSocket(
      displayName: string,
      expiration?: string
    ) {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName,
          permissions: 'readwrite',
          expiration
        })
      })
      const { clientId, token } = await createResult.json()
      const socket = await openStream(token)
      const closed = new Promise<boolean>((resolve) => {
        socket.once('close', () => resolve(true))
        setTimeout(() => resolve(false), SOCKET_CLOSE_WAIT_MS)
      })
      return { clientId, socket, closed }
    }

    it('closes the sockets of a device whose token is rotated', async function () {
      const { clientId, socket, closed } =
        await createDeviceSocket('Rotated device')
      try {
        await fetch(`${url}/skServer/security/devices/${clientId}/token`, {
          method: 'POST',
          headers: adminHeaders()
        })
        expect(await closed).to.equal(true)
      } finally {
        socket.close()
      }
    })

    it('closes the sockets of a deleted device', async function () {
      const { clientId, socket, closed } =
        await createDeviceSocket('Deleted device')
      try {
        await fetch(`${url}/skServer/security/devices/${clientId}`, {
          method: 'DELETE',
          headers: adminHeaders()
        })
        expect(await closed).to.equal(true)
      } finally {
        socket.close()
      }
    })

    it('refuses a write on a socket whose token has expired', async function () {
      const { socket, closed } = await createDeviceSocket(
        'Expiring writer',
        '1h'
      )
      const update = (value: number) =>
        socket.send(
          JSON.stringify({
            context: 'vessels.self',
            updates: [{ values: [{ path: 'test.expiringWriter', value }] }]
          })
        )
      const stored = async () =>
        (
          await fetch(
            `${url}/signalk/v1/api/vessels/self/test/expiringWriter/value`,
            { headers: adminHeaders() }
          )
        ).json()
      const now = Date.now
      try {
        update(1)
        // The first write is checked against a token that is still valid.
        while ((await stored()) !== 1) {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        Date.now = () => now() + TOKEN_EXPIRED_MS
        update(2)
        expect(await closed).to.equal(true)
      } finally {
        Date.now = now
        socket.close()
      }
      expect(await stored()).to.equal(1)
    })

    it('refuses a write on a socket whose token expired within the check interval', async function () {
      const { socket } = await createDeviceSocket(
        'Expires shortly after connecting',
        '2s'
      )
      try {
        await new Promise((resolve) =>
          setTimeout(resolve, SHORT_TOKEN_EXPIRED_MS)
        )
        const closed = new Promise<boolean>((resolve) => {
          socket.once('close', () => resolve(true))
          setTimeout(() => resolve(false), SOCKET_CLOSE_WAIT_MS)
        })
        socket.send(
          JSON.stringify({
            context: 'vessels.self',
            updates: [{ values: [{ path: 'test.shortLived', value: 1 }] }]
          })
        )
        expect(await closed).to.equal(true)
      } finally {
        socket.close()
      }
      const stored = await fetch(
        `${url}/signalk/v1/api/vessels/self/test/shortLived/value`,
        { headers: adminHeaders() }
      )
      expect(stored.status).to.equal(404)
    })

    it('refuses the first write on a socket whose token has expired', async function () {
      const { socket, closed } = await createDeviceSocket(
        'Expired before its first write',
        '1h'
      )
      const now = Date.now
      try {
        Date.now = () => now() + TOKEN_EXPIRED_MS
        socket.send(
          JSON.stringify({
            context: 'vessels.self',
            updates: [{ values: [{ path: 'test.firstWrite', value: 1 }] }]
          })
        )
        expect(await closed).to.equal(true)
      } finally {
        Date.now = now
        socket.close()
      }
      const stored = await fetch(
        `${url}/signalk/v1/api/vessels/self/test/firstWrite/value`,
        { headers: adminHeaders() }
      )
      expect(stored.status).to.equal(404)
    })
  })

  describe('Dashboard redirect', function () {
    let redirectDeviceToken: string
    let redirectDeviceId: string

    before(async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Redirect Test',
          permissions: 'readonly',
          dashboard: { mode: 'redirect', url: '@signalk/freeboard-sk/' }
        })
      })
      const body = await result.json()
      redirectDeviceToken = body.token
      redirectDeviceId = body.clientId
    })

    it('does not redirect a token with an invalid signature', async function () {
      const forged = jwt.sign({ device: redirectDeviceId }, 'not-the-secret')
      const result = await fetch(`${url}/?token=${forged}`, {
        redirect: 'manual'
      })
      expect(result.status).to.equal(302)
      const location = result.headers.get('location')
      expect(location).to.not.include('freeboard')
    })

    it('redirects device with dashboard to assigned URL', async function () {
      const result = await fetch(`${url}/?token=${redirectDeviceToken}`, {
        redirect: 'manual'
      })
      expect(result.status).to.equal(302)
      const location = result.headers.get('location')
      expect(location).to.include('/@signalk/freeboard-sk/')
      expect(location).to.include(`token=${redirectDeviceToken}`)
    })

    it('redirects device without dashboard to default location', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'No Dashboard',
          permissions: 'readonly'
        })
      })
      const { token } = await createResult.json()

      const result = await fetch(`${url}/?token=${token}`, {
        redirect: 'manual'
      })
      expect(result.status).to.equal(302)
      const location = result.headers.get('location')
      expect(location).to.not.include('freeboard')
    })

    it('does not redirect to a backslash protocol-relative URL', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Backslash Dashboard',
          permissions: 'readonly',
          dashboard: { mode: 'redirect', url: '/\\evil.example' }
        })
      })
      const { token } = await createResult.json()

      const result = await fetch(`${url}/?token=${token}`, {
        redirect: 'manual'
      })
      expect(result.status).to.equal(302)
      const location = result.headers.get('location')
      expect(location).to.not.include('evil.example')
    })

    it('redirects user tokens to default location', async function () {
      const result = await fetch(`${url}/?token=${adminToken}`, {
        redirect: 'manual'
      })
      expect(result.status).to.equal(302)
      const location = result.headers.get('location')
      expect(location).to.not.include('freeboard')
    })
  })

  describe('Device-scoped applicationData', function () {
    let deviceClientId: string
    let deviceToken: string
    let otherDeviceToken: string

    before(async function () {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'AppData Device',
          permissions: 'readwrite'
        })
      })
      const body = await result.json()
      deviceClientId = body.clientId
      deviceToken = body.token

      const result2 = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Other Device',
          permissions: 'readwrite'
        })
      })
      const body2 = await result2.json()
      otherDeviceToken = body2.token
    })

    beforeEach(async function () {
      await rimraf(
        path.join(serverTestConfigDirectory(), 'applicationData', 'devices')
      )
    })

    it('device can write and read own applicationData', async function () {
      const data = { dashboard: 'helm', gauges: [1, 2, 3] }
      const postResult = await fetch(
        `${url}/signalk/v1/applicationData/device/${deviceClientId}/testapp/1.0.0`,
        {
          method: 'POST',
          headers: tokenHeaders(deviceToken),
          body: JSON.stringify(data)
        }
      )
      expect(postResult.status).to.equal(200)

      const getResult = await fetch(
        `${url}/signalk/v1/applicationData/device/${deviceClientId}/testapp/1.0.0`,
        { headers: tokenHeaders(deviceToken) }
      )
      expect(getResult.status).to.equal(200)
      const body = await getResult.json()
      expect(body).to.deep.equal(data)
    })

    it('readonly device cannot write own applicationData', async function () {
      const createResult = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Readonly AppData Device',
          permissions: 'readonly'
        })
      })
      const { clientId, token } = await createResult.json()
      const result = await fetch(
        `${url}/signalk/v1/applicationData/device/${clientId}/testapp/1.0.0`,
        {
          method: 'POST',
          headers: tokenHeaders(token),
          body: JSON.stringify({ dashboard: 'helm' })
        }
      )
      expect(result.status).to.equal(401)
    })

    it('device cannot access another device scope', async function () {
      const result = await fetch(
        `${url}/signalk/v1/applicationData/device/${deviceClientId}/testapp/1.0.0`,
        { headers: tokenHeaders(otherDeviceToken) }
      )
      expect(result.status).to.equal(403)
    })

    it('admin can access any device scope', async function () {
      const data = { config: 'admin-written' }
      const postResult = await fetch(
        `${url}/signalk/v1/applicationData/device/${deviceClientId}/testapp/1.0.0`,
        {
          method: 'POST',
          headers: adminHeaders(),
          body: JSON.stringify(data)
        }
      )
      expect(postResult.status).to.equal(200)

      const getResult = await fetch(
        `${url}/signalk/v1/applicationData/device/${deviceClientId}/testapp/1.0.0`,
        { headers: adminHeaders() }
      )
      expect(getResult.status).to.equal(200)
      const body = await getResult.json()
      expect(body).to.deep.equal(data)
    })

    it('a user named like a device cannot access its scope', async function () {
      const result = await fetch(
        `${url}/signalk/v1/applicationData/device/${LIMITED_USER_NAME}/testapp/1.0.0`,
        { headers: tokenHeaders(readToken) }
      )
      expect(result.status).to.equal(403)
    })

    it('unauthenticated request is rejected', async function () {
      const result = await fetch(
        `${url}/signalk/v1/applicationData/device/${deviceClientId}/testapp/1.0.0`
      )
      expect(result.status).to.equal(401)
    })

    it('rejects device identifiers that escape the devices directory', async function () {
      // An admin passes the ownership check for any device identifier, so
      // the identifier itself must be a single path segment. Express decodes
      // %2F inside a route parameter.
      for (const deviceId of ['%2E%2E%2Fglobal', '..%2F..%2Fescaped']) {
        const base = `${url}/signalk/v1/applicationData/device/${deviceId}/testapp`
        const postResult = await fetch(`${base}/1.0.0`, {
          method: 'POST',
          headers: adminHeaders(),
          body: JSON.stringify({ escaped: true })
        })
        expect(postResult.status, `POST ${deviceId}`).to.equal(400)
        const listResult = await fetch(base, { headers: adminHeaders() })
        expect(listResult.status, `GET ${deviceId}`).to.equal(400)
      }
    })
  })

  describe('Plugin route permissions', function () {
    const createdDeviceIds: string[] = []

    afterEach(function () {
      const config = server.app.securityStrategy.securityConfig
      config.devices = (config.devices || []).filter(
        (d: { clientId: string }) => !createdDeviceIds.includes(d.clientId)
      )
      createdDeviceIds.length = 0
    })

    it('registers and enforces route permissions', async function () {
      const config = server.app.securityStrategy.securityConfig
      config.devices = config.devices || []
      const clientId = 'route-perm-test-device'
      createdDeviceIds.push(clientId)
      config.devices.push({
        clientId,
        permissions: 'readwrite',
        config: {},
        description: 'route perm test',
        requestedPermissions: ''
      })

      server.app.securityStrategy.registerPluginRoutePermissions(
        'test-plugin',
        [
          { method: 'GET', path: '/status', permission: 'readonly' },
          { method: 'POST', path: '/data', permission: 'readwrite' }
        ]
      )

      const rwToken = createDeviceToken(clientId)

      const statusResult = await fetch(
        `${url}/plugins/test-plugin/status?token=${rwToken}`
      )
      expect(statusResult.status).to.not.equal(401)

      const dataResult = await fetch(
        `${url}/plugins/test-plugin/data?token=${rwToken}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' } }
      )
      expect(dataResult.status).to.not.equal(401)
    })

    it('denies readonly device access to readwrite routes', async function () {
      const config = server.app.securityStrategy.securityConfig
      config.devices = config.devices || []
      const clientId = 'route-perm-ro-device'
      createdDeviceIds.push(clientId)
      config.devices.push({
        clientId,
        permissions: 'readonly',
        config: {},
        description: 'readonly device',
        requestedPermissions: ''
      })

      server.app.securityStrategy.registerPluginRoutePermissions(
        'test-plugin-rw',
        [{ method: 'POST', path: '/data', permission: 'readwrite' }]
      )

      const roToken = createDeviceToken(clientId)

      const result = await fetch(
        `${url}/plugins/test-plugin-rw/data?token=${roToken}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' } }
      )
      expect(result.status).to.equal(401)
    })
  })
})

describe('Device identity', function () {
  const SENSESP_UA = 'SensESP/3.6.1'
  const DEVICE_INFO = {
    hardware: 'ESP32-C6',
    hardwareVersion: 'v0.2',
    software: 'SensESP',
    softwareVersion: '3.6.1'
  }

  let url: string
  let server: TestServer
  let adminToken: string

  function adminHeaders() {
    return {
      Cookie: `JAUTHENTICATION=${adminToken}`,
      'Content-Type': 'application/json'
    }
  }

  async function listDevices(): Promise<Array<Record<string, unknown>>> {
    const res = await fetch(`${url}/skServer/security/devices`, {
      headers: adminHeaders()
    })
    return res.json()
  }

  async function findDevice(
    clientId: string
  ): Promise<Record<string, unknown> | undefined> {
    return (await listDevices()).find((d) => d.clientId === clientId)
  }

  async function requestAndApprove(
    clientId: string,
    body: Record<string, unknown>
  ): Promise<string> {
    const requestResult = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': SENSESP_UA
      },
      body: JSON.stringify({ clientId, description: 'identity test', ...body })
    })
    expect(requestResult.status).to.equal(202)
    const { href } = await requestResult.json()
    const approveResult = await fetch(
      `${url}/skServer/security/access/requests/${clientId}/approved`,
      {
        method: 'PUT',
        headers: adminHeaders(),
        body: JSON.stringify({ expiration: '1y', permissions: 'readonly' })
      }
    )
    expect(approveResult.status).to.equal(200)
    const status = await (await fetch(`${url}${href}`)).json()
    const token = status.accessRequest.token
    expect((jwt.decode(token) as { device?: string }).device).to.equal(clientId)
    return token
  }

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    const port = await freeport()
    url = `http://0.0.0.0:${port}`
    server = await startServerP(
      port,
      true,
      {},
      {
        allowDeviceAccessRequests: true
      }
    )
    adminToken = await getAdminToken(server)
  })

  after(async function () {
    for (const d of await listDevices()) {
      await fetch(`${url}/skServer/security/devices/${d.clientId}`, {
        method: 'DELETE',
        headers: adminHeaders()
      })
    }
    await server.stop()
  })

  it('stores the device object and User-Agent of an access request', async function () {
    await requestAndApprove('identity-request', { device: DEVICE_INFO })

    const device = await findDevice('identity-request')
    expect(device?.deviceInfo).to.deep.equal(DEVICE_INFO)
    expect(
      (device?.registrationInfo as { userAgent?: string }).userAgent
    ).to.equal(SENSESP_UA)
  })

  it('accepts an access request without a device object', async function () {
    await requestAndApprove('identity-none', {})

    const device = await findDevice('identity-none')
    expect(device?.deviceInfo).to.be.undefined
  })

  it('rejects an access request with an invalid device object', async function () {
    const result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'identity-invalid',
        description: 'identity test',
        device: { software: 42 }
      })
    })
    expect(result.status).to.equal(400)
  })

  it('lets a device update fields of its device object', async function () {
    const token = await requestAndApprove('identity-update', {
      device: DEVICE_INFO
    })

    const result = await fetch(`${url}/skServer/device/info`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ softwareVersion: '3.7.0' })
    })
    expect(result.status).to.equal(200)

    const device = await findDevice('identity-update')
    expect(device?.deviceInfo).to.deep.equal({
      ...DEVICE_INFO,
      softwareVersion: '3.7.0'
    })
  })

  it('rejects an invalid device object update', async function () {
    const token = await requestAndApprove('identity-update-invalid', {})

    const result = await fetch(`${url}/skServer/device/info`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ softwareVersion: 'x'.repeat(129) })
    })
    expect(result.status).to.equal(400)
  })

  it('measures device fields in characters, as the API schema does', function () {
    const emoji = '\u{1F6A2}'
    expect(parseDeviceInfo({ software: emoji.repeat(128) })).to.deep.equal({
      software: emoji.repeat(128)
    })
    expect(parseDeviceInfo({ software: emoji.repeat(129) })).to.be.undefined
  })

  it('lets only devices report device info', async function () {
    const result = await fetch(`${url}/skServer/device/info`, {
      method: 'PUT',
      headers: adminHeaders(),
      body: JSON.stringify(DEVICE_INFO)
    })
    expect(result.status).to.equal(403)
  })

  it('keeps the device object out of admin updates', async function () {
    await requestAndApprove('identity-admin', { device: DEVICE_INFO })

    const result = await fetch(
      `${url}/skServer/security/devices/identity-admin`,
      {
        method: 'PUT',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Renamed',
          deviceInfo: { software: 'Spoofed' }
        })
      }
    )
    expect(result.status).to.equal(200)

    const device = await findDevice('identity-admin')
    expect(device?.displayName).to.equal('Renamed')
    expect(device?.deviceInfo).to.deep.equal(DEVICE_INFO)
  })

  it('reports the User-Agent of the latest HTTP request', async function () {
    const token = await requestAndApprove('identity-http', {})

    await fetch(`${url}/skServer/loginStatus`, {
      headers: {
        Authorization: `Bearer ${token}`,
        'User-Agent': 'espOS/0.23.0'
      }
    })

    const device = await findDevice('identity-http')
    expect(device?.userAgent).to.equal('espOS/0.23.0')
  })

  it('keeps rotated tokens revoked when a device is approved again', async function () {
    const clientId = 'identity-reapproved'
    const loginStatus = async (token: string): Promise<string> =>
      (await (await fetch(`${url}/skServer/loginStatus?token=${token}`)).json())
        .status
    const approved = await requestAndApprove(clientId, {})
    const regenerated = (
      await (
        await fetch(`${url}/skServer/security/devices/${clientId}/token`, {
          method: 'POST',
          headers: adminHeaders()
        })
      ).json()
    ).token
    const reapproved = await requestAndApprove(clientId, {})

    expect(await loginStatus(approved)).to.equal('notLoggedIn')
    expect(await loginStatus(regenerated)).to.equal('notLoggedIn')
    expect(await loginStatus(reapproved)).to.equal('loggedIn')
  })

  it('keeps the tokens of a deleted device revoked when its client ID is approved again', async function () {
    const clientId = 'identity-deleted'
    const loginStatus = async (token: string): Promise<string> =>
      (await (await fetch(`${url}/skServer/loginStatus?token=${token}`)).json())
        .status
    const approved = await requestAndApprove(clientId, {})
    await fetch(`${url}/skServer/security/devices/${clientId}`, {
      method: 'DELETE',
      headers: adminHeaders()
    })
    const reapproved = await requestAndApprove(clientId, {})

    expect(await loginStatus(approved)).to.equal('notLoggedIn')
    expect(await loginStatus(reapproved)).to.equal('loggedIn')
  })

  it('keeps the name and dashboard of a device approved again', async function () {
    const clientId = 'identity-renamed'
    const dashboard = { mode: 'redirect', url: '/@signalk/freeboard-sk/' }
    await requestAndApprove(clientId, {})
    const update = await fetch(`${url}/skServer/security/devices/${clientId}`, {
      method: 'PUT',
      headers: adminHeaders(),
      body: JSON.stringify({ displayName: 'Helm display', dashboard })
    })
    expect(update.status).to.equal(200)

    await requestAndApprove(clientId, {})

    const device = await findDevice(clientId)
    expect(device?.displayName).to.equal('Helm display')
    expect(device?.dashboard).to.deep.equal(dashboard)
  })

  it('tells the admin UI when a device reports changed info', async function () {
    const token = await requestAndApprove('identity-event', {
      device: DEVICE_INFO
    })
    const changes: unknown[] = []
    const onAdminEvent = (event: { type: string; data: unknown }) => {
      if (event.type === 'DEVICE_STATUS_CHANGE') {
        changes.push(event.data)
      }
    }
    const report = (info: Record<string, string>) =>
      fetch(`${url}/skServer/device/info`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(info)
      })
    // The first request reports the device's HTTP activity
    await report(DEVICE_INFO)
    const app = server.app as unknown as NodeJS.EventEmitter
    app.on('serverAdminEvent', onAdminEvent)
    try {
      await report({ softwareVersion: '3.7.0' })
      await report({ softwareVersion: '3.7.0' })
    } finally {
      app.removeListener('serverAdminEvent', onAdminEvent)
    }

    expect(changes).to.deep.equal([{ clientId: 'identity-event' }])
  })

  it('does not track a socket that ended before its access request was approved', async function () {
    const clientId = 'identity-ws-gone'
    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(
        `${url.replace('http', 'ws')}/signalk/v1/stream?subscribe=none`
      )
      socket.once('open', () => resolve(socket))
      socket.once('error', reject)
    })
    const pending = new Promise((resolve) => ws.once('message', resolve))
    ws.send(
      JSON.stringify({
        requestId: 'gone',
        accessRequest: { clientId, description: 'gone before approval' }
      })
    )
    await pending
    await new Promise((resolve) => {
      ws.once('close', resolve)
      ws.close()
    })
    const approveResult = await fetch(
      `${url}/skServer/security/access/requests/${clientId}/approved`,
      {
        method: 'PUT',
        headers: adminHeaders(),
        body: JSON.stringify({ expiration: '1y', permissions: 'readonly' })
      }
    )
    expect(approveResult.status).to.equal(200)
    await new Promise((resolve) => setTimeout(resolve, 200))

    expect(
      server.app.deviceTracker.getState(clientId)?.isConnected
    ).to.not.equal(true)
  })

  it('answers a device that asks again on its socket before closing its old sockets', async function () {
    const clientId = 'identity-ws-reapproved'
    const approved = await requestAndApprove(clientId, {})
    const openStream = (): Promise<WebSocket> =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(
          `${url.replace('http', 'ws')}/signalk/v1/stream?subscribe=none`,
          { headers: { Cookie: `JAUTHENTICATION=${approved}` } }
        )
        socket.once('message', () => resolve(socket))
        socket.once('error', reject)
      })
    const asking = await openStream()
    const other = await openStream()
    try {
      const otherClosed = new Promise<boolean>((resolve) => {
        other.once('close', () => resolve(true))
        setTimeout(() => resolve(false), SOCKET_CLOSE_WAIT_MS)
      })
      const replies: Array<{ state?: string; accessRequest?: unknown }> = []
      const completed = new Promise<void>((resolve) => {
        asking.on('message', (data) => {
          const reply = JSON.parse(data.toString())
          replies.push(reply)
          if (reply.state === 'COMPLETED') {
            resolve()
          }
        })
        asking.once('close', () => resolve())
      })
      const pending = new Promise((resolve) => asking.once('message', resolve))
      asking.send(
        JSON.stringify({
          requestId: 'again',
          accessRequest: { clientId, description: 'asks again' }
        })
      )
      await pending
      const approveResult = await fetch(
        `${url}/skServer/security/access/requests/${clientId}/approved`,
        {
          method: 'PUT',
          headers: adminHeaders(),
          body: JSON.stringify({ expiration: '1y', permissions: 'readonly' })
        }
      )
      expect(approveResult.status).to.equal(200)
      await completed

      const reply = replies.find((r) => r.state === 'COMPLETED') as
        { accessRequest?: { token?: string } } | undefined
      expect(reply?.accessRequest?.token).to.be.a('string')
      expect(await otherClosed).to.equal(true)
      expect(asking.readyState).to.equal(WebSocket.OPEN)
    } finally {
      asking.close()
      other.close()
    }
  })

  it('reports the User-Agent of a WebSocket connection', async function () {
    const token = await requestAndApprove('identity-ws', {})

    const ws = await new Promise<WebSocket>((resolve, reject) => {
      const socket = new WebSocket(
        `${url.replace('http', 'ws')}/signalk/v1/stream?subscribe=none`,
        {
          headers: {
            Cookie: `JAUTHENTICATION=${token}`,
            'User-Agent': 'ESP32 Websocket Client'
          }
        }
      )
      socket.once('message', () => resolve(socket))
      socket.once('error', reject)
    })
    try {
      expect(
        server.app.deviceTracker.getState('identity-ws')?.userAgent
      ).to.equal('ESP32 Websocket Client')
    } finally {
      ws.close()
    }
  })
})

// A file-backed security config is read from disk on every request and
// saved asynchronously, so overlapping requests are possible only here.
describe('Device token regeneration with a file-backed security config', function () {
  this.timeout(SERVER_START_TIMEOUT)

  const SECRET_KEY = 'device-token-regeneration-secret'
  const ADMIN_USERNAME = 'regeneration-admin'
  const DEVICE_ID = 'regeneration-device'
  const REPORTING_DEVICE_ID = 'reporting-device'
  const DELETED_DEVICE_ID = 'deleted-device'
  const KEPT_DEVICE_ID = 'kept-device'
  const ADMIN_DEVICE_ID = 'admin-device'
  const REAPPROVED_DEVICE_ID = 'reapproved-device'

  let url: string
  let server: { stop: () => Promise<void> } | undefined
  let configDir: string | undefined

  before(async function () {
    const port = await freeport()
    url = `http://localhost:${port}`
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-device-token-'))
    fs.writeFileSync(
      path.join(configDir, 'settings.json'),
      JSON.stringify({
        port,
        interfaces: { plugins: false },
        pipedProviders: [],
        security: { strategy: './tokensecurity' }
      })
    )
    fs.writeFileSync(
      path.join(configDir, 'security.json'),
      JSON.stringify({
        secretKey: SECRET_KEY,
        users: [{ username: ADMIN_USERNAME, type: 'admin' }],
        devices: [
          {
            clientId: DEVICE_ID,
            permissions: 'readonly',
            config: {},
            description: 'regeneration test',
            requestedPermissions: ''
          },
          {
            clientId: REPORTING_DEVICE_ID,
            permissions: 'readonly',
            config: {},
            description: 'reports its info during a regeneration',
            requestedPermissions: ''
          },
          {
            clientId: ADMIN_DEVICE_ID,
            permissions: 'admin',
            config: {},
            description: 'approves while its token is rotated',
            requestedPermissions: ''
          },
          ...[DELETED_DEVICE_ID, KEPT_DEVICE_ID, REAPPROVED_DEVICE_ID].map(
            (clientId) => ({
              clientId,
              permissions: 'readonly',
              config: {},
              description: 'deleted during the test',
              requestedPermissions: ''
            })
          )
        ],
        allowDeviceAccessRequests: true,
        // Devices ask for access over sockets without a token.
        allow_readonly: true
      })
    )
    server = await startServerFromConfigP(configDir)
  })

  after(async function () {
    try {
      await server?.stop()
    } finally {
      if (configDir !== undefined) {
        await rimraf(configDir)
      }
    }
  })

  const regenerate = async (clientId = DEVICE_ID): Promise<string> => {
    const adminToken = jwt.sign({ id: ADMIN_USERNAME }, SECRET_KEY)
    const result = await fetch(
      `${url}/skServer/security/devices/${clientId}/token`,
      {
        method: 'POST',
        headers: { Cookie: `JAUTHENTICATION=${adminToken}` }
      }
    )
    expect(result.status).to.equal(200)
    return (await result.json()).token
  }

  const loginStatus = async (token: string): Promise<string> => {
    const result = await fetch(`${url}/skServer/loginStatus?token=${token}`)
    return (await result.json()).status
  }

  // Each route below queues its write in the same turn as the call watched
  // here, so once it resolves the request has taken its place in the queue.
  function nextCall<T extends object, K extends keyof T>(
    target: T,
    method: K
  ): Promise<void> {
    const original = target[method] as (...args: unknown[]) => unknown
    return new Promise((resolve) => {
      target[method] = ((...args: unknown[]) => {
        target[method] = original as T[K]
        setImmediate(resolve)
        return original.apply(target, args)
      }) as T[K]
    })
  }

  // The server runs from dist, so the report handler calls this module's
  // export.
  const reportQueued = () =>
    nextCall(
      distSecurity as unknown as {
        parseDeviceInfo: (value: unknown) => unknown
      },
      'parseDeviceInfo'
    )

  const adminWriteQueued = () =>
    nextCall(
      (
        server as unknown as {
          app: {
            securityStrategy: { allowConfigure: (req: unknown) => boolean }
          }
        }
      ).app.securityStrategy,
      'allowConfigure'
    )

  // Runs a regeneration whose save waits until `during` has settled, then
  // returns the token it issued.
  async function regenerateAround(
    during: () => Promise<void>,
    clientId = DEVICE_ID
  ) {
    const rename = fs.promises.rename
    let release = () => {}
    const held = new Promise<void>((resolveHeld) => {
      fs.promises.rename = async (from, to) => {
        if (String(to).endsWith('security.json')) {
          fs.promises.rename = rename
          resolveHeld()
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return rename(from, to)
      }
    })
    try {
      const rotated = regenerate(clientId)
      await held
      await during()
      release()
      return await rotated
    } finally {
      fs.promises.rename = rename
      release()
    }
  }

  it('issues distinct versions to concurrent regenerations', async function () {
    const tokens = await Promise.all([regenerate(), regenerate()])
    const versions = tokens.map(
      (token) => (jwt.decode(token) as { ver: number }).ver
    )
    expect(versions).to.have.members([1, 2])

    const [latest, earlier] =
      versions[0] > versions[1] ? tokens : [tokens[1], tokens[0]]
    expect(await loginStatus(latest)).to.equal('loggedIn')
    expect(await loginStatus(earlier)).to.equal('notLoggedIn')
  })

  it('keeps a regeneration in force while another device reports its info', async function () {
    const reportingToken = jwt.sign({ device: REPORTING_DEVICE_ID }, SECRET_KEY)
    const current = await regenerate()
    let reported: Promise<Response> | undefined

    const replacement = await regenerateAround(async () => {
      const queued = reportQueued()
      reported = fetch(`${url}/skServer/device/info`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${reportingToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ softwareVersion: '4.0.0' })
      })
      await queued
    })
    expect((await reported!).status).to.equal(200)

    expect(await loginStatus(current)).to.equal('notLoggedIn')
    expect(await loginStatus(replacement)).to.equal('loggedIn')
  })

  it('drops a report whose token was rotated while it waited', async function () {
    const adminToken = jwt.sign({ id: ADMIN_USERNAME }, SECRET_KEY)
    const current = await regenerate()
    const rename = fs.promises.rename
    let release = () => {}
    const held = new Promise<void>((resolveHeld) => {
      fs.promises.rename = async (from, to) => {
        if (String(to).endsWith('security.json')) {
          fs.promises.rename = rename
          resolveHeld()
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return rename(from, to)
      }
    })
    let reported: Promise<Response> | undefined
    let rotated: Promise<string> | undefined
    try {
      // An earlier write holds the queue, the rotation waits behind it, and
      // the report, still valid when it arrives, waits behind the rotation.
      const renamed = fetch(
        `${url}/skServer/security/devices/${REPORTING_DEVICE_ID}`,
        {
          method: 'PUT',
          headers: {
            Cookie: `JAUTHENTICATION=${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ displayName: 'Holds the queue' })
        }
      )
      await held
      const rotationQueued = adminWriteQueued()
      rotated = regenerate()
      await rotationQueued
      const reportWaits = reportQueued()
      reported = fetch(`${url}/skServer/device/info`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${current}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ softwareVersion: '5.0.0' })
      })
      await reportWaits
      release()
      expect((await renamed).status).to.equal(200)
    } finally {
      fs.promises.rename = rename
      release()
    }
    await rotated

    expect((await reported).status).to.equal(401)
    const stored = JSON.parse(
      fs.readFileSync(path.join(configDir!, 'security.json'), 'utf8')
    ).devices.find((d: { clientId: string }) => d.clientId === DEVICE_ID)
    expect(stored.deviceInfo).to.be.undefined
  })

  it('keeps a regeneration in force while an admin updates a device', async function () {
    const adminToken = jwt.sign({ id: ADMIN_USERNAME }, SECRET_KEY)
    const current = await regenerate()
    let updated: Promise<Response> | undefined

    const replacement = await regenerateAround(async () => {
      const queued = adminWriteQueued()
      updated = fetch(
        `${url}/skServer/security/devices/${REPORTING_DEVICE_ID}`,
        {
          method: 'PUT',
          headers: {
            Cookie: `JAUTHENTICATION=${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ displayName: 'Renamed during rotation' })
        }
      )
      await queued
    })
    expect((await updated!).status).to.equal(200)

    expect(await loginStatus(current)).to.equal('notLoggedIn')
    expect(await loginStatus(replacement)).to.equal('loggedIn')
  })

  it('keeps a device deleted while another device is approved', async function () {
    const adminToken = jwt.sign({ id: ADMIN_USERNAME }, SECRET_KEY)
    const deletedToken = jwt.sign({ device: DELETED_DEVICE_ID }, SECRET_KEY)
    expect(await loginStatus(deletedToken)).to.equal('loggedIn')
    const requested = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'approved-during-deletion',
        description: 'approved while a deletion saves'
      })
    })
    expect(requested.status).to.equal(202)

    const rename = fs.promises.rename
    let release = () => {}
    const held = new Promise<void>((resolveHeld) => {
      fs.promises.rename = async (from, to) => {
        if (String(to).endsWith('security.json')) {
          fs.promises.rename = rename
          resolveHeld()
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return rename(from, to)
      }
    })
    const adminHeaders = {
      Cookie: `JAUTHENTICATION=${adminToken}`,
      'Content-Type': 'application/json'
    }
    try {
      const deleted = fetch(
        `${url}/skServer/security/devices/${DELETED_DEVICE_ID}`,
        { method: 'DELETE', headers: adminHeaders }
      )
      await held
      const approvalQueued = adminWriteQueued()
      const approved = fetch(
        `${url}/skServer/security/access/requests/approved-during-deletion/approved`,
        {
          method: 'PUT',
          headers: adminHeaders,
          body: JSON.stringify({ permissions: 'readonly', expiration: '1y' })
        }
      )
      await approvalQueued
      release()
      expect((await deleted).status).to.equal(200)
      expect((await approved).status).to.equal(200)
    } finally {
      fs.promises.rename = rename
      release()
    }

    expect(await loginStatus(deletedToken)).to.equal('notLoggedIn')
  })

  it('keeps a device whose deletion could not be saved', async function () {
    const adminToken = jwt.sign({ id: ADMIN_USERNAME }, SECRET_KEY)
    const keptToken = jwt.sign({ device: KEPT_DEVICE_ID }, SECRET_KEY)
    const rename = fs.promises.rename
    fs.promises.rename = async (from, to) => {
      if (String(to).endsWith('security.json')) {
        fs.promises.rename = rename
        throw new Error('disk full')
      }
      return rename(from, to)
    }
    try {
      const result = await fetch(
        `${url}/skServer/security/devices/${KEPT_DEVICE_ID}`,
        {
          method: 'DELETE',
          headers: { Cookie: `JAUTHENTICATION=${adminToken}` }
        }
      )
      expect(result.status).to.equal(500)
    } finally {
      fs.promises.rename = rename
    }

    expect(await loginStatus(keptToken)).to.equal('loggedIn')
  })
  const requestAccess = async (clientId: string): Promise<string> => {
    const requested = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, description: 'asks for access' })
    })
    expect(requested.status).to.equal(202)
    return (await requested.json()).href
  }

  it('refuses an approval by an admin device rotated while the approval waited', async function () {
    const clientId = 'approved-by-rotated-admin'
    const href = await requestAccess(clientId)
    const adminDeviceToken = jwt.sign({ device: ADMIN_DEVICE_ID }, SECRET_KEY)
    let rotatedAdmin: Promise<string> | undefined
    let approval: Promise<Response> | undefined
    await regenerateAround(async () => {
      const rotationQueued = adminWriteQueued()
      rotatedAdmin = regenerate(ADMIN_DEVICE_ID)
      await rotationQueued
      const approvalQueued = adminWriteQueued()
      approval = fetch(
        `${url}/skServer/security/access/requests/${clientId}/approved`,
        {
          method: 'PUT',
          headers: {
            Cookie: `JAUTHENTICATION=${adminDeviceToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ permissions: 'readonly', expiration: '1y' })
        }
      )
      await approvalQueued
    })
    await rotatedAdmin

    expect((await approval!).status).to.equal(401)
    expect((await (await fetch(`${url}${href}`)).json()).state).to.equal(
      'PENDING'
    )
  })

  it('keeps the tokens of a device whose approval could not be saved', async function () {
    const oldToken = jwt.sign({ device: REAPPROVED_DEVICE_ID }, SECRET_KEY)
    const adminToken = jwt.sign({ id: ADMIN_USERNAME }, SECRET_KEY)
    const href = await requestAccess(REAPPROVED_DEVICE_ID)
    const rename = fs.promises.rename
    fs.promises.rename = async (from, to) => {
      if (String(to).endsWith('security.json')) {
        fs.promises.rename = rename
        throw new Error('disk full')
      }
      return rename(from, to)
    }
    try {
      const result = await fetch(
        `${url}/skServer/security/access/requests/${REAPPROVED_DEVICE_ID}/approved`,
        {
          method: 'PUT',
          headers: {
            Cookie: `JAUTHENTICATION=${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ permissions: 'readonly', expiration: '1y' })
        }
      )
      expect(result.status).to.equal(500)
    } finally {
      fs.promises.rename = rename
    }

    expect(await loginStatus(oldToken)).to.equal('loggedIn')
    expect((await (await fetch(`${url}${href}`)).json()).state).to.equal(
      'PENDING'
    )
  })
  // Holds the next save of security.json until the returned release runs.
  function holdNextSave() {
    const rename = fs.promises.rename
    let release = () => {}
    const held = new Promise<void>((resolveHeld) => {
      fs.promises.rename = async (from, to) => {
        if (String(to).endsWith('security.json')) {
          fs.promises.rename = rename
          resolveHeld()
          await new Promise<void>((resolve) => {
            release = resolve
          })
        }
        return rename(from, to)
      }
    })
    return {
      held,
      release: () => {
        fs.promises.rename = rename
        release()
      }
    }
  }

  function failNextSave() {
    const rename = fs.promises.rename
    fs.promises.rename = async (from, to) => {
      if (String(to).endsWith('security.json')) {
        fs.promises.rename = rename
        throw new Error('disk full')
      }
      return rename(from, to)
    }
    return () => {
      fs.promises.rename = rename
    }
  }

  const adminHeaders = () => ({
    Cookie: `JAUTHENTICATION=${jwt.sign({ id: ADMIN_USERNAME }, SECRET_KEY)}`,
    'Content-Type': 'application/json'
  })

  const decide = (clientId: string, status: 'approved' | 'denied') =>
    fetch(`${url}/skServer/security/access/requests/${clientId}/${status}`, {
      method: 'PUT',
      headers: adminHeaders(),
      body: JSON.stringify({ permissions: 'readonly', expiration: '1y' })
    })

  it('gives no token to a request denied after its approval could not be saved', async function () {
    const clientId = 'denied-after-failed-save'
    const href = await requestAccess(clientId)
    const restore = failNextSave()
    try {
      expect((await decide(clientId, 'approved')).status).to.equal(500)
    } finally {
      restore()
    }
    expect((await decide(clientId, 'denied')).status).to.equal(200)

    const result = await (await fetch(`${url}${href}`)).json()
    expect(result.accessRequest.permission).to.equal('DENIED')
    expect(result.accessRequest.token).to.equal(undefined)
  })

  it('answers the socket that asked when another reuses its request ID', async function () {
    const openSocket = (): Promise<WebSocket> =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(
          `${url.replace('http', 'ws')}/signalk/v1/stream?subscribe=none`
        )
        socket.once('message', () => resolve(socket))
        socket.once('error', reject)
      })
    const ask = (socket: WebSocket, clientId: string) => {
      const replies: Array<{
        state?: string
        accessRequest?: { token?: string }
      }> = []
      socket.on('message', (data) => replies.push(JSON.parse(data.toString())))
      const pending = new Promise((resolve) => socket.once('message', resolve))
      socket.send(
        JSON.stringify({
          requestId: 'reused-request-id',
          accessRequest: { clientId, description: 'reuses a request ID' }
        })
      )
      return { replies, pending }
    }
    const first = await openSocket()
    const second = await openSocket()
    const { held, release } = holdNextSave()
    try {
      const asked = ask(first, 'first-asker')
      await asked.pending
      const approval = decide('first-asker', 'approved')
      await held
      const reused = ask(second, 'second-asker')
      await reused.pending
      release()
      expect((await approval).status).to.equal(200)
      while (!asked.replies.some((r) => r.state === 'COMPLETED')) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }

      const token = asked.replies.find((r) => r.state === 'COMPLETED')
        ?.accessRequest?.token
      expect((jwt.decode(token!) as { device: string }).device).to.equal(
        'first-asker'
      )
      expect(reused.replies.some((r) => r.state === 'COMPLETED')).to.equal(
        false
      )
    } finally {
      release()
      first.close()
      second.close()
    }
  })

  it('keeps a regeneration in force while a user with a password is added', async function () {
    let added: Promise<Response> | undefined
    const rotated = await regenerateAround(async () => {
      const userQueued = adminWriteQueued()
      added = fetch(`${url}/skServer/security/users/added-during-rotation`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({ type: 'readonly', password: 'a password' })
      })
      await userQueued
    })
    expect((await added!).status).to.equal(200)

    expect(await loginStatus(rotated)).to.equal('loggedIn')
  })

  it('keeps an approval saved while the OIDC settings are saved', async function () {
    const clientId = 'approved-during-oidc-save'
    await requestAccess(clientId)
    const { held, release } = holdNextSave()
    let oidcSaved: Promise<Response> | undefined
    try {
      const approval = decide(clientId, 'approved')
      await held
      const oidcQueued = adminWriteQueued()
      oidcSaved = fetch(`${url}/skServer/security/oidc`, {
        method: 'PUT',
        headers: adminHeaders(),
        body: JSON.stringify({ enabled: false })
      })
      await oidcQueued
      release()
      expect((await approval).status).to.equal(200)
      expect((await oidcSaved).status).to.equal(200)
    } finally {
      release()
    }

    const saved = JSON.parse(
      fs.readFileSync(path.join(configDir!, 'security.json'), 'utf8')
    )
    expect(
      saved.devices.some((d: { clientId: string }) => d.clientId === clientId)
    ).to.equal(true)
  })

  it('drops a created device whose save failed', async function () {
    const restore = failNextSave()
    try {
      const result = await fetch(`${url}/skServer/security/devices`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          displayName: 'Never saved',
          permissions: 'readonly',
          expiration: '1y'
        })
      })
      expect(result.status).to.equal(500)
    } finally {
      restore()
    }
    // The admin list reads the file; the running server checks tokens
    // against its own copy.
    const running = (
      server as unknown as {
        app: {
          securityStrategy: {
            getConfiguration: () => {
              devices?: Array<{ displayName?: string }>
            }
          }
        }
      }
    ).app.securityStrategy.getConfiguration()
    expect(
      running.devices?.some((d) => d.displayName === 'Never saved')
    ).to.equal(false)
  })
})

describe('DeviceTracker', function () {
  interface AdminDeviceEvent {
    type: string
    data: Partial<DeviceStateEvent>
  }

  it('tracks connect and disconnect', function () {
    const events: AdminDeviceEvent[] = []
    const tracker = new DeviceTracker((e) => events.push(e as AdminDeviceEvent))

    const connection = tracker.onConnect('device-1', '10.0.0.1')
    let state = tracker.getState('device-1')!
    expect(state.isConnected).to.be.true
    expect(state.connectionCount).to.equal(1)
    expect(state.lastIp).to.equal('10.0.0.1')

    tracker.onDisconnect(connection)
    state = tracker.getState('device-1')!
    expect(state.isConnected).to.be.false
    expect(state.connectionCount).to.equal(0)

    tracker.destroy()
  })

  it('tracks multiple connections', function () {
    const events: AdminDeviceEvent[] = []
    const tracker = new DeviceTracker((e) => events.push(e as AdminDeviceEvent))

    const first = tracker.onConnect('device-2', '10.0.0.1')
    const second = tracker.onConnect('device-2', '10.0.0.1')
    let state = tracker.getState('device-2')!
    expect(state.connectionCount).to.equal(2)
    expect(state.isConnected).to.be.true
    expect(events, 'second connection emits no extra event').to.have.lengthOf(1)

    tracker.onDisconnect(first)
    state = tracker.getState('device-2')!
    expect(state.connectionCount).to.equal(1)
    expect(state.isConnected).to.be.true
    expect(
      events,
      'intermediate disconnect emits no disconnected event'
    ).to.have.lengthOf(1)

    tracker.onDisconnect(second)
    state = tracker.getState('device-2')!
    expect(state.connectionCount).to.equal(0)
    expect(state.isConnected).to.be.false
    expect(events).to.have.lengthOf(2)
    expect(events[1].data.connected).to.be.false

    tracker.destroy()
  })

  it('records the User-Agent and caps its length', function () {
    const events: AdminDeviceEvent[] = []
    const tracker = new DeviceTracker((e) => events.push(e as AdminDeviceEvent))

    tracker.onConnect('device-ua', '10.0.0.1', 'SensESP/3.6.1')
    expect(tracker.getState('device-ua')?.userAgent).to.equal('SensESP/3.6.1')
    expect(events[0].data.userAgent).to.equal('SensESP/3.6.1')

    tracker.onActivity('device-ua', '10.0.0.1', 'espOS/0.23.0')
    expect(tracker.getState('device-ua')?.userAgent).to.equal('espOS/0.23.0')
    expect(events, 'a changed User-Agent is reported').to.have.lengthOf(2)
    expect(events[1].data.userAgent).to.equal('espOS/0.23.0')

    tracker.onActivity('device-ua', '10.0.0.1', 'espOS/0.23.0')
    tracker.onConnect('device-ua', '10.0.0.1', 'espOS/0.23.0')
    expect(events, 'an unchanged User-Agent is not').to.have.lengthOf(2)

    tracker.onConnect('device-ua', '10.0.0.1', 'SensESP/3.7.0')
    expect(events).to.have.lengthOf(3)
    expect(events[2].data.userAgent).to.equal('SensESP/3.7.0')

    tracker.onActivity('device-ua', '10.0.0.2', 'SensESP/3.7.0')
    expect(events, 'a changed address is reported').to.have.lengthOf(4)
    expect(events[3].data.ip).to.equal('10.0.0.2')
    tracker.onConnect('device-ua', '10.0.0.3', 'SensESP/3.7.0')
    expect(events).to.have.lengthOf(5)
    expect(events[4].data.ip).to.equal('10.0.0.3')
    tracker.onConnect('device-ua', '10.0.0.3', 'SensESP/3.7.0')
    expect(events, 'an unchanged address is not').to.have.lengthOf(5)

    tracker.destroy()
  })

  it('tracks HTTP activity', function () {
    const tracker = new DeviceTracker(() => {})

    tracker.onActivity('device-3', '10.0.0.5')
    const state = tracker.getState('device-3')!
    expect(state.isConnected).to.be.true
    expect(state.connectionCount).to.equal(0)
    expect(state.lastIp).to.equal('10.0.0.5')

    tracker.destroy()
  })

  it('keeps a device with recent HTTP activity connected when its socket closes', function () {
    const events: AdminDeviceEvent[] = []
    const tracker = new DeviceTracker((e) => events.push(e as AdminDeviceEvent))

    const connection = tracker.onConnect('device-mixed', '10.0.0.1')
    tracker.onActivity('device-mixed', '10.0.0.1')
    tracker.onDisconnect(connection)

    expect(tracker.getState('device-mixed')?.isConnected).to.be.true
    expect(events.map((e) => e.data.connected)).to.deep.equal([true])

    tracker.destroy()
  })

  it('ignores the end of a socket counted before the device was removed', function () {
    const tracker = new DeviceTracker(() => {})

    const stale = tracker.onConnect('device-again', '10.0.0.1')
    tracker.onDeviceRemoved('device-again')
    tracker.onConnect('device-again', '10.0.0.1')
    tracker.onDisconnect(stale)

    const state = tracker.getState('device-again')!
    expect(state.connectionCount).to.equal(1)
    expect(state.isConnected).to.be.true

    tracker.destroy()
  })

  it('reports a removed device as disconnected', function () {
    const events: AdminDeviceEvent[] = []
    const tracker = new DeviceTracker((e) => events.push(e as AdminDeviceEvent))

    tracker.onConnect('device-removed', '10.0.0.1')
    tracker.onDeviceRemoved('device-removed')

    expect(events.map((e) => e.data.connected)).to.deep.equal([true, false])

    tracker.destroy()
  })

  it('removes device state', function () {
    const tracker = new DeviceTracker(() => {})

    tracker.onConnect('device-4', '10.0.0.1')
    expect(tracker.getState('device-4')).to.exist

    tracker.onDeviceRemoved('device-4')
    expect(tracker.getState('device-4')).to.be.undefined

    tracker.destroy()
  })

  it('stores and retrieves plugin data', function () {
    const events: AdminDeviceEvent[] = []
    const tracker = new DeviceTracker((e) => events.push(e as AdminDeviceEvent))

    tracker.onConnect('device-5', '10.0.0.1')
    tracker.setPluginData('my-plugin', 'device-5', {
      firmware: '2.1.0',
      board: 'esp32'
    })

    const data = tracker.getPluginData('my-plugin', 'device-5')
    expect(data).to.deep.equal({ firmware: '2.1.0', board: 'esp32' })

    expect(tracker.getPluginData('other-plugin', 'device-5')).to.be.undefined

    expect(events, 'setPluginData emits a status change').to.have.lengthOf(2)
    expect(events[1].type).to.equal('DEVICE_STATUS_CHANGE')
    expect(events[1].data.clientId).to.equal('device-5')

    tracker.destroy()
  })

  it('emits state change events', function () {
    const events: AdminDeviceEvent[] = []
    const tracker = new DeviceTracker((e) => events.push(e as AdminDeviceEvent))

    const connection = tracker.onConnect('device-6', '10.0.0.1')
    expect(events).to.have.lengthOf(1)
    const connectEvent = events[0]
    expect(connectEvent.type).to.equal('DEVICE_STATUS_CHANGE')
    expect(connectEvent.data.clientId).to.equal('device-6')
    expect(connectEvent.data.connected).to.be.true

    tracker.onDisconnect(connection)
    expect(events).to.have.lengthOf(2)
    const disconnectEvent = events[1]
    expect(disconnectEvent.type).to.equal('DEVICE_STATUS_CHANGE')
    expect(disconnectEvent.data.clientId).to.equal('device-6')
    expect(disconnectEvent.data.connected).to.be.false

    tracker.destroy()
  })
})
