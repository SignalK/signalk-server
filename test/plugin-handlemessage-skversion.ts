import assert from 'assert'
import path from 'path'
import { freeport } from './ts-servertestutilities'
import { Delta, Path, SKVersion } from '@signalk/server-api'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Server = require('../dist/')

interface PluginWithApp {
  id: string
  app: {
    handleMessage: (
      id: string,
      delta: Partial<Delta>,
      skVersion?: SKVersion
    ) => void
  }
}

const delta = (pathName: string): Partial<Delta> => ({
  updates: [
    {
      values: [{ path: pathName as Path, value: 42 }]
    }
  ]
})

describe('Plugin handleMessage', () => {
  it('forwards skVersion so v2 deltas stay out of the v1 model', async () => {
    process.env.SIGNALK_NODE_CONFIG_DIR = path.join(
      __dirname,
      'plugin-test-config'
    )
    const port = await freeport()
    const server = new Server({ config: { settings: { port } } })
    await server.start()
    try {
      const plugin: PluginWithApp = server.app.plugins.find(
        (p: PluginWithApp) => p.id === 'testplugin'
      )
      assert(plugin, 'testplugin should be loaded')

      const emitted: string[] = []
      server.app.signalk.on('delta', (d: Delta) => {
        for (const u of d.updates ?? []) {
          for (const v of ('values' in u ? u.values : []) ?? []) {
            emitted.push(v.path)
          }
        }
      })

      plugin.app.handleMessage(
        plugin.id,
        delta('navigation.v2only'),
        SKVersion.v2
      )
      plugin.app.handleMessage(plugin.id, delta('navigation.v1default'))

      const self = server.app.signalk.self
      assert.equal(self.navigation?.v2only, undefined)
      assert.equal(self.navigation?.v1default?.value, 42)
      assert(emitted.includes('navigation.v2only'), 'v2 delta is emitted')
    } finally {
      await server.stop()
    }
  })
})
