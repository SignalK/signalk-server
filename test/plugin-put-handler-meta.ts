import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { freeport } from './ts-servertestutilities'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startServerP } = require('./servertestutilities')

const SHARED_PATH = 'test.put.shared'
const OWN_PATH = 'test.put.own'
const SELF = 'vessels.self'
const OTHER_VESSEL = 'vessels.urn:mrn:imo:mmsi:230099999'

// The [context, path] pairs each plugin registers PUT handlers for. Two
// plugins serve SHARED_PATH on the own vessel, one serves OWN_PATH there,
// and one serves OWN_PATH on another vessel. Metadata is kept per path
// for every context, so all of them mark the same paths.
const PLUGINS: Record<string, [string, string][]> = {
  putplugina: [
    [SELF, SHARED_PATH],
    [SELF, OWN_PATH]
  ],
  putpluginb: [[SELF, SHARED_PATH]],
  putpluginother: [[OTHER_VESSEL, OWN_PATH]]
}

function seedConfigDir(configDir: string) {
  fs.writeFileSync(
    path.join(configDir, 'package.json'),
    JSON.stringify({
      name: 'signalk-server-config',
      version: '0.0.1',
      dependencies: Object.fromEntries(
        Object.keys(PLUGINS).map((id) => [id, '^1.0.0'])
      )
    })
  )
  const pluginConfigDir = path.join(configDir, 'plugin-config-data')
  fs.mkdirSync(pluginConfigDir, { recursive: true })
  for (const [id, handlers] of Object.entries(PLUGINS)) {
    const moduleDir = path.join(configDir, 'node_modules', id)
    fs.mkdirSync(moduleDir, { recursive: true })
    fs.writeFileSync(
      path.join(moduleDir, 'package.json'),
      JSON.stringify({
        name: id,
        version: '1.0.0',
        keywords: ['signalk-node-server-plugin'],
        main: 'index.js'
      })
    )
    fs.writeFileSync(
      path.join(moduleDir, 'index.js'),
      `module.exports = function (app) {
  return {
    id: '${id}',
    name: '${id}',
    start: function () {
      for (const [context, p] of ${JSON.stringify(handlers)}) {
        app.registerPutHandler(context, p, function () {
          return { state: 'COMPLETED', statusCode: 200 }
        })
      }
    },
    stop: function () {},
    schema: function () { return {} }
  }
}
`
    )
    fs.writeFileSync(
      path.join(pluginConfigDir, `${id}.json`),
      JSON.stringify({ enabled: true, configuration: {} })
    )
  }
}

// The configuration POST answers before the plugin has stopped or started.
const POLL_INTERVAL_MS = 50
const POLL_ATTEMPTS = 100

describe('supportsPut metadata of plugin PUT handlers', function () {
  let configDir: string
  let host: string
  let server: { stop: () => Promise<void> } | undefined

  before(async function () {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-put-meta-'))
    seedConfigDir(configDir)
    const port = await freeport()
    host = 'http://localhost:' + port
    server = await startServerP(
      port,
      false,
      { settings: { interfaces: { plugins: true } } },
      undefined,
      configDir
    )
  })

  after(async function () {
    if (server) await server.stop()
    if (configDir) fs.rmSync(configDir, { recursive: true, force: true })
  })

  function pathUrl(skPath: string, context = SELF): string {
    return `${host}/signalk/v1/api/${context.replace(/\./g, '/')}/${skPath.replace(/\./g, '/')}`
  }

  async function poll(done: () => Promise<boolean>, what: string) {
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
      if (await done()) return
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error(what)
  }

  async function supportsPut(skPath: string): Promise<unknown> {
    const res = await fetch(`${pathUrl(skPath)}/meta`)
    return res.ok ? (await res.json()).supportsPut : undefined
  }

  function waitForSupportsPut(skPath: string, expected: boolean) {
    return poll(
      async () => (await supportsPut(skPath)) === expected,
      `supportsPut of ${skPath} did not become ${expected}`
    )
  }

  async function putStatus(skPath: string, context = SELF): Promise<number> {
    const res = await fetch(pathUrl(skPath, context), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 1 })
    })
    return res.status
  }

  async function setEnabled(id: string, enabled: boolean) {
    const res = await fetch(`${host}/skServer/plugins/${id}/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled, configuration: {} })
    })
    expect(res.status).to.equal(200)
  }

  it('marks the paths a plugin registers PUT handlers for', async () => {
    await waitForSupportsPut(SHARED_PATH, true)
    await waitForSupportsPut(OWN_PATH, true)
  })

  it('keeps supportsPut when a handler for another vessel stops', async () => {
    await setEnabled('putpluginother', false)
    await poll(
      async () => (await putStatus(OWN_PATH, OTHER_VESSEL)) === 405,
      'the handler for the other vessel did not stop'
    )
    expect(await supportsPut(OWN_PATH)).to.equal(true)
  })

  it('withdraws supportsPut when the plugin serving the path stops', async () => {
    await setEnabled('putplugina', false)
    await waitForSupportsPut(OWN_PATH, false)
    expect(await putStatus(OWN_PATH)).to.equal(405)
  })

  it('keeps supportsPut while another plugin still serves the path', async () => {
    expect(await supportsPut(SHARED_PATH)).to.equal(true)
    expect(await putStatus(SHARED_PATH)).to.equal(200)

    await setEnabled('putpluginb', false)
    await waitForSupportsPut(SHARED_PATH, false)
  })

  it('marks the path again when the plugin starts again', async () => {
    await setEnabled('putplugina', true)
    await waitForSupportsPut(OWN_PATH, true)
    await waitForSupportsPut(SHARED_PATH, true)
  })
})
