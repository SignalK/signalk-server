import assert from 'node:assert/strict'
import { WsPromiser } from './servertestutilities'
import { startServer, SERVER_START_TIMEOUT } from './ts-servertestutilities'

describe('Fixed-period WebSocket readings', function () {
  this.timeout(SERVER_START_TIMEOUT)

  it('repeats a single sensor update through the running server', async () => {
    const app = await startServer({ disableSchemaMetaDeltas: true })
    const ws = new WsPromiser(
      app.host.replace('http:', 'ws:') +
        '/signalk/v1/stream?subscribe=none&metaDeltas=none'
    )
    try {
      await ws.nthMessage(1)
      await ws.send({
        context: 'vessels.self',
        subscribe: [
          { path: 'environment.wind.speedTrue', policy: 'fixed', period: 100 }
        ]
      })
      await app.sendDelta('environment.wind.speedTrue', 4)
      const first = JSON.parse(await ws.nthMessage(2))
      const second = JSON.parse(await ws.nthMessage(3))
      const third = JSON.parse(await ws.nthMessage(4))
      assert.deepEqual(first.updates[0].values, [
        { path: 'environment.wind.speedTrue', value: 4 }
      ])
      assert.ok(first.updates[0].timestamp)
      assert.deepEqual(second, first)
      assert.deepEqual(third, first)
    } finally {
      ws.close()
      await app.server.stop()
    }
  })
})
