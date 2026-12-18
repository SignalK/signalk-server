import { expect } from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { startServerP } from './servertestutilities'
import { freeport } from './ts-servertestutilities'

const PLUGIN = 'permissionstestplugin'

describe('Saved plugin configuration file mode', function () {
  let directory: string
  let server: Awaited<ReturnType<typeof startServerP>> | undefined
  let port: number
  let configFile: string

  beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-perm-test-'))
    const pluginDir = path.join(directory, 'node_modules', PLUGIN)
    fs.mkdirSync(pluginDir, { recursive: true })
    fs.mkdirSync(path.join(directory, 'plugin-config-data'))
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        name: 'signalk-test-config',
        version: '1.0.0',
        dependencies: { [PLUGIN]: '1.0.0' }
      })
    )
    fs.writeFileSync(
      path.join(pluginDir, 'package.json'),
      JSON.stringify({
        name: PLUGIN,
        version: '1.0.0',
        keywords: ['signalk-node-server-plugin'],
        main: 'index.js'
      })
    )
    fs.writeFileSync(
      path.join(pluginDir, 'index.js'),
      `module.exports = () => ({
      id: '${PLUGIN}', name: '${PLUGIN}',
      start() {}, stop() {}, schema() { return {} }
    })`
    )
    configFile = path.join(directory, 'plugin-config-data', `${PLUGIN}.json`)
    fs.writeFileSync(
      configFile,
      JSON.stringify({ enabled: true, configuration: {} }),
      { mode: 0o644 }
    )
    port = await freeport()
    server = await startServerP(
      port,
      false,
      { settings: { interfaces: { plugins: true } } },
      undefined,
      directory
    )
  })

  afterEach(async () => {
    if (server) await server.stop()
    server = undefined
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it('is readable by the owner only after the configuration is saved', async () => {
    const response = await fetch(
      `http://127.0.0.1:${port}/skServer/plugins/${PLUGIN}/config`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          configuration: { token: 'secret' }
        })
      }
    )
    await response.text()
    expect(response.status).to.equal(200)
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).to.deep.include({
      configuration: { token: 'secret' }
    })
    expect(fs.statSync(configFile).mode & 0o777).to.equal(0o600)
  })
})
