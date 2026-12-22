import { expect } from 'chai'
import { Value } from '@sinclair/typebox/value'
import { typebox } from '@signalk/server-api'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP } from './servertestutilities'

describe('Discovery document at /signalk', function () {
  this.timeout(SERVER_START_TIMEOUT)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any
  let port: number

  before(async function () {
    port = await freeport()
    server = await startServerP(port)
  })

  after(async function () {
    await server.stop()
  })

  it('lists the v2 REST API next to v1', async function () {
    const res = await fetch(`http://localhost:${port}/signalk`)
    const discovery = await res.json()
    expect(Value.Check(typebox.DiscoveryDataSchema, discovery)).to.equal(true)
    const { endpoints } = discovery

    expect(endpoints.v1['signalk-http']).to.equal(
      `http://localhost:${port}/signalk/v1/api/`
    )
    expect(endpoints.v2).to.deep.equal({
      version: endpoints.v1.version,
      'signalk-http': `http://localhost:${port}/signalk/v2/api/`
    })
  })
})
