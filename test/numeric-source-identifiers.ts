import { expect } from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Delta, Path, SourceRef, hasValues } from '@signalk/server-api'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerFromConfigP, WsPromiser } from './servertestutilities'

const VALUE_PATH = 'communication.meshtastic.nodeNum' as Path
const NODE_ID = 2996810856

interface TestServer {
  app: { handleMessage(provider: string, delta: Partial<Delta>): void }
  stop(): Promise<void>
}

describe('Numeric source identifiers', function () {
  this.timeout(SERVER_START_TIMEOUT)
  let server: TestServer | undefined
  let dir: string
  let host: string
  let previousConfigDir: string | undefined
  let previousDisableUpdates: string | undefined

  before(async () => {
    previousConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR
    previousDisableUpdates = process.env.SIGNALK_DISABLE_SERVER_UPDATES
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-source-id-'))
    const port = await freeport()
    host = `ws://127.0.0.1:${port}`
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({
        port,
        interfaces: { plugins: false },
        mdns: false,
        pipedProviders: []
      })
    )
    server = await startServerFromConfigP(dir)
  })

  after(async () => {
    await server?.stop()
    delete require.cache[path.join(dir, 'settings.json')]
    fs.rmSync(dir, { recursive: true, force: true })
    if (previousConfigDir === undefined)
      delete process.env.SIGNALK_NODE_CONFIG_DIR
    else process.env.SIGNALK_NODE_CONFIG_DIR = previousConfigDir
    if (previousDisableUpdates === undefined)
      delete process.env.SIGNALK_DISABLE_SERVER_UPDATES
    else process.env.SIGNALK_DISABLE_SERVER_UPDATES = previousDisableUpdates
  })

  for (const policy of ['preferred', 'all']) {
    for (const src of [NODE_ID, 0, '035', undefined]) {
      it(`preserves source identity for ${String(src)} on the ${policy} stream`, async () => {
        const ws = new WsPromiser(
          `${host}/signalk/v1/stream?subscribe=self&sourcePolicy=${policy}&metaDeltas=none&sendCachedValues=false`
        )
        try {
          await ws.nthMessage(1)
          const source = {
            label: 'signalk-meshtastic',
            ...(src === undefined ? {} : { src })
          }
          server!.app.handleMessage('signalk-meshtastic', {
            updates: [
              {
                source,
                ...(src === NODE_ID
                  ? { $source: 'signalk-meshtastic.2996810856' as SourceRef }
                  : {}),
                values: [{ path: VALUE_PATH, value: NODE_ID }]
              }
            ]
          })
          const delta = JSON.parse(await ws.nthMessage(2)) as Delta
          const update = delta.updates.find(
            (u) => hasValues(u) && u.values.some((v) => v.path === VALUE_PATH)
          )
          expect(
            update,
            'data update reached the WebSocket client'
          ).not.to.equal(undefined)
          expect(update!.source.src).to.equal(
            src === undefined ? undefined : String(src)
          )
          expect(update!.$source).to.equal(
            `signalk-meshtastic.${src === undefined ? 'XX' : src}`
          )
          expect(update!.source.label).to.equal('signalk-meshtastic')
          expect(hasValues(update!) && update!.values).to.deep.equal([
            { path: VALUE_PATH, value: NODE_ID }
          ])
        } finally {
          ws.close()
        }
      })
    }
  }
})
