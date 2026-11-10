import { strict as assert } from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { ServerAPI } from '@signalk/server-api'
import { freeport } from './ts-servertestutilities'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Server = require('../dist/')

function createConfigDir(prefix: string, pluginName: string) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name: 'signalk-server-config',
      version: '0.0.1',
      dependencies: { [pluginName]: '*' }
    })
  )
  return directory
}

describe('Dynamic webapp plugin integration', () => {
  it('lists multiple apps in both APIs and removes registrations on stop and failed start', async () => {
    const original = process.env.SIGNALK_NODE_CONFIG_DIR
    const directory = createConfigDir('sk-plugin-webapps-', 'testplugin')
    fs.mkdirSync(path.join(directory, 'node_modules'))
    fs.symlinkSync(
      path.join(__dirname, 'plugin-test-config/node_modules/testplugin'),
      path.join(directory, 'node_modules/testplugin')
    )
    fs.mkdirSync(path.join(directory, 'plugin-config-data'))
    fs.writeFileSync(
      path.join(directory, 'plugin-config-data/testplugin.json'),
      JSON.stringify({ enabled: true, configuration: {} })
    )
    process.env.SIGNALK_NODE_CONFIG_DIR = directory
    const port = await freeport()
    const server = new Server({
      config: {
        appPath: directory,
        settings: {
          port,
          mdns: false,
          interfaces: {
            mfd_webapp: false,
            tcp: false,
            'nmea-tcp': false,
            'n2k-discovery': false
          }
        }
      }
    })
    try {
      await server.start()
      const plugin = server.app.plugins.find(
        (entry: { id: string }) => entry.id === 'testplugin'
      ) as { app: ServerAPI; start: () => void }
      assert.ok(plugin)
      const names = async (endpoint: string): Promise<string[]> => {
        const entries = (await fetch(
          `http://127.0.0.1:${port}${endpoint}`
        ).then((response) => response.json())) as Array<{ name: string }>
        return entries.map((entry) => entry.name)
      }
      const installed = await names('/skServer/webapps')
      const first = plugin.app.registerWebapp('first', {
        displayName: 'First',
        appIcon: 'icon.png'
      })
      const second = plugin.app.registerWebapp('second', {
        displayName: 'Second'
      })
      for (const endpoint of ['/skServer/webapps', '/signalk/v1/apps/list']) {
        const list = await names(endpoint)
        assert.ok(list.includes(first.slice(1, -1)))
        assert.ok(list.includes(second.slice(1, -1)))
      }
      const originalRegister = plugin.app.registerWebapp
      const configure = async (enabled: boolean) => {
        const response = await fetch(
          `http://127.0.0.1:${port}/plugins/testplugin/config`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled, configuration: {} })
          }
        )
        assert.equal(response.status, 200)
      }
      await configure(false)
      assert.deepEqual(await names('/skServer/webapps'), installed)
      assert.throws(
        () => plugin.app.registerWebapp('late', { displayName: 'Late' }),
        /active plugin lifecycle/
      )
      plugin.start = () => {
        plugin.app.registerWebapp('failed', { displayName: 'Failed' })
        throw new Error('Intentional start failure')
      }
      await configure(true)
      assert.deepEqual(await names('/skServer/webapps'), installed)
      assert.throws(
        () => plugin.app.registerWebapp('late', { displayName: 'Late' }),
        /active plugin lifecycle/
      )
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let oldCallback = Promise.resolve()
      plugin.start = () => {
        plugin.app.registerWebapp('restarted', { displayName: 'Restarted' })
        oldCallback = gate.then(() => {
          assert.throws(
            () => plugin.app.registerWebapp('late', { displayName: 'Late' }),
            /active plugin lifecycle/
          )
          plugin.app.unregisterWebapp('restarted')
        })
      }
      await configure(true)
      assert.ok(
        (await names('/skServer/webapps')).includes(
          'plugins/testplugin/webapps/restarted'
        )
      )
      const previousRegister = plugin.app.registerWebapp
      const previousUnregister = plugin.app.unregisterWebapp
      plugin.start = () => {
        plugin.app.registerWebapp('restarted', { displayName: 'Current' })
      }
      await configure(true)
      assert.throws(
        () => originalRegister('late', { displayName: 'Late' }),
        /active plugin lifecycle/
      )
      assert.throws(
        () => previousRegister('late', { displayName: 'Late' }),
        /active plugin lifecycle/
      )
      previousUnregister('restarted')
      release()
      await oldCallback
      for (const endpoint of ['/skServer/webapps', '/signalk/v1/apps/list']) {
        assert.deepEqual(await names(endpoint), [
          ...installed,
          'plugins/testplugin/webapps/restarted'
        ])
      }
      await server.stop()
      assert.throws(
        () => plugin.app.registerWebapp('late', { displayName: 'Late' }),
        /active plugin lifecycle/
      )
      assert.ok(
        !server.app.webapps.some((entry: { name: string }) =>
          entry.name.startsWith('plugins/testplugin/webapps/')
        )
      )
    } finally {
      await server.stop()
      if (original === undefined) delete process.env.SIGNALK_NODE_CONFIG_DIR
      else process.env.SIGNALK_NODE_CONFIG_DIR = original
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  for (const withWebapp of [false, true]) {
    it(`serves dynamic routes ${withWebapp ? 'alongside a static webapp' : 'without a default webapp'}`, async () => {
      const original = process.env.SIGNALK_NODE_CONFIG_DIR
      const packageName = 'dynamic-webapp-test'
      const directory = createConfigDir('sk-webapp-routing-', packageName)
      const packageDirectory = path.join(directory, 'node_modules', packageName)
      const publicDirectory = path.join(packageDirectory, 'public')
      fs.mkdirSync(path.join(publicDirectory, 'webapps/battery'), {
        recursive: true
      })
      fs.writeFileSync(path.join(publicDirectory, 'index.html'), 'default page')
      fs.writeFileSync(
        path.join(publicDirectory, 'webapps/battery/index.html'),
        'static page'
      )
      fs.writeFileSync(
        path.join(publicDirectory, 'webapps/battery/icon.txt'),
        'static icon'
      )
      fs.writeFileSync(
        path.join(packageDirectory, 'package.json'),
        JSON.stringify({
          name: packageName,
          version: '1.0.0',
          main: path.join(__dirname, 'fixtures/plugin-webapps.ts'),
          keywords: [
            'signalk-node-server-plugin',
            ...(withWebapp ? ['signalk-webapp'] : [])
          ]
        })
      )
      fs.mkdirSync(path.join(directory, 'plugin-config-data'))
      fs.writeFileSync(
        path.join(directory, 'plugin-config-data', `${packageName}.json`),
        JSON.stringify({ enabled: true, configuration: {} })
      )
      process.env.SIGNALK_NODE_CONFIG_DIR = directory
      const port = await freeport()
      const server = new Server({
        config: {
          appPath: directory,
          settings: {
            port,
            mdns: false,
            interfaces: {
              mfd_webapp: false,
              tcp: false,
              'nmea-tcp': false,
              'n2k-discovery': false
            }
          }
        }
      })
      const base = `http://127.0.0.1:${port}`
      const expectBody = async (url: string, status: number, body?: string) => {
        const response = await fetch(base + url)
        assert.equal(response.status, status, url)
        if (body !== undefined) assert.equal(await response.text(), body, url)
      }
      try {
        await server.start()
        const dynamicName = `plugins/${packageName}/webapps/battery`
        for (const endpoint of ['/skServer/webapps', '/signalk/v1/apps/list']) {
          const response = await fetch(base + endpoint)
          assert.equal(response.status, 200)
          const entries = (await response.json()) as Array<{ name: string }>
          assert.ok(entries.some((entry) => entry.name === dynamicName))
          assert.ok(
            entries.some(
              (entry) =>
                entry.name === `plugins/${packageName}/webapps/unserved`
            )
          )
          assert.equal(
            entries.some((entry) => entry.name === packageName),
            withWebapp
          )
        }
        await expectBody(`/${dynamicName}/`, 200, 'plugin page')
        await expectBody(`/${dynamicName}/icon.txt`, 200, 'plugin icon')
        await expectBody(`/plugins/${packageName}/webapps/unserved/`, 404)
        await expectBody(
          `/${packageName}/`,
          withWebapp ? 200 : 404,
          withWebapp ? 'default page' : undefined
        )
        await expectBody(
          `/${packageName}/webapps/battery/`,
          withWebapp ? 200 : 404,
          withWebapp ? 'static page' : undefined
        )
        await expectBody(
          `/${packageName}/webapps/battery/icon.txt`,
          withWebapp ? 200 : 404,
          withWebapp ? 'static icon' : undefined
        )
      } finally {
        await server.stop()
        if (original === undefined) delete process.env.SIGNALK_NODE_CONFIG_DIR
        else process.env.SIGNALK_NODE_CONFIG_DIR = original
        fs.rmSync(directory, { recursive: true, force: true })
      }
    })
  }
})
