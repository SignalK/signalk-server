import chai from 'chai'
import fs from 'fs'
import jwt from 'jsonwebtoken'
import os from 'os'
import path from 'path'
import { rimraf } from 'rimraf'
import WebSocket from 'ws'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerFromConfigP } from './servertestutilities'
import { findRequest, updateRequest } from '../dist/requestResponse'

const expect = chai.expect
// Past the one-hour expiry of a test token and the socket's next check.
const TOKEN_EXPIRED_MS = 2 * 60 * 60 * 1000
const SOCKET_CLOSE_WAIT_MS = 2000
// A 2 s token's exp is rounded to whole seconds.
const SHORT_TOKEN_EXPIRED_MS = 3500

describe('Revocable device tokens', function () {
  this.timeout(SERVER_START_TIMEOUT)

  const SECRET_KEY = 'device-token-secret'
  const ADMIN_USERNAME = 'token-admin'
  const DEMOTED_ADMIN_USERNAME = 'demoted-admin'
  const DEVICE_ID = 'regeneration-device'
  const CONCURRENT_DEVICE_ID = 'concurrent-device'
  const REVOKED_DEVICE_ID = 'revoked-device'
  const EXPIRED_DEVICE_ID = 'expired-device'
  const READONLY_DEVICE_ID = 'readonly-device'
  const DELETED_DEVICE_ID = 'deleted-device'
  const KEPT_DEVICE_ID = 'kept-device'
  const UPDATED_DEVICE_ID = 'updated-device'
  const ADMIN_DEVICE_ID = 'admin-device'
  const DOWNGRADED_DEVICE_ID = 'downgraded-device'
  const OIDC_ADMIN_DEVICE_ID = 'oidc-admin-device'
  const REAPPROVED_DEVICE_ID = 'reapproved-device'
  const ROTATED_THEN_REAPPROVED_ID = 'rotated-then-reapproved'
  const ROTATING_DEVICE_ID = 'rotating-device'

  const seededDevices: Array<[string, string, number?]> = [
    [DEVICE_ID, 'readonly'],
    [CONCURRENT_DEVICE_ID, 'readonly'],
    [REVOKED_DEVICE_ID, 'readonly'],
    [EXPIRED_DEVICE_ID, 'readonly', Math.floor(Date.now() / 1000) - 60],
    [READONLY_DEVICE_ID, 'readonly'],
    [DELETED_DEVICE_ID, 'readonly'],
    [KEPT_DEVICE_ID, 'readonly'],
    [UPDATED_DEVICE_ID, 'readonly'],
    [ADMIN_DEVICE_ID, 'admin'],
    [DOWNGRADED_DEVICE_ID, 'admin'],
    [OIDC_ADMIN_DEVICE_ID, 'admin'],
    [REAPPROVED_DEVICE_ID, 'readonly'],
    [ROTATED_THEN_REAPPROVED_ID, 'readonly'],
    [ROTATING_DEVICE_ID, 'readonly']
  ]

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
        users: [
          { username: ADMIN_USERNAME, type: 'admin' },
          { username: DEMOTED_ADMIN_USERNAME, type: 'admin' }
        ],
        devices: seededDevices.map(([clientId, permissions, tokenExpiry]) => ({
          clientId,
          permissions,
          config: {},
          description: clientId,
          requestedPermissions: '',
          tokenExpiry
        })),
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

  const strategy = () =>
    (
      server as unknown as {
        app: {
          securityStrategy: {
            allowConfigure: (req: unknown) => boolean
            getConfiguration: () => {
              devices?: Array<{ clientId: string; tokenVersion?: number }>
              oidc?: { issuer?: string }
            }
          }
        }
      }
    ).app.securityStrategy

  const adminHeaders = (username = ADMIN_USERNAME) => ({
    Cookie: `JAUTHENTICATION=${jwt.sign({ id: username }, SECRET_KEY)}`,
    'Content-Type': 'application/json'
  })

  const tokenHeaders = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  })

  const deviceToken = (clientId: string, expiresIn?: string) =>
    jwt.sign(
      { device: clientId },
      SECRET_KEY,
      expiresIn ? { expiresIn: expiresIn as jwt.SignOptions['expiresIn'] } : {}
    )

  const regenerate = async (clientId = DEVICE_ID): Promise<string> => {
    const result = await fetch(
      `${url}/skServer/security/devices/${clientId}/token`,
      { method: 'POST', headers: adminHeaders() }
    )
    expect(result.status).to.equal(200)
    return (await result.json()).token
  }

  const loginStatus = async (token: string): Promise<string> => {
    const result = await fetch(`${url}/skServer/loginStatus`, {
      headers: tokenHeaders(token)
    })
    return (await result.json()).status
  }

  const requestAccess = async (clientId: string): Promise<string> => {
    const requested = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, description: 'asks for access' })
    })
    expect(requested.status).to.equal(202)
    return (await requested.json()).href
  }

  const decide = (clientId: string, status: 'approved' | 'denied') =>
    fetch(`${url}/skServer/security/access/requests/${clientId}/${status}`, {
      method: 'PUT',
      headers: adminHeaders(),
      body: JSON.stringify({ permissions: 'readonly', expiration: '1y' })
    })

  const requestAndApprove = async (clientId: string): Promise<string> => {
    const href = await requestAccess(clientId)
    expect((await decide(clientId, 'approved')).status).to.equal(200)
    return (await (await fetch(`${url}${href}`)).json()).accessRequest.token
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

  const adminWriteQueued = () => nextCall(strategy(), 'allowConfigure')

  // Holds the next save of security.json until release runs.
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

  // Runs a regeneration whose save waits until `during` has settled, then
  // returns the token it issued.
  async function regenerateAround(
    during: () => Promise<void>,
    clientId = DEVICE_ID
  ) {
    const { held, release } = holdNextSave()
    try {
      const rotated = regenerate(clientId)
      await held
      await during()
      release()
      return await rotated
    } finally {
      release()
    }
  }

  function openStream(token?: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(
        `${url.replace('http', 'ws')}/signalk/v1/stream?subscribe=none`,
        token ? { headers: { Cookie: `JAUTHENTICATION=${token}` } } : {}
      )
      socket.once('message', () => resolve(socket))
      socket.once('error', reject)
    })
  }

  function closedWithin(socket: WebSocket, ms = SOCKET_CLOSE_WAIT_MS) {
    return new Promise<boolean>((resolve) => {
      socket.once('close', () => resolve(true))
      setTimeout(() => resolve(false), ms)
    })
  }

  const stored = async (pathName: string) =>
    fetch(`${url}/signalk/v1/api/vessels/self/test/${pathName}/value`, {
      headers: adminHeaders()
    })

  const write = (socket: WebSocket, pathName: string, value: number) =>
    socket.send(
      JSON.stringify({
        context: 'vessels.self',
        updates: [{ values: [{ path: `test.${pathName}`, value }] }]
      })
    )

  describe('rotation', function () {
    it('issues a new token that authenticates the device', async function () {
      const token = await regenerate()
      expect((jwt.decode(token) as { device: string }).device).to.equal(
        DEVICE_ID
      )
      expect(await loginStatus(token)).to.equal('loggedIn')
    })

    it('revokes earlier tokens', async function () {
      const original = deviceToken(REVOKED_DEVICE_ID)
      expect(await loginStatus(original)).to.equal('loggedIn')
      const first = await regenerate(REVOKED_DEVICE_ID)
      const second = await regenerate(REVOKED_DEVICE_ID)

      expect(await loginStatus(original)).to.equal('notLoggedIn')
      expect(await loginStatus(first)).to.equal('notLoggedIn')
      expect(await loginStatus(second)).to.equal('loggedIn')
    })

    it('issues distinct versions to concurrent rotations', async function () {
      const tokens = await Promise.all([
        regenerate(CONCURRENT_DEVICE_ID),
        regenerate(CONCURRENT_DEVICE_ID)
      ])
      const versions = tokens.map(
        (token) => (jwt.decode(token) as { ver: number }).ver
      )
      expect(versions[0]).to.not.equal(versions[1])
      expect(
        (await Promise.all(tokens.map(loginStatus))).filter(
          (status) => status === 'loggedIn'
        )
      ).to.have.length(1)
    })

    it('reports an expired device as expired', async function () {
      const result = await fetch(
        `${url}/skServer/security/devices/${EXPIRED_DEVICE_ID}/token`,
        { method: 'POST', headers: adminHeaders() }
      )
      expect(result.status).to.equal(409)
      expect((await result.json()).error).to.include('expired')
    })

    it('returns 404 for a device that does not exist', async function () {
      const result = await fetch(
        `${url}/skServer/security/devices/no-such-device/token`,
        { method: 'POST', headers: adminHeaders() }
      )
      expect(result.status).to.equal(404)
    })

    it('refuses a requester that is not an admin', async function () {
      const result = await fetch(
        `${url}/skServer/security/devices/${DEVICE_ID}/token`,
        {
          method: 'POST',
          headers: tokenHeaders(deviceToken(READONLY_DEVICE_ID))
        }
      )
      expect(result.status).to.equal(401)
    })
  })

  describe('approval of a device again', function () {
    it('revokes the tokens it had, rotated ones too', async function () {
      const original = deviceToken(ROTATED_THEN_REAPPROVED_ID)
      const rotated = await regenerate(ROTATED_THEN_REAPPROVED_ID)
      const reapproved = await requestAndApprove(ROTATED_THEN_REAPPROVED_ID)

      expect(await loginStatus(original)).to.equal('notLoggedIn')
      expect(await loginStatus(rotated)).to.equal('notLoggedIn')
      expect(await loginStatus(reapproved)).to.equal('loggedIn')
    })

    it('keeps the tokens of a deleted device revoked', async function () {
      const clientId = 'deleted-then-approved'
      const approved = await requestAndApprove(clientId)
      const deleted = await fetch(
        `${url}/skServer/security/devices/${clientId}`,
        { method: 'DELETE', headers: adminHeaders() }
      )
      expect(deleted.status).to.equal(200)
      const reapproved = await requestAndApprove(clientId)

      expect(await loginStatus(approved)).to.equal('notLoggedIn')
      expect(await loginStatus(reapproved)).to.equal('loggedIn')
    })

    it('answers a device that asks again on its socket before closing its old sockets', async function () {
      const clientId = 'asks-again-on-socket'
      const approved = await requestAndApprove(clientId)
      const asking = await openStream(approved)
      const other = await openStream(approved)
      try {
        const otherClosed = closedWithin(other)
        const replies: Array<{
          state?: string
          accessRequest?: { token?: string }
        }> = []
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
        const pending = new Promise((resolve) =>
          asking.once('message', resolve)
        )
        asking.send(
          JSON.stringify({
            requestId: 'again',
            accessRequest: { clientId, description: 'asks again' }
          })
        )
        await pending
        expect((await decide(clientId, 'approved')).status).to.equal(200)
        await completed

        const reply = replies.find((r) => r.state === 'COMPLETED')
        expect(reply?.accessRequest?.token).to.be.a('string')
        expect(await otherClosed).to.equal(true)
        expect(asking.readyState).to.equal(WebSocket.OPEN)
      } finally {
        asking.close()
        other.close()
      }
    })
  })

  describe('open sockets', function () {
    async function readwriteSocket(expiresIn?: string) {
      const clientId = `socket-${Math.random().toString(36).slice(2)}`
      await requestAccess(clientId)
      const approval = await fetch(
        `${url}/skServer/security/access/requests/${clientId}/approved`,
        {
          method: 'PUT',
          headers: adminHeaders(),
          body: JSON.stringify({
            permissions: 'readwrite',
            expiration: expiresIn ?? '1y'
          })
        }
      )
      expect(approval.status).to.equal(200)
      const device = strategy()
        .getConfiguration()
        .devices?.find((d) => d.clientId === clientId)
      const token = jwt.sign(
        { device: clientId, ver: device?.tokenVersion },
        SECRET_KEY,
        { expiresIn: (expiresIn ?? '1h') as jwt.SignOptions['expiresIn'] }
      )
      return { clientId, socket: await openStream(token) }
    }

    it('closes the sockets of a device whose token is rotated', async function () {
      const { clientId, socket } = await readwriteSocket()
      try {
        const closed = closedWithin(socket)
        await regenerate(clientId)
        expect(await closed).to.equal(true)
      } finally {
        socket.close()
      }
    })

    it('closes the sockets of a deleted device', async function () {
      const { clientId, socket } = await readwriteSocket()
      try {
        const closed = closedWithin(socket)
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
      const { socket } = await readwriteSocket()
      const now = Date.now
      try {
        write(socket, 'expiringWriter', 1)
        // The first write is checked against a token that is still valid.
        while ((await (await stored('expiringWriter')).json()) !== 1) {
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
        const closed = closedWithin(socket)
        Date.now = () => now() + TOKEN_EXPIRED_MS
        write(socket, 'expiringWriter', 2)
        expect(await closed).to.equal(true)
      } finally {
        Date.now = now
        socket.close()
      }
      expect(await (await stored('expiringWriter')).json()).to.equal(1)
    })

    it('refuses the first write on a socket whose token has expired', async function () {
      const { socket } = await readwriteSocket()
      const now = Date.now
      try {
        const closed = closedWithin(socket)
        Date.now = () => now() + TOKEN_EXPIRED_MS
        write(socket, 'firstWrite', 1)
        expect(await closed).to.equal(true)
      } finally {
        Date.now = now
        socket.close()
      }
      expect((await stored('firstWrite')).status).to.equal(404)
    })

    it('refuses a write on a socket whose token expired within the check interval', async function () {
      const { socket } = await readwriteSocket('2s')
      try {
        await new Promise((resolve) =>
          setTimeout(resolve, SHORT_TOKEN_EXPIRED_MS)
        )
        const closed = closedWithin(socket)
        write(socket, 'shortLived', 1)
        expect(await closed).to.equal(true)
      } finally {
        socket.close()
      }
      expect((await stored('shortLived')).status).to.equal(404)
    })
  })

  describe('queued writes of the security config', function () {
    it('keeps a rotation in force while an admin updates a device', async function () {
      let updated: Promise<Response> | undefined
      const rotated = await regenerateAround(async () => {
        const updateQueued = adminWriteQueued()
        updated = fetch(
          `${url}/skServer/security/devices/${UPDATED_DEVICE_ID}`,
          {
            method: 'PUT',
            headers: adminHeaders(),
            body: JSON.stringify({
              permissions: 'readonly',
              description: 'updated during a rotation'
            })
          }
        )
        await updateQueued
      })
      expect((await updated!).status).to.equal(200)

      expect(await loginStatus(rotated)).to.equal('loggedIn')
    })

    it('keeps a rotation in force while a user with a password is added', async function () {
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

    it('keeps a device deleted while another device is approved', async function () {
      const deletedToken = deviceToken(DELETED_DEVICE_ID)
      expect(await loginStatus(deletedToken)).to.equal('loggedIn')
      const clientId = 'approved-during-deletion'
      await requestAccess(clientId)
      const { held, release } = holdNextSave()
      try {
        const deleted = fetch(
          `${url}/skServer/security/devices/${DELETED_DEVICE_ID}`,
          { method: 'DELETE', headers: adminHeaders() }
        )
        await held
        const approvalQueued = adminWriteQueued()
        const approved = decide(clientId, 'approved')
        await approvalQueued
        release()
        expect((await deleted).status).to.equal(200)
        expect((await approved).status).to.equal(200)
      } finally {
        release()
      }

      expect(await loginStatus(deletedToken)).to.equal('notLoggedIn')
    })

    it('keeps an approval saved while the OIDC settings are saved', async function () {
      const clientId = 'approved-during-oidc-save'
      await requestAccess(clientId)
      const { held, release } = holdNextSave()
      try {
        const approval = decide(clientId, 'approved')
        await held
        const oidcQueued = adminWriteQueued()
        const oidcSaved = fetch(`${url}/skServer/security/oidc`, {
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

    it('refuses an approval by an admin device rotated while the approval waited', async function () {
      const clientId = 'approved-by-rotated-admin'
      const href = await requestAccess(clientId)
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
            headers: tokenHeaders(deviceToken(ADMIN_DEVICE_ID)),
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

    it('refuses a write by an admin device downgraded while the write waited', async function () {
      let downgrade: Promise<Response> | undefined
      let staleWrite: Promise<Response> | undefined
      await regenerateAround(async () => {
        const downgradeQueued = adminWriteQueued()
        downgrade = fetch(
          `${url}/skServer/security/devices/${DOWNGRADED_DEVICE_ID}`,
          {
            method: 'PUT',
            headers: adminHeaders(),
            body: JSON.stringify({ permissions: 'readonly' })
          }
        )
        await downgradeQueued
        const writeQueued = adminWriteQueued()
        staleWrite = fetch(
          `${url}/skServer/security/devices/${KEPT_DEVICE_ID}`,
          {
            method: 'PUT',
            headers: tokenHeaders(deviceToken(DOWNGRADED_DEVICE_ID)),
            body: JSON.stringify({ permissions: 'admin' })
          }
        )
        await writeQueued
      })
      expect((await downgrade!).status).to.equal(200)

      expect((await staleWrite!).status).to.equal(401)
      expect(
        (
          strategy()
            .getConfiguration()
            .devices?.find((d) => d.clientId === KEPT_DEVICE_ID) as
            { permissions?: string } | undefined
        )?.permissions
      ).to.equal('readonly')
    })

    it('refuses a write by an admin user demoted while the write waited', async function () {
      let demotion: Promise<Response> | undefined
      let staleWrite: Promise<Response> | undefined
      await regenerateAround(async () => {
        const demotionQueued = adminWriteQueued()
        demotion = fetch(
          `${url}/skServer/security/users/${DEMOTED_ADMIN_USERNAME}`,
          {
            method: 'PUT',
            headers: adminHeaders(),
            body: JSON.stringify({ type: 'readonly' })
          }
        )
        await demotionQueued
        const writeQueued = adminWriteQueued()
        staleWrite = fetch(
          `${url}/skServer/security/devices/${KEPT_DEVICE_ID}`,
          {
            method: 'PUT',
            headers: adminHeaders(DEMOTED_ADMIN_USERNAME),
            body: JSON.stringify({ permissions: 'admin' })
          }
        )
        await writeQueued
      })
      expect((await demotion!).status).to.equal(200)

      expect((await staleWrite!).status).to.equal(401)
      expect(
        (
          strategy()
            .getConfiguration()
            .devices?.find((d) => d.clientId === KEPT_DEVICE_ID) as
            { permissions?: string } | undefined
        )?.permissions
      ).to.equal('readonly')
    })

    it('refuses OIDC settings from an admin device rotated while they waited', async function () {
      let rotatedAdmin: Promise<string> | undefined
      let saved: Promise<Response> | undefined
      const issuer = 'https://stale.example'
      await regenerateAround(async () => {
        const rotationQueued = adminWriteQueued()
        rotatedAdmin = regenerate(OIDC_ADMIN_DEVICE_ID)
        await rotationQueued
        const oidcQueued = adminWriteQueued()
        saved = fetch(`${url}/skServer/security/oidc`, {
          method: 'PUT',
          headers: tokenHeaders(deviceToken(OIDC_ADMIN_DEVICE_ID)),
          body: JSON.stringify({ enabled: false, issuer })
        })
        await oidcQueued
      })
      await rotatedAdmin

      expect((await saved!).status).to.equal(401)
      expect(strategy().getConfiguration().oidc?.issuer).to.not.equal(issuer)
    })

    it('keeps a device whose deletion could not be saved', async function () {
      const restore = failNextSave()
      try {
        const result = await fetch(
          `${url}/skServer/security/devices/${KEPT_DEVICE_ID}`,
          { method: 'DELETE', headers: adminHeaders() }
        )
        expect(result.status).to.equal(500)
      } finally {
        restore()
      }

      expect(await loginStatus(deviceToken(KEPT_DEVICE_ID))).to.equal(
        'loggedIn'
      )
    })

    it('keeps the tokens of a device whose approval could not be saved', async function () {
      const oldToken = deviceToken(REAPPROVED_DEVICE_ID)
      const href = await requestAccess(REAPPROVED_DEVICE_ID)
      const restore = failNextSave()
      try {
        expect(
          (await decide(REAPPROVED_DEVICE_ID, 'approved')).status
        ).to.equal(500)
      } finally {
        restore()
      }

      expect(await loginStatus(oldToken)).to.equal('loggedIn')
      expect((await (await fetch(`${url}${href}`)).json()).state).to.equal(
        'PENDING'
      )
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
      const ask = (socket: WebSocket, clientId: string) => {
        const replies: Array<{
          state?: string
          accessRequest?: { token?: string }
        }> = []
        socket.on('message', (data) =>
          replies.push(JSON.parse(data.toString()))
        )
        const pending = new Promise((resolve) =>
          socket.once('message', resolve)
        )
        socket.send(
          JSON.stringify({
            requestId: 'reused-request-id',
            accessRequest: { clientId, description: 'reuses a request ID' }
          })
        )
        return { replies, pending }
      }
      const first = await openStream()
      const second = await openStream()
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

    it('keeps the current token working while its rotation is saved', async function () {
      const current = deviceToken(ROTATING_DEVICE_ID)
      let duringSave: string | undefined
      const rotated = await regenerateAround(async () => {
        duringSave = await loginStatus(current)
      }, ROTATING_DEVICE_ID)

      expect(duringSave).to.equal('loggedIn')
      expect(await loginStatus(current)).to.equal('notLoggedIn')
      expect(await loginStatus(rotated)).to.equal('loggedIn')
    })

    it('refuses a decision on a request that was replaced while it waited', async function () {
      const clientId = 'replaced-while-decided'
      await requestAccess(clientId)
      let decision: Promise<Response> | undefined
      await regenerateAround(async () => {
        const queued = adminWriteQueued()
        decision = decide(clientId, 'approved')
        await queued
        const reviewed = findRequest(
          (r) => r.state === 'PENDING' && r.accessIdentifier === clientId
        )
        await updateRequest(reviewed!.requestId, 'COMPLETED', {
          statusCode: 400
        })
        await requestAccess(clientId)
      })

      expect((await decision!).status).to.equal(409)
      expect(
        findRequest(
          (r) => r.state === 'PENDING' && r.accessIdentifier === clientId
        )
      ).to.not.equal(undefined)
      expect(
        strategy()
          .getConfiguration()
          .devices?.some((d) => d.clientId === clientId)
      ).to.equal(false)
    })

    it('keeps a client secret saved while an OIDC update without one waited', async function () {
      const issuer = 'https://secret-race.example.com'
      const settings = (clientSecret: string) =>
        fetch(`${url}/skServer/security/oidc`, {
          method: 'PUT',
          headers: adminHeaders(),
          body: JSON.stringify({
            enabled: false,
            issuer,
            clientId: 'freeboard',
            clientSecret
          })
        })
      expect((await settings('first-secret')).status).to.equal(200)

      let withSecret: Promise<Response> | undefined
      let withoutSecret: Promise<Response> | undefined
      await regenerateAround(async () => {
        const firstQueued = adminWriteQueued()
        withSecret = settings('second-secret')
        await firstQueued
        const secondQueued = adminWriteQueued()
        withoutSecret = settings('')
        await secondQueued
      })
      expect((await withSecret!).status).to.equal(200)
      expect((await withoutSecret!).status).to.equal(200)

      const saved = JSON.parse(
        fs.readFileSync(path.join(configDir!, 'security.json'), 'utf8')
      )
      expect(saved.oidc.clientSecret).to.equal('second-secret')
      expect(
        (
          strategy().getConfiguration().oidc as
            { clientSecret?: string } | undefined
        )?.clientSecret
      ).to.equal('second-secret')
    })

    it('answers a device and closes its old sockets when its new token expired before the reply', async function () {
      const clientId = 'expires-before-reply'
      const approved = await requestAndApprove(clientId)
      const asking = await openStream(approved)
      const other = await openStream(approved)
      try {
        const otherClosed = closedWithin(other, SHORT_TOKEN_EXPIRED_MS + 2000)
        const completed = new Promise<{ accessRequest?: { token?: string } }>(
          (resolve) => {
            asking.on('message', (data) => {
              const reply = JSON.parse(data.toString())
              if (reply.state === 'COMPLETED') {
                resolve(reply)
              }
            })
          }
        )
        const pending = new Promise((resolve) =>
          asking.once('message', resolve)
        )
        asking.send(
          JSON.stringify({
            requestId: 'expires-again',
            accessRequest: { clientId, description: 'asks again' }
          })
        )
        await pending
        const { held, release } = holdNextSave()
        let approval: Promise<Response> | undefined
        try {
          approval = fetch(
            `${url}/skServer/security/access/requests/${clientId}/approved`,
            {
              method: 'PUT',
              headers: adminHeaders(),
              body: JSON.stringify({
                permissions: 'readonly',
                expiration: '1s'
              })
            }
          )
          await held
          await new Promise((resolve) =>
            setTimeout(resolve, SHORT_TOKEN_EXPIRED_MS)
          )
        } finally {
          release()
        }

        expect((await approval!).status).to.equal(200)
        expect((await completed).accessRequest?.token).to.be.a('string')
        expect(await otherClosed).to.equal(true)
      } finally {
        asking.close()
        other.close()
      }
    })

    it('keeps OIDC settings without a secret that a save queued before them supplies', async function () {
      const oidc = (body: Record<string, unknown>) =>
        fetch(`${url}/skServer/security/oidc`, {
          method: 'PUT',
          headers: adminHeaders(),
          body: JSON.stringify(body)
        })
      const config = await fetch(`${url}/skServer/security/config`, {
        method: 'PUT',
        headers: adminHeaders(),
        body: JSON.stringify({
          allowDeviceAccessRequests: true,
          allow_readonly: true,
          expiration: '1h'
        })
      })
      expect(config.status).to.equal(200)
      const issuer = 'https://first-secret.example.com'

      let withSecret: Promise<Response> | undefined
      let withoutSecret: Promise<Response> | undefined
      await regenerateAround(async () => {
        const firstQueued = adminWriteQueued()
        withSecret = oidc({
          enabled: false,
          issuer,
          clientId: 'freeboard',
          clientSecret: 'first-secret'
        })
        await firstQueued
        const secondQueued = adminWriteQueued()
        withoutSecret = oidc({
          enabled: true,
          issuer,
          clientId: 'kip',
          clientSecret: '',
          redirectUri: 'https://boat.example.com/signalk/v1/auth/oidc/callback'
        })
        await secondQueued
      })
      expect((await withSecret!).status).to.equal(200)
      expect((await withoutSecret!).status).to.equal(200)

      const saved = JSON.parse(
        fs.readFileSync(path.join(configDir!, 'security.json'), 'utf8')
      )
      expect(saved.oidc.clientId).to.equal('kip')
      expect(saved.oidc.clientSecret).to.equal('first-secret')
      expect(
        (await oidc({ enabled: false, issuer, clientSecret: '' })).status
      ).to.equal(200)
    })

    it('refuses OIDC settings whose kept client secret was removed while they waited', async function () {
      const oidc = (body: Record<string, unknown>) =>
        fetch(`${url}/skServer/security/oidc`, {
          method: 'PUT',
          headers: adminHeaders(),
          body: JSON.stringify(body)
        })
      const issuer = 'https://kept-secret.example.com'
      expect(
        (
          await oidc({
            enabled: false,
            issuer,
            clientId: 'freeboard',
            clientSecret: 'kept-secret'
          })
        ).status
      ).to.equal(200)

      let withoutOidc: Promise<Response> | undefined
      let enabling: Promise<Response> | undefined
      await regenerateAround(async () => {
        const configQueued = adminWriteQueued()
        withoutOidc = fetch(`${url}/skServer/security/config`, {
          method: 'PUT',
          headers: adminHeaders(),
          body: JSON.stringify({
            allowDeviceAccessRequests: true,
            allow_readonly: true,
            expiration: '1h'
          })
        })
        await configQueued
        const oidcQueued = adminWriteQueued()
        enabling = oidc({
          enabled: true,
          issuer,
          clientId: 'freeboard',
          clientSecret: '',
          redirectUri: 'https://boat.example.com/signalk/v1/auth/oidc/callback'
        })
        await oidcQueued
      })
      expect((await withoutOidc!).status).to.equal(200)

      expect((await enabling!).status).to.equal(400)
      const saved = JSON.parse(
        fs.readFileSync(path.join(configDir!, 'security.json'), 'utf8')
      )
      expect(saved.oidc?.enabled).to.not.equal(true)
    })
  })
})

describe('Device access approval by the ADMINUSER account', function () {
  this.timeout(SERVER_START_TIMEOUT)

  const SECRET_KEY = 'adminuser-approval-secret'
  const ENV_ADMIN = 'env-admin'
  let url: string
  let server: { stop: () => Promise<void> } | undefined
  let configDir: string | undefined
  let adminUser: string | undefined

  before(async function () {
    adminUser = process.env.ADMINUSER
    process.env.ADMINUSER = `${ENV_ADMIN}:not-in-the-file`
    const port = await freeport()
    url = `http://localhost:${port}`
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-adminuser-'))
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
        users: [],
        devices: [],
        allowDeviceAccessRequests: true,
        allow_readonly: true
      })
    )
    server = await startServerFromConfigP(configDir)
  })

  after(async function () {
    if (adminUser === undefined) {
      delete process.env.ADMINUSER
    } else {
      process.env.ADMINUSER = adminUser
    }
    try {
      await server?.stop()
    } finally {
      if (configDir !== undefined) {
        await rimraf(configDir)
      }
    }
  })

  it('approves a device although the account is not in security.json', async function () {
    const clientId = 'adminuser-approved-device'
    const requested = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, description: 'asks for access' })
    })
    expect(requested.status).to.equal(202)
    const { href } = await requested.json()

    const approved = await fetch(
      `${url}/skServer/security/access/requests/${clientId}/approved`,
      {
        method: 'PUT',
        headers: {
          Cookie: `JAUTHENTICATION=${jwt.sign({ id: ENV_ADMIN }, SECRET_KEY)}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ permissions: 'readonly', expiration: '1y' })
      }
    )
    expect(approved.status).to.equal(200)
    const reply = await (await fetch(`${url}${href}`)).json()
    expect(reply.accessRequest.permission).to.equal('APPROVED')
    expect(reply.accessRequest.token).to.be.a('string')
  })
})
