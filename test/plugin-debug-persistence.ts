import { expect } from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import debug from 'debug'
import { startServerP } from './servertestutilities'
import { freeport } from './ts-servertestutilities'

const PLUGIN = 'debugtestplugin'

describe('Saved plugin debug selection', () => {
  let directory: string
  let server: Awaited<ReturnType<typeof startServerP>> | undefined
  let port: number
  const previousDebug = process.env.DEBUG

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-debug-test-'))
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
      id: '${PLUGIN}', name: '${PLUGIN}', starts: 0,
      start(config, restart) { this.starts++; this.restartWith = restart },
      stop() {}, schema() { return {} }
    })`
    )
  })

  afterEach(async () => {
    if (server) await server.stop()
    server = undefined
    fs.rmSync(directory, { recursive: true, force: true })
    if (previousDebug === undefined) {
      debug.disable()
      delete process.env.DEBUG
    } else debug.enable(previousDebug)
  })

  async function start(enableDebug: boolean, saved?: string) {
    fs.writeFileSync(
      path.join(directory, 'plugin-config-data', `${PLUGIN}.json`),
      JSON.stringify({ enabled: true, enableDebug, configuration: {} })
    )
    if (saved !== undefined)
      fs.writeFileSync(path.join(directory, 'debug'), saved)
    port = await freeport()
    server = await startServerP(
      port,
      false,
      { settings: { interfaces: { plugins: true } } },
      undefined,
      directory
    )
  }

  it('keeps a remembered selection when plugin config has debugging off', async () => {
    await start(false, PLUGIN)
    expect(server.app.logging.getDebugSettings().debugEnabled).to.equal(PLUGIN)
    expect(fs.readFileSync(path.join(directory, 'debug'), 'utf8')).to.equal(
      PLUGIN
    )
  })

  it('keeps a remembered exclusion when plugin config has debugging on', async () => {
    await start(true, 'other-plugin')
    expect(server.app.logging.getDebugSettings().debugEnabled).to.equal(
      'other-plugin'
    )
    expect(fs.readFileSync(path.join(directory, 'debug'), 'utf8')).to.equal(
      'other-plugin'
    )
  })

  it('keeps the current selection when a plugin restarts itself', async () => {
    await start(false, PLUGIN)
    const plugin = server.app.plugins.find(
      (p: { id: string }) => p.id === PLUGIN
    )
    const starts = plugin.starts
    plugin.restartWith({})
    for (
      let attempt = 0;
      attempt < 100 && plugin.starts === starts;
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(plugin.starts).to.equal(starts + 1)
    expect(server.app.logging.getDebugSettings().debugEnabled).to.equal(PLUGIN)
    expect(fs.readFileSync(path.join(directory, 'debug'), 'utf8')).to.equal(
      PLUGIN
    )
  })

  it('uses plugin configuration when there is no remembered selection', async () => {
    await start(true)
    expect(
      server.app.logging.getDebugSettings().debugEnabled.split(',')
    ).to.include(PLUGIN)
  })

  it('still applies an explicit plugin configuration change', async () => {
    await start(true, `${PLUGIN},other-plugin`)
    const response = await fetch(
      `http://127.0.0.1:${port}/skServer/plugins/${PLUGIN}/config`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabled: true,
          enableDebug: false,
          configuration: {}
        })
      }
    )
    await response.text()
    expect(response.status).to.equal(200)
    for (let attempt = 0; attempt < 100; attempt++) {
      if (
        !server.app.logging
          .getDebugSettings()
          .debugEnabled.split(',')
          .includes(PLUGIN)
      )
        break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(server.app.logging.getDebugSettings().debugEnabled).to.equal(
      'other-plugin'
    )
    expect(fs.readFileSync(path.join(directory, 'debug'), 'utf8')).to.equal(
      'other-plugin'
    )
  })
})
