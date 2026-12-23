import { expect } from 'chai'
import WebSocket from 'ws'
import { startServer } from '../../ts-servertestutilities'
import { fakeProvider, type FakeProvider } from './helpers/fakeProvider'

const PROVIDER_ID = 'alerts-server-test-provider'
const BUNDLED_PROVIDER_ID = 'alerts-provider'
const EVENT_TIMEOUT_MS = 5000

/**
 * The ALERTSPROVIDER event a client connecting now receives: the server
 * replays its last event of each type on connect.
 */
function replayedProviderEvent(
  host: string
): Promise<{ provider: string | null }> {
  const url =
    host.replace(/^http/, 'ws').replace(/\/$/, '') +
    '/signalk/v1/stream?serverevents=all&subscribe=none&sendCachedValues=false'
  const ws = new WebSocket(url)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.close()
      reject(new Error('no ALERTSPROVIDER event'))
    }, EVENT_TIMEOUT_MS)
    ws.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    ws.on('message', (raw) => {
      const message = JSON.parse(raw.toString())
      if (message.type === 'ALERTSPROVIDER') {
        clearTimeout(timer)
        ws.close()
        resolve(message.data)
      }
    })
  })
}

/**
 * The alerts routes in a running server: mounted, announced, and reached
 * through the real router and body parser. Route behaviour is covered
 * without a server in routes.test.ts.
 */
describe('alerts API in a running server', () => {
  let stop: () => Promise<unknown>
  let host: string
  let get: (path: string) => Promise<Response>
  let getFeatures: () => Promise<Response>
  let post: (path: string, body: object) => Promise<Response>
  let registry: {
    register(pluginId: string, provider: FakeProvider): void
    unregister(pluginId: string): void
  }

  before(async function () {
    const server = await startServer()
    // The bundled provider is enabled by default and registers once its
    // store opens, which would take the slot these tests manage themselves.
    await server.server.app.stopPlugin(BUNDLED_PROVIDER_ID)
    stop = () => server.stop()
    host = server.host
    get = server.get
    // Feature discovery sits outside the /api prefix the other helpers use.
    getFeatures = () =>
      fetch(server.host.replace(/\/$/, '') + '/signalk/v2/features')
    post = server.post
    registry = server.server.app.alertsApiRegistry
  })

  after(async function () {
    await stop()
  })

  it('announces itself among the server features', async () => {
    const features = await (await getFeatures()).json()

    expect(features.apis).to.include('alerts')
  })

  describe('without a provider', () => {
    it('reports status naming no provider', async () => {
      const reply = await get('/alerts/status')

      expect(reply.status).to.equal(200)
      expect(await reply.json()).to.deep.equal({
        provider: null,
        droppedWhileUnavailable: 0
      })
    })

    it('tells a connecting client that no plugin provides alerts', async () => {
      expect(await replayedProviderEvent(host)).to.deep.equal({
        provider: null
      })
    })

    it('answers 503 to the other routes', async () => {
      const reply = await get('/alerts')

      expect(reply.status).to.equal(503)
      expect((await reply.json()).message).to.include('alerts provider')
    })
  })

  describe('with a provider', () => {
    let provider: FakeProvider

    before(() => {
      provider = fakeProvider()
      registry.register(PROVIDER_ID, provider)
    })

    after(() => {
      registry.unregister(PROVIDER_ID)
    })

    it('tells a client connecting later which plugin provides alerts', async () => {
      expect(await replayedProviderEvent(host)).to.deep.equal({
        provider: PROVIDER_ID
      })
    })

    it('hands a JSON body to the provider', async () => {
      const reply = await post('/alerts', {
        path: 'steering.rudderStuck',
        priority: 'warning',
        message: 'Rudder not responding'
      })

      expect(reply.status).to.equal(201)
      expect(provider.callsTo('raise').at(-1)?.args[0]).to.include({
        path: 'steering.rudderStuck',
        message: 'Rudder not responding'
      })
    })

    it('passes repeated query parameters as a list', async () => {
      await get('/alerts?state=acknowledged&state=unacknowledged')

      expect(provider.callsTo('list').at(-1)?.args[0]).to.deep.equal({
        state: ['acknowledged', 'unacknowledged']
      })
    })

    it('serves the static routes rather than reading them as an alert id', async () => {
      // Express matches in registration order, so /history reaching the :id
      // handler is a real hazard and only a real router can show it.
      const history = await (await get('/alerts/history')).json()
      const status = await (await get('/alerts/status')).json()

      expect(history).to.have.property('entries')
      expect(status.provider).to.equal(PROVIDER_ID)
      expect(provider.callsTo('get')).to.have.lengthOf(0)
    })
  })
})
