import chai from 'chai'
import { updateRequest } from '../dist/requestResponse'
import { startServerP } from './servertestutilities'
import { freeport } from './ts-servertestutilities'

chai.should()

interface ServerInstance {
  stop: () => Promise<void>
}

describe('Request status', () => {
  let server: ServerInstance
  let url: string

  before(async function () {
    const port = await freeport()
    url = `http://0.0.0.0:${port}`
    server = await startServerP(
      port,
      true,
      {},
      { allowDeviceAccessRequests: true }
    )
  })

  after(async function () {
    await server.stop()
  })

  it('answers 404 for a request it does not know', async function () {
    const res = await fetch(
      `${url}/signalk/v1/requests/00000000-0000-0000-0000-000000000000`
    )
    res.status.should.equal(404)
  })

  it('answers 500 for a known request whose reply cannot be sent', async function () {
    const created = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'request-status-test',
        description: 'Request status test',
        permissions: 'readonly'
      })
    })
    created.status.should.equal(202)
    const { requestId, href } = await created.json()
    const circular: Record<string, unknown> = {}
    circular.self = circular
    await updateRequest(requestId, null, { data: circular })

    const res = await fetch(`${url}${href}`)
    res.status.should.equal(500)
  })
})
