import { expect } from 'chai'
import WebSocket from 'ws'
import { startServerP } from './servertestutilities'
import { freeport } from './ts-servertestutilities'

const RADAR_SPOKES = '/signalk/v2/api/vessels/self/radars/test-radar/spokes'

describe('Binary stream WebSocket compression', function () {
  for (const wsCompression of [false, true]) {
    it(`is ${wsCompression ? 'on' : 'off'} when wsCompression is ${wsCompression}`, async function () {
      const port = await freeport()
      const server = await startServerP(port, false, {
        settings: { wsCompression }
      })
      try {
        const ws = new WebSocket(`ws://0.0.0.0:${port}${RADAR_SPOKES}`)
        await new Promise((resolve, reject) => {
          ws.on('open', resolve)
          ws.on('error', reject)
        })
        expect(ws.extensions).to.equal(
          wsCompression ? 'permessage-deflate' : ''
        )
        ws.close()
      } finally {
        await server.stop()
      }
    })
  }
})
