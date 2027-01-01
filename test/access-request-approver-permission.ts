import chai from 'chai'
import WebSocket from 'ws'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP, getAdminToken } from './servertestutilities'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(chai as any).Should()

describe('Device access request approval over WebSocket', function () {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any
  let port: number
  let url: string
  let adminToken: string

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    port = await freeport()
    url = `http://0.0.0.0:${port}`
    server = await startServerP(
      port,
      true,
      {},
      { allowDeviceAccessRequests: true }
    )
    adminToken = await getAdminToken(server)
  })

  after(async function () {
    await server.stop()
  })

  const requestAccess = (message: object) =>
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(
        `ws://0.0.0.0:${port}/signalk/v1/stream?subscribe=none`
      )
      ws.on('message', (msg) => {
        const data = JSON.parse(msg.toString())
        if (data.requestId) {
          ws.close()
          resolve()
        } else if (data.name && data.version) {
          ws.send(JSON.stringify(message))
        }
      })
      ws.on('error', reject)
    })

  const approve = (clientId: string, permissions: string) =>
    fetch(`${url}/skServer/security/access/requests/${clientId}/approved`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `JAUTHENTICATION=${adminToken}`
      },
      body: JSON.stringify({ expiration: '1y', permissions })
    })

  const device = async (clientId: string) => {
    const result = await fetch(`${url}/skServer/security/devices`, {
      headers: { Cookie: `JAUTHENTICATION=${adminToken}` }
    })
    result.status.should.equal(200)
    const devices = (await result.json()) as {
      clientId: string
      permissions: string
    }[]
    return devices.find((d) => d.clientId === clientId)
  }

  const notificationState = async (request: string) => {
    const result = await fetch(
      `${url}/signalk/v1/api/vessels/self/notifications/security/accessRequest/${request.replace('.', '/')}`,
      { headers: { Cookie: `JAUTHENTICATION=${adminToken}` } }
    )
    result.status.should.equal(200)
    return ((await result.json()) as { value: { state: string } }).value.state
  }

  it('grants the permission the approver chose when the device named another', async function () {
    await requestAccess({
      accessRequest: {
        clientId: 'ws-device-named',
        description: 'Named a permission',
        permissions: 'admin'
      }
    })
    ;(await approve('ws-device-named', 'readonly')).status.should.equal(200)
    ;(await device('ws-device-named'))!.permissions.should.equal('readonly')
  })

  it('grants the permission the approver chose when the message has a top-level requestedPermissions', async function () {
    await requestAccess({
      accessRequest: {
        clientId: 'ws-device-extra-field',
        description: 'Sent an extra field',
        permissions: 'admin'
      },
      requestedPermissions: true
    })
    ;(await approve('ws-device-extra-field', 'readonly')).status.should.equal(
      200
    )
    ;(await device('ws-device-extra-field'))!.permissions.should.equal(
      'readonly'
    )
  })

  it('refuses an approval without a valid permission and leaves the request waiting', async function () {
    await requestAccess({
      accessRequest: {
        clientId: 'ws-device-invalid',
        description: 'Approved with nothing valid',
        permissions: 'admin'
      },
      requestedPermissions: true
    })
    const before = await notificationState('admin.ws-device-invalid')
    ;(await approve('ws-device-invalid', 'bogus')).status.should.not.equal(200)
    chai.expect(await device('ws-device-invalid')).to.equal(undefined)
    ;(await notificationState('admin.ws-device-invalid')).should.equal(before)
    before.should.not.equal('normal')
  })
})
