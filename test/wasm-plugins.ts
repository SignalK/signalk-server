/**
 * WASM Plugin Tests
 *
 * Tests that WASM plugins:
 * 1. Can be compiled from source (when SDK is available)
 * 2. Are discovered and loaded by the server
 * 3. Appear in the plugins API endpoint
 * 4. Can be enabled and started
 * 5. Get their persistent VFS as WASI preopen when enabled at boot
 *
 * Note: These tests require the example plugin to be pre-built.
 * Run from repo root: npm run build:all (which includes WASM examples)
 */

import { expect } from 'chai'
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import type { EventEmitter } from 'events'
import { freeport } from './ts-servertestutilities'
import {
  startServerP,
  serverTestConfigDirectory,
  getReadOnlyToken,
  getWriteToken,
  getAdminToken
} from './servertestutilities'
import type { PluginRoutePermission, SecurityStrategy } from '../src/security'
import {
  getWasmPlugin,
  handleWasmPluginCrash,
  reloadWasmPlugin,
  unloadWasmPlugin
} from '../dist/wasm/loader'
import { getWasmRuntime } from '../dist/wasm/wasm-runtime'
import { socketManager } from '../dist/wasm/bindings/socket-manager'
import { createEnvImports } from '../src/wasm/bindings/env-imports'
import { registerActionHandler } from '../src/put'
import express from 'express'
import net, { AddressInfo } from 'net'
import {
  BufferAbiExports,
  BufferAbiFunction,
  callBufferAbi,
  MAX_BUFFER_ABI_RESPONSE_BYTES,
  METADATA_BUFFER_BYTES,
  RESPONSE_BUFFER_BYTES
} from '../src/wasm/utils/buffer-abi'
import { setupPluginSpecificRoutes } from '../src/wasm/loader/plugin-routes'
import { WasmPlugin } from '../src/wasm/loader/types'
import { WasmCapabilities, WasmPluginInstance } from '../src/wasm/types'
import { wasmPlugins } from '../src/wasm/loader/plugin-registry'
import { stopWasmPlugin } from '../src/wasm/loader/plugin-lifecycle'
import { tcpSocketManager } from '../src/wasm/bindings/socket-manager'

interface PluginInfo {
  id: string
  packageName: string
  name: string
  version: string
  description: string
  type: string
  data: {
    enabled: boolean
  }
}

interface ServerInstance {
  stop: () => Promise<void>
  app: {
    handleMessage: (providerId: string, delta: object) => void
    config: {
      configPath: string
      settings: {
        port: number
      }
    }
    signalk: EventEmitter
    pluginsMap: Record<string, { instance: { vfsRoot: string } | null }>
  }
}

const wasmServerConfig = {
  settings: {
    interfaces: {
      plugins: true,
      wasm: true
    }
  }
}

const INSTANCE_POLL_ATTEMPTS = 40
const INSTANCE_POLL_INTERVAL_MS = 50

/**
 * Plugin registration finishes after the server has started, so wait for
 * the plugin's WASM instance to appear in pluginsMap before asserting on it.
 */
async function waitForPluginInstance(
  pluginsMap: ServerInstance['app']['pluginsMap'],
  pluginId: string
) {
  for (
    let i = 0;
    i < INSTANCE_POLL_ATTEMPTS && !pluginsMap[pluginId]?.instance;
    i++
  ) {
    await new Promise((r) => setTimeout(r, INSTANCE_POLL_INTERVAL_MS))
  }
  return pluginsMap[pluginId]?.instance
}

// Use the same config directory as startServerP to ensure plugins are discovered
const testConfigDirectory = serverTestConfigDirectory

const examplePluginDir = path.join(
  __dirname,
  '..',
  'examples',
  'wasm-plugins',
  'example-hello-assemblyscript'
)

const wasmPath = path.join(examplePluginDir, 'plugin.wasm')

const examplePluginId = '_signalk_example-hello-assemblyscript'

/**
 * Where the example plugin is linked so plugin discovery finds it;
 * startServerP points SIGNALK_NODE_CONFIG_DIR at serverTestConfigDirectory().
 */
function examplePluginLinkPath(): string {
  return path.join(
    testConfigDirectory(),
    'node_modules',
    '@signalk',
    'example-hello-assemblyscript'
  )
}

/**
 * Symlink the built example plugin into the test config's node_modules,
 * replacing any stale link. Requires the build test to have produced the
 * .wasm binary first.
 */
function linkExamplePlugin(): void {
  if (!fs.existsSync(wasmPath)) {
    throw new Error(
      'WASM file does not exist. Build verification test should have created it.'
    )
  }
  const pluginDest = examplePluginLinkPath()
  fs.mkdirSync(path.dirname(pluginDest), { recursive: true })
  if (fs.existsSync(pluginDest)) {
    fs.rmSync(pluginDest, { recursive: true, force: true })
  }
  fs.symlinkSync(examplePluginDir, pluginDest, 'dir')
}

/** Remove the example plugin link so later suites start from a clean config. */
function unlinkExamplePlugin(): void {
  const pluginDest = examplePluginLinkPath()
  if (fs.existsSync(pluginDest)) {
    fs.rmSync(pluginDest, { recursive: true, force: true })
  }
}

describe('WASM Plugins', function () {
  this.timeout(60000) // WASM compilation and loading can take time

  describe('Build verification', () => {
    it('builds example-hello-assemblyscript and produces plugin.wasm', function () {
      // Clean any existing build artifacts
      if (fs.existsSync(wasmPath)) {
        fs.unlinkSync(wasmPath)
      }

      // Install dependencies if needed
      const nodeModulesPath = path.join(examplePluginDir, 'node_modules')
      if (!fs.existsSync(nodeModulesPath)) {
        console.log('Installing dependencies for example plugin...')
        // The audit request can stall until npm's five-minute fetch
        // timeout, and the build does not need it.
        execSync('npm install --no-audit --no-fund', {
          cwd: examplePluginDir,
          stdio: 'inherit'
        })
      }

      // Build the plugin
      console.log('Building example WASM plugin...')
      execSync('npm run build', {
        cwd: examplePluginDir,
        stdio: 'inherit'
      })

      // Assert that plugin.wasm was created
      expect(fs.existsSync(wasmPath), 'plugin.wasm should exist').to.equal(true)

      const stats = fs.statSync(wasmPath)
      expect(stats.size).to.be.greaterThan(
        1000,
        'WASM file should be non-trivial size'
      )
    })

    after(function () {
      // Clean up transpiled files generated during build
      const pluginJsPath = path.join(examplePluginDir, 'plugin.js')
      const pluginDtsPath = path.join(examplePluginDir, 'plugin.d.ts')

      if (fs.existsSync(pluginJsPath)) {
        fs.unlinkSync(pluginJsPath)
      }
      if (fs.existsSync(pluginDtsPath)) {
        fs.unlinkSync(pluginDtsPath)
      }
    })
  })

  describe('Plugin loading', () => {
    let server: ServerInstance | null = null

    before(function () {
      linkExamplePlugin()
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
      unlinkExamplePlugin()
    })

    it('discovers and registers WASM plugin', async function () {
      const port = await freeport()

      server = await startServerP(port, false, wasmServerConfig)

      // Poll until WASM plugin appears in the plugins list
      let wasmPlugin: PluginInfo | undefined
      for (let i = 0; i < 40; i++) {
        const res = await fetch(`http://0.0.0.0:${port}/skServer/plugins`)
        const plugins: PluginInfo[] = await res.json()
        wasmPlugin = plugins.find(
          (p) =>
            p.id === '_signalk_example-hello-assemblyscript' ||
            p.packageName === '@signalk/example-hello-assemblyscript'
        )
        if (wasmPlugin) break
        await new Promise((r) => setTimeout(r, 50))
      }

      const response = await fetch(`http://0.0.0.0:${port}/skServer/plugins`)
      expect(response.status).to.equal(200)

      const plugins: PluginInfo[] = await response.json()
      wasmPlugin = plugins.find(
        (p) =>
          p.id === '_signalk_example-hello-assemblyscript' ||
          p.packageName === '@signalk/example-hello-assemblyscript'
      )

      expect(wasmPlugin, 'WASM plugin should be in plugins list').to.not.equal(
        undefined
      )
      expect(wasmPlugin!.type).to.equal(
        'wasm',
        'Plugin should be marked as WASM type'
      )
    })

    it('WASM plugin has correct metadata', async function () {
      // Use the server from the previous test
      const port = server!.app.config.settings.port

      const response = await fetch(`http://0.0.0.0:${port}/skServer/plugins`)
      const plugins: PluginInfo[] = await response.json()
      const wasmPlugin = plugins.find(
        (p) =>
          p.id === '_signalk_example-hello-assemblyscript' ||
          p.packageName === '@signalk/example-hello-assemblyscript'
      )

      expect(wasmPlugin).to.not.equal(undefined)
      expect(wasmPlugin!.name).to.be.a('string')
      expect(wasmPlugin!.version).to.equal('0.1.0')
      expect(wasmPlugin!.description).to.include('Hello World')
    })

    it('serves the files in its public directory without listing a webapp', async function () {
      const port = server!.app.config.settings.port

      const icon = await fetch(
        `http://0.0.0.0:${port}/@signalk/example-hello-assemblyscript/icon.svg`
      )
      expect(icon.status).to.equal(200)
      expect(icon.headers.get('content-type')).to.match(/^image\/svg\+xml/)
      expect(await icon.text()).to.include('<svg')

      const webapps: Array<{ name: string }> = await (
        await fetch(`http://0.0.0.0:${port}/skServer/webapps`)
      ).json()
      expect(webapps.map((w) => w.name)).to.not.include(
        '@signalk/example-hello-assemblyscript'
      )
    })

    it('WASM plugin can be enabled and started', async function () {
      const port = server!.app.config.settings.port
      const pluginId = '_signalk_example-hello-assemblyscript'

      // Enable and start the plugin via config endpoint
      const configResponse = await fetch(
        `http://0.0.0.0:${port}/skServer/plugins/${pluginId}/config`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: true,
            configuration: {
              message: 'Test message'
            }
          })
        }
      )
      expect(configResponse.status).to.equal(200)

      // Poll until plugin is enabled
      let wasmPlugin: PluginInfo | undefined
      for (let i = 0; i < 20; i++) {
        const res = await fetch(`http://0.0.0.0:${port}/skServer/plugins`)
        const plugins: PluginInfo[] = await res.json()
        wasmPlugin = plugins.find((p) => p.id === pluginId)
        if (wasmPlugin?.data?.enabled) break
        await new Promise((r) => setTimeout(r, 50))
      }

      expect(
        wasmPlugin,
        'Plugin should still exist after enabling'
      ).to.not.equal(undefined)
      expect(wasmPlugin!.data.enabled).to.equal(
        true,
        'Plugin should be enabled'
      )
    })

    it('WASM plugin enabled at boot gets its persistent VFS as preopen', async function () {
      const pluginId = '_signalk_example-hello-assemblyscript'
      const configDataPath = path.join(
        testConfigDirectory(),
        'plugin-config-data'
      )
      if (server) {
        await server.stop()
        server = null
      }
      fs.mkdirSync(configDataPath, { recursive: true })
      fs.writeFileSync(
        path.join(configDataPath, `${pluginId}.json`),
        JSON.stringify({ enabled: true, configuration: {} })
      )
      const restarted: ServerInstance = await startServerP(
        await freeport(),
        false,
        wasmServerConfig
      )
      server = restarted

      const instance = await waitForPluginInstance(
        restarted.app.pluginsMap,
        pluginId
      )
      const vfsRoot = path.join(
        restarted.app.config.configPath,
        'plugin-config-data',
        pluginId,
        'vfs'
      )
      expect(instance?.vfsRoot).to.equal(vfsRoot)
      expect(fs.existsSync(vfsRoot), 'VFS root should exist').to.equal(true)
    })
  })

  describe('Scoped package name', () => {
    const scopedPackageName = '@signalk-test/wasm-scoped-probe'
    const scopedPluginId = '_signalk-test_wasm-scoped-probe'
    const ascPath = path.join(__dirname, '..', 'node_modules', '.bin', 'asc')
    // Reads its config, saves a new one and opens a UDP socket on start,
    // reporting the outcome through sk_set_status
    const probeSource = `
import {
  readConfig,
  saveConfig,
  setStatus
} from '@signalk/assemblyscript-plugin-sdk/assembly'

@external("env", "sk_udp_create")
declare function sk_udp_create(socketType: i32): i32

export function plugin_name(): string {
  return 'Scoped probe'
}

export function plugin_schema(): string {
  return '{"type":"object","properties":{}}'
}

export function plugin_start(configPtr: usize, configLen: usize): i32 {
  // readConfig() decodes its whole fixed-size buffer, so cut the NUL padding
  const raw = readConfig()
  const end = raw.indexOf(String.fromCharCode(0))
  const config = end < 0 ? raw : raw.substring(0, end)
  const saved = saveConfig('{"greeting":"saved"}')
  const socket = sk_udp_create(0)
  setStatus('read:' + config + ' saved:' + saved.toString() + ' socket:' + (socket > 0 ? 'ok' : 'failed'))
  return 0
}

export function delta_handler(delta: string): void {}

export function plugin_stop(): i32 {
  return 0
}
`
    let server: ServerInstance | null = null
    let url: string

    function probeDir(): string {
      return path.join(testConfigDirectory(), 'node_modules', scopedPackageName)
    }

    function configFile(): string {
      return path.join(
        testConfigDirectory(),
        'plugin-config-data',
        `${scopedPluginId}.json`
      )
    }

    async function getProbe(): Promise<PluginInfo & { statusMessage: string }> {
      const response = await fetch(`${url}/skServer/plugins`)
      const plugins: (PluginInfo & { statusMessage: string })[] =
        await response.json()
      const probe = plugins.find((p) => p.id === scopedPluginId)
      expect(probe, 'scoped probe plugin should be registered').to.not.equal(
        undefined
      )
      return probe!
    }

    function postConfig(body: object): Promise<Response> {
      return fetch(`${url}/skServer/plugins/${scopedPluginId}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
    }

    function probeSockets(): number | undefined {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { socketManager } = require('../dist/wasm/bindings/socket-manager')
      return socketManager.getStats().socketsPerPlugin[scopedPluginId]
    }

    before(async function () {
      const dir = probeDir()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(path.join(dir, 'assembly'), { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: scopedPackageName,
          version: '0.0.1',
          keywords: ['signalk-wasm-plugin'],
          wasmManifest: 'plugin.wasm',
          wasmCapabilities: { rawSockets: true }
        })
      )
      fs.writeFileSync(path.join(dir, 'assembly', 'index.ts'), probeSource)
      execSync(
        `"${ascPath}" assembly/index.ts --outFile plugin.wasm --runtime incremental --exportRuntime`,
        { cwd: dir, stdio: 'inherit' }
      )
      fs.rmSync(configFile(), { force: true })

      const port = await freeport()
      url = `http://0.0.0.0:${port}`
      server = await startServerP(port, false, {
        settings: {
          interfaces: {
            plugins: true,
            wasm: true
          }
        }
      })
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
      fs.rmSync(path.dirname(probeDir()), { recursive: true, force: true })
      fs.rmSync(configFile(), { force: true })
    })

    it('keys status, config and sockets by the derived plugin id', async function () {
      const enableResponse = await postConfig({
        enabled: true,
        configuration: { greeting: 'hi' }
      })
      expect(enableResponse.status).to.equal(200)

      let probe = await getProbe()
      for (let i = 0; i < 40 && !probe.statusMessage; i++) {
        await new Promise((r) => setTimeout(r, 50))
        probe = await getProbe()
      }

      expect(probe.statusMessage).to.equal(
        'read:{"greeting":"hi"} saved:0 socket:ok'
      )
      const stored = JSON.parse(fs.readFileSync(configFile(), 'utf8'))
      expect(stored.configuration).to.deep.equal({ greeting: 'saved' })
      expect(probeSockets()).to.equal(1)

      const disableResponse = await postConfig({
        enabled: false,
        configuration: stored.configuration
      })
      expect(disableResponse.status).to.equal(200)
      expect(probeSockets()).to.equal(undefined)
    })
  })

  describe('Rebuilt binary', () => {
    const packageName = 'wasm-reload-probe'
    const ascPath = path.join(__dirname, '..', 'node_modules', '.bin', 'asc')
    let server: ServerInstance | null = null
    let url: string

    function probeDir(): string {
      return path.join(testConfigDirectory(), 'node_modules', packageName)
    }

    /**
     * Compile the probe as `build`: it reports `build <build>` as its status,
     * serves `build` at /api/build-<build> and handles PUT on probe.<build>,
     * reporting `put <build>` as its status when that handler runs
     */
    function buildProbe(
      build: string,
      schema = '{"type":"object","properties":{}}',
      endpoints = `[{"method":"GET","path":"/api/build-${build}","handler":"handle_${build}"}]`
    ): void {
      fs.writeFileSync(
        path.join(probeDir(), 'assembly', 'index.ts'),
        `
import { setStatus } from '@signalk/assemblyscript-plugin-sdk/assembly'

@external("env", "sk_register_put_handler")
declare function sk_register_put_handler(contextPtr: usize, contextLen: usize, pathPtr: usize, pathLen: usize): i32

export function plugin_name(): string {
  return 'Reload probe'
}

export function plugin_schema(): string {
  return '${schema}'
}

export function plugin_start(configPtr: usize, configLen: usize): i32 {
  setStatus('build ${build}')
  const context = String.UTF8.encode('vessels.self')
  const putPath = String.UTF8.encode('probe.${build}')
  sk_register_put_handler(changetype<usize>(context), context.byteLength, changetype<usize>(putPath), putPath.byteLength)
  return 0
}

export function handle_put_vessels_self_probe_${build}(value: string): string {
  setStatus('put ${build}')
  return '{"state":"COMPLETED","statusCode":200}'
}

export function http_endpoints(): string {
  return '${endpoints}'
}

export function handle_${build}(requestPtr: usize, requestLen: usize): string {
  return '{"statusCode":200,"body":"${build}"}'
}

export function delta_handler(delta: string): void {}

export function plugin_stop(): i32 {
  return 0
}
`
      )
      execSync(
        `"${ascPath}" assembly/index.ts --outFile plugin.wasm --runtime incremental --exportRuntime`,
        { cwd: probeDir(), stdio: 'inherit' }
      )
    }

    /** Enable or disable the probe through Plugin Config */
    function setEnabled(enabled: boolean): Promise<Response> {
      return fetch(`${url}/skServer/plugins/${packageName}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, configuration: {} })
      })
    }

    async function statusMessage(): Promise<string> {
      const response = await fetch(`${url}/skServer/plugins`)
      const plugins: (PluginInfo & { statusMessage: string })[] =
        await response.json()
      return plugins.find((p) => p.id === packageName)?.statusMessage ?? ''
    }

    /** Poll until the probe reports `expected`, returning the last status */
    async function waitForStatus(expected: string): Promise<string> {
      let status = await statusMessage()
      for (let i = 0; i < 40 && status !== expected; i++) {
        await new Promise((r) => setTimeout(r, 50))
        status = await statusMessage()
      }
      return status
    }

    before(async function () {
      const dir = probeDir()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(path.join(dir, 'assembly'), { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: packageName,
          version: '0.0.1',
          keywords: ['signalk-wasm-plugin'],
          wasmManifest: 'plugin.wasm',
          wasmCapabilities: { putHandlers: true }
        })
      )
      buildProbe('one')

      const port = await freeport()
      url = `http://0.0.0.0:${port}`
      server = await startServerP(port, false, {
        settings: {
          interfaces: {
            plugins: true,
            wasm: true
          }
        }
      })
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
      fs.rmSync(probeDir(), { recursive: true, force: true })
      fs.rmSync(
        path.join(
          testConfigDirectory(),
          'plugin-config-data',
          `${packageName}.json`
        ),
        { force: true }
      )
    })

    function getBuildEndpoint(build: string): Promise<Response> {
      return fetch(`${url}/plugins/${packageName}/api/build-${build}`)
    }

    async function putStatus(build: string): Promise<number> {
      const response = await fetch(
        `${url}/signalk/v1/api/vessels/self/probe/${build}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ value: 1 })
        }
      )
      return response.status
    }

    it('runs the rebuilt plugin.wasm after disable and enable', async function () {
      expect((await setEnabled(true)).status).to.equal(200)
      expect(await waitForStatus('build one')).to.equal('build one')
      const one = await getBuildEndpoint('one')
      expect(one.status).to.equal(200)
      expect(await one.text()).to.equal('one')
      await putStatus('one')
      expect(await waitForStatus('put one')).to.equal('put one')

      buildProbe('two')
      expect((await setEnabled(false)).status).to.equal(200)
      expect((await setEnabled(true)).status).to.equal(200)

      expect(await waitForStatus('build two')).to.equal('build two')
      const two = await getBuildEndpoint('two')
      expect(two.status).to.equal(200)
      expect(await two.text()).to.equal('two')
      expect((await getBuildEndpoint('one')).status).to.equal(404)
      await putStatus('two')
      expect(await waitForStatus('put two')).to.equal('put two')
      // 405: no PUT handler is registered for the path any more
      expect(await putStatus('one')).to.equal(405)
      expect(await statusMessage()).to.equal('put two')
      const metaOne = await fetch(
        `${url}/signalk/v1/api/vessels/self/probe/one/meta`
      )
      expect((await metaOne.json()).supportsPut).to.equal(false)
    })

    it('serves the endpoints of the binary a reload loads', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')

      buildProbe('five')
      await reloadWasmPlugin(server!.app, packageName)

      const five = await getBuildEndpoint('five')
      expect(five.status).to.equal(200)
      expect(await five.text()).to.equal('five')
      expect((await getBuildEndpoint('two')).status).to.equal(404)
    })

    /** Rebuild the probe as `build`, then disable and enable it */
    async function reload(
      build: string,
      ...args: [schema?: string, endpoints?: string]
    ): Promise<number> {
      buildProbe(build, ...args)
      expect((await setEnabled(false)).status).to.equal(200)
      return (await setEnabled(true)).status
    }

    /**
     * The failed enable leaves the plugin stopped with build two's instance,
     * whose endpoints stay closed until a start succeeds
     */
    async function expectBuildTwoKept(
      two: WasmPluginInstance | undefined
    ): Promise<void> {
      expect(getWasmPlugin(packageName)!.instance).to.equal(two)
      expect(getWasmPlugin(packageName)!.status).to.not.equal('running')
      expect((await getBuildEndpoint('two')).status).to.equal(404)
    }

    it('keeps the loaded binary when the rebuilt one cannot describe itself', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')
      const two = getWasmPlugin(packageName)!.instance

      expect(await reload('three', '{not json')).to.equal(500)

      await expectBuildTwoKept(two)
      expect((await getBuildEndpoint('three')).status).to.equal(404)
    })

    it('keeps the loaded binary when the rebuilt one declares malformed endpoints', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')
      const two = getWasmPlugin(packageName)!.instance

      expect(await reload('four', undefined, '[{not json')).to.equal(500)

      await expectBuildTwoKept(two)
      expect((await getBuildEndpoint('four')).status).to.equal(404)
    })

    it('reports a reload whose binary declares malformed endpoints', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')

      buildProbe('six', undefined, '[{not json')
      let failure: unknown
      await reloadWasmPlugin(server!.app, packageName).catch((error) => {
        failure = error
      })

      expect(String(failure)).to.contain('HTTP endpoints')
      expect((await getBuildEndpoint('two')).status).to.equal(404)
      expect((await getBuildEndpoint('six')).status).to.equal(404)

      buildProbe('seven')
      await reloadWasmPlugin(server!.app, packageName)
      expect(getWasmPlugin(packageName)?.status).to.equal('running')
      expect((await getBuildEndpoint('seven')).status).to.equal(200)
    })

    it('keeps one delta listener when a crashed plugin is restarted', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')
      const listeners = server!.app.signalk.listenerCount('delta')

      getWasmPlugin(packageName)!.status = 'crashed'
      await reloadWasmPlugin(server!.app, packageName)

      expect(getWasmPlugin(packageName)?.status).to.equal('running')
      expect(server!.app.signalk.listenerCount('delta')).to.equal(listeners)
    })

    it('closes the sockets of a crashed plugin before restarting it', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')
      const closedFor: string[] = []
      const closeAllForPlugin = socketManager.closeAllForPlugin
      socketManager.closeAllForPlugin = (pluginId: string) => {
        closedFor.push(pluginId)
        closeAllForPlugin.call(socketManager, pluginId)
      }
      try {
        getWasmPlugin(packageName)!.status = 'crashed'
        await reloadWasmPlugin(server!.app, packageName)
      } finally {
        socketManager.closeAllForPlugin = closeAllForPlugin
      }

      expect(closedFor).to.deep.equal([packageName])
    })

    it('drops the PUT handlers of a crashed plugin when it is restarted', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')
      expect(await putStatus('two')).to.equal(200)

      buildProbe('eight')
      getWasmPlugin(packageName)!.status = 'crashed'
      await reloadWasmPlugin(server!.app, packageName)

      expect((await getBuildEndpoint('eight')).status).to.equal(200)
      expect(await putStatus('two')).to.equal(405)
    })

    // Last in this block: the probe stays unloaded
    it('does not restart a crashed plugin after it was unloaded', async function () {
      expect(await reload('two')).to.equal(200)
      expect(await waitForStatus('build two')).to.equal('build two')
      const plugin = getWasmPlugin(packageName)!

      await handleWasmPluginCrash(server!.app, packageName, new Error('probe'))
      const backoff = plugin.restartBackoff
      await unloadWasmPlugin(server!.app, packageName)
      await new Promise((resolve) => setTimeout(resolve, backoff + 500))

      expect(plugin.status).to.equal('stopped')
      expect(plugin.statusMessage).to.equal('Unloaded')
    })
  })

  describe('Plugin whose start fails', () => {
    const packageName = 'wasm-start-failure-probe'
    const ascPath = path.join(__dirname, '..', 'node_modules', '.bin', 'asc')
    let server: ServerInstance | null = null
    let url: string

    function probeDir(): string {
      return path.join(testConfigDirectory(), 'node_modules', packageName)
    }

    /** Compile the probe, its start() returning `startResult` */
    function buildProbe(startResult: number): void {
      fs.writeFileSync(
        path.join(probeDir(), 'assembly', 'index.ts'),
        `
export function plugin_name(): string {
  return 'Start failure probe'
}

export function plugin_schema(): string {
  return '{"type":"object","properties":{}}'
}

export function plugin_start(configPtr: usize, configLen: usize): i32 {
  return ${startResult}
}

export function plugin_stop(): i32 {
  return 0
}

export function http_endpoints(): string {
  return '[{"method":"GET","path":"/api/ping","handler":"handle_ping"}]'
}

export function handle_ping(requestPtr: usize, requestLen: usize): string {
  return '{"statusCode":200,"body":"pong"}'
}
`
      )
      execSync(
        `"${ascPath}" assembly/index.ts --outFile plugin.wasm --runtime incremental --exportRuntime`,
        { cwd: probeDir(), stdio: 'inherit' }
      )
    }

    function setEnabled(enabled: boolean): Promise<Response> {
      return fetch(`${url}/skServer/plugins/${packageName}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, configuration: {} })
      })
    }

    before(async function () {
      const dir = probeDir()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(path.join(dir, 'assembly'), { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: packageName,
          version: '0.0.1',
          keywords: ['signalk-wasm-plugin'],
          wasmManifest: 'plugin.wasm'
        })
      )
      buildProbe(1)

      const port = await freeport()
      url = `http://0.0.0.0:${port}`
      server = await startServerP(port, false, wasmServerConfig)
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
      fs.rmSync(probeDir(), { recursive: true, force: true })
      fs.rmSync(
        path.join(
          testConfigDirectory(),
          'plugin-config-data',
          `${packageName}.json`
        ),
        { force: true }
      )
    })

    it('does not serve its endpoints', async function () {
      expect((await setEnabled(true)).status).to.equal(500)
      expect(getWasmPlugin(packageName)!.status).to.equal('error')

      const response = await fetch(`${url}/plugins/${packageName}/api/ping`)
      expect(response.status).to.equal(404)
    })

    it('serves them once a start succeeds', async function () {
      buildProbe(0)
      expect((await setEnabled(false)).status).to.equal(200)
      expect((await setEnabled(true)).status).to.equal(200)

      const response = await fetch(`${url}/plugins/${packageName}/api/ping`)
      expect(response.status).to.equal(200)
      expect(await response.text()).to.equal('pong')
    })
  })

  describe('Binary that does not load', () => {
    const packageName = 'wasm-unloadable-probe'
    const ascPath = path.join(__dirname, '..', 'node_modules', '.bin', 'asc')
    let server: ServerInstance | null = null
    let url: string

    function probeDir(): string {
      return path.join(testConfigDirectory(), 'node_modules', packageName)
    }

    /**
     * Compile the probe, calling `importName` from start() when given and
     * leaving out plugin_stop() unless `withStop`
     */
    function buildProbe(importName?: string, withStop = true): void {
      fs.writeFileSync(
        path.join(probeDir(), 'assembly', 'index.ts'),
        `
import { setStatus } from '@signalk/assemblyscript-plugin-sdk/assembly'
${importName ? `@external("env", "${importName}")\ndeclare function ${importName}(): i32` : ''}

export function plugin_name(): string {
  return 'Unloadable probe'
}

export function plugin_schema(): string {
  return '{"type":"object","properties":{}}'
}

export function plugin_start(configPtr: usize, configLen: usize): i32 {
  setStatus('started')
  ${importName ? `return ${importName}()` : 'return 0'}
}
${withStop ? 'export function plugin_stop(): i32 {\n  return 0\n}' : ''}
`
      )
      execSync(
        `"${ascPath}" assembly/index.ts --outFile plugin.wasm --runtime incremental --exportRuntime`,
        { cwd: probeDir(), stdio: 'inherit' }
      )
    }

    async function listedProbe(): Promise<
      (PluginInfo & { statusMessage: string }) | undefined
    > {
      const response = await fetch(`${url}/skServer/plugins`)
      const plugins: (PluginInfo & { statusMessage: string })[] =
        await response.json()
      return plugins.find((p) => p.id === packageName)
    }

    async function waitForStatus(
      predicate: (status: string) => boolean
    ): Promise<string> {
      let status = (await listedProbe())?.statusMessage ?? ''
      for (let i = 0; i < 40 && !predicate(status); i++) {
        await new Promise((r) => setTimeout(r, 50))
        status = (await listedProbe())?.statusMessage ?? ''
      }
      return status
    }

    function setEnabled(enabled: boolean): Promise<Response> {
      return fetch(`${url}/skServer/plugins/${packageName}/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, configuration: {} })
      })
    }

    before(async function () {
      const dir = probeDir()
      fs.rmSync(dir, { recursive: true, force: true })
      fs.mkdirSync(path.join(dir, 'assembly'), { recursive: true })
      fs.writeFileSync(
        path.join(dir, 'package.json'),
        JSON.stringify({
          name: packageName,
          version: '0.0.1',
          description: 'Imports a function the server does not provide',
          keywords: ['signalk-wasm-plugin'],
          wasmManifest: 'plugin.wasm'
        })
      )
      buildProbe('sk_no_such_function')
      fs.rmSync(
        path.join(testConfigDirectory(), 'plugin-config-data', packageName),
        { recursive: true, force: true }
      )

      const port = await freeport()
      url = `http://0.0.0.0:${port}`
      server = await startServerP(port, false, wasmServerConfig)
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
      fs.rmSync(probeDir(), { recursive: true, force: true })
      fs.rmSync(
        path.join(
          testConfigDirectory(),
          'plugin-config-data',
          `${packageName}.json`
        ),
        { force: true }
      )
    })

    it('is listed with the import it lacks as its error', async function () {
      const status = await waitForStatus((s) => s.length > 0)
      const probe = await listedProbe()

      expect(probe, 'plugin should be in the plugins list').to.not.equal(
        undefined
      )
      expect(probe!.type).to.equal('wasm')
      expect(probe!.version).to.equal('0.0.1')
      expect(probe!.description).to.equal(
        'Imports a function the server does not provide'
      )
      expect(status).to.include('Failed to load')
      expect(status).to.include('sk_no_such_function')
    })

    it('reports the reason again when enabling cannot load it', async function () {
      const response = await setEnabled(true)
      expect(response.status).to.equal(500)
      expect(getWasmPlugin(packageName)!.status).to.equal('error')
      expect((await listedProbe())!.statusMessage).to.include(
        'sk_no_such_function'
      )
    })

    it('names a missing required export', async function () {
      buildProbe(undefined, false)

      const response = await setEnabled(true)
      expect(response.status).to.equal(500)
      expect((await listedProbe())!.statusMessage).to.include(
        'Missing export plugin_stop'
      )
    })

    it('runs a fixed binary when the enabled plugin is saved again', async function () {
      buildProbe()

      const response = await setEnabled(true)
      expect(response.status).to.equal(200)
      expect(getWasmPlugin(packageName)!.status).to.equal('running')
      expect(await waitForStatus((s) => s === 'started')).to.equal('started')
      // Disabled at boot, so only the retry can have set up its VFS
      expect(
        fs.existsSync(
          path.join(
            testConfigDirectory(),
            'plugin-config-data',
            packageName,
            'vfs',
            'data'
          )
        )
      ).to.equal(true)
    })

    it('stays disabled when disabled while an enable is loading it', async function () {
      expect((await setEnabled(false)).status).to.equal(200)

      const runtime = getWasmRuntime()
      const loadPlugin = runtime.loadPlugin
      let enteredLoad!: () => void
      const loading = new Promise<void>((resolve) => {
        enteredLoad = resolve
      })
      let releaseLoad!: () => void
      const released = new Promise<void>((resolve) => {
        releaseLoad = resolve
      })
      let starts = 0
      runtime.loadPlugin = async (...args) => {
        enteredLoad()
        await released
        const instance = await loadPlugin.apply(runtime, args)
        const start = instance.exports.start
        instance.exports.start = (config) => {
          starts++
          return start(config)
        }
        return instance
      }
      let enabling: Promise<Response> | undefined
      try {
        enabling = setEnabled(true)
        let timer: NodeJS.Timeout | undefined
        const first = await Promise.race([
          loading.then(() => 'load'),
          enabling.then(() => 'response'),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), 10000)
          })
        ]).finally(() => clearTimeout(timer))
        expect(first).to.equal('load')
        expect((await setEnabled(false)).status).to.equal(200)
        releaseLoad()
        expect((await enabling).status).to.equal(200)
      } finally {
        releaseLoad()
        await enabling?.catch(() => undefined)
        runtime.loadPlugin = loadPlugin
      }

      expect(starts).to.equal(0)

      expect(getWasmPlugin(packageName)!.status).to.not.equal('running')
      const saved = JSON.parse(
        fs.readFileSync(
          path.join(
            testConfigDirectory(),
            'plugin-config-data',
            `${packageName}.json`
          ),
          'utf8'
        )
      )
      expect(saved.enabled).to.equal(false)
    })

    it('stops a start that a disable overtook without it ever running', async function () {
      const plugin = getWasmPlugin(packageName)!
      expect(plugin.enabled).to.equal(false)

      const runtime = getWasmRuntime()
      const loadPlugin = runtime.loadPlugin
      let enteredStart!: () => void
      const starting = new Promise<void>((resolve) => {
        enteredStart = resolve
      })
      let resumeStart!: () => void
      const resumed = new Promise<void>((resolve) => {
        resumeStart = resolve
      })
      let stops = 0
      runtime.loadPlugin = async (...args) => {
        const instance = await loadPlugin.apply(runtime, args)
        const { start, stop } = instance.exports
        // As a start() suspended on an async call returns only later
        instance.exports.start = async (config) => {
          enteredStart()
          await resumed
          return start(config)
        }
        instance.exports.stop = () => {
          stops++
          return stop()
        }
        return instance
      }
      const statuses: string[] = []
      let status = plugin.status
      Object.defineProperty(plugin, 'status', {
        configurable: true,
        enumerable: true,
        get: () => status,
        set: (value) => {
          statuses.push(value)
          status = value
        }
      })
      let enabling: Promise<Response> | undefined
      try {
        enabling = setEnabled(true)
        let timer: NodeJS.Timeout | undefined
        const first = await Promise.race([
          starting.then(() => 'start'),
          enabling.then(() => 'response'),
          new Promise((resolve) => {
            timer = setTimeout(() => resolve('timeout'), 10000)
          })
        ]).finally(() => clearTimeout(timer))
        expect(first).to.equal('start')
        expect((await setEnabled(false)).status).to.equal(200)
        resumeStart()
        expect((await enabling).status).to.equal(200)
      } finally {
        resumeStart()
        await enabling?.catch(() => undefined)
        runtime.loadPlugin = loadPlugin
        Object.defineProperty(plugin, 'status', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: status
        })
      }

      expect(statuses).to.not.include('running')
      expect(stops).to.equal(1)
      expect(plugin.status).to.equal('stopped')
    })

    it('keeps the settings in use when they cannot be saved', async function () {
      const plugin = getWasmPlugin(packageName)!
      const configFile = path.join(
        testConfigDirectory(),
        'plugin-config-data',
        `${packageName}.json`
      )
      const stored = fs.readFileSync(configFile, 'utf8')
      const { configuration, enabled, enableDebug } = plugin
      // A directory in its place makes every write of the file fail
      fs.rmSync(configFile)
      fs.mkdirSync(configFile)
      try {
        const response = await fetch(
          `${url}/skServer/plugins/${packageName}/config`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              enabled: !enabled,
              enableDebug: !enableDebug,
              configuration: { changed: true }
            })
          }
        )
        expect(response.status).to.equal(500)
      } finally {
        fs.rmSync(configFile, { recursive: true, force: true })
        fs.writeFileSync(configFile, stored)
      }

      expect(plugin.configuration).to.deep.equal(configuration)
      expect(plugin.enabled).to.equal(enabled)
      expect(plugin.enableDebug).to.equal(enableDebug)
    })
  })

  describe('Endpoint access levels', () => {
    // The example plugin's endpoints as the loader records them
    const EXAMPLE_PERMISSIONS: PluginRoutePermission[] = [
      { method: 'GET', path: '/api/info', permission: 'readonly' },
      { method: 'GET', path: '/api/about', permission: 'readwrite' },
      { method: 'GET', path: '/api/status', permission: 'admin' }
    ]
    let server: ServerInstance | null = null
    let url: string
    let readToken: string
    let writeToken: string
    let adminToken: string

    before(async function () {
      linkExamplePlugin()
      const port = await freeport()
      url = `http://0.0.0.0:${port}`
      server = await startServerP(port, true, {
        settings: {
          interfaces: {
            plugins: true,
            wasm: true
          }
        }
      })
      readToken = await getReadOnlyToken(server)
      writeToken = await getWriteToken(server)
      adminToken = await getAdminToken(server)

      const enableResponse = await fetch(
        `${url}/skServer/plugins/${examplePluginId}/config`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ enabled: true, configuration: {} })
        }
      )
      expect(enableResponse.status).to.equal(200)
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
      unlinkExamplePlugin()
    })

    function getEndpoint(route: string, token?: string): Promise<Response> {
      return fetch(`${url}/plugins/${examplePluginId}${route}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      })
    }

    it('readonly user can access an endpoint declared readonly', async function () {
      const response = await getEndpoint('/api/info', readToken)
      expect(response.status).to.equal(200)
      const body = await response.json()
      expect(body.language).to.equal('AssemblyScript')
    })

    it('readwrite user can access an endpoint declared readonly', async function () {
      const response = await getEndpoint('/api/info', writeToken)
      expect(response.status).to.equal(200)
    })

    it('unauthenticated request is denied an endpoint declared readonly', async function () {
      const response = await getEndpoint('/api/info')
      expect(response.status).to.equal(401)
    })

    it('readonly user is denied an endpoint declared readwrite', async function () {
      const response = await getEndpoint('/api/about', readToken)
      expect(response.status).to.equal(401)
    })

    it('readwrite user can access an endpoint declared readwrite', async function () {
      const response = await getEndpoint('/api/about', writeToken)
      expect(response.status).to.equal(200)
    })

    it('readonly user is denied an endpoint without an access level', async function () {
      const response = await getEndpoint('/api/status', readToken)
      expect(response.status).to.equal(401)
    })

    it('admin can access an endpoint without an access level', async function () {
      const response = await getEndpoint('/api/status', adminToken)
      expect(response.status).to.equal(200)
    })

    it('a new declaration replaces the access levels of the previous one', async function () {
      const strategy = (
        server!.app as unknown as { securityStrategy: SecurityStrategy }
      ).securityStrategy
      strategy.replacePluginRoutePermissions!(examplePluginId, [
        { method: 'GET', path: '/api/about', permission: 'readonly' }
      ])
      try {
        expect((await getEndpoint('/api/info', readToken)).status).to.equal(401)
        expect((await getEndpoint('/api/about', readToken)).status).to.equal(
          200
        )
      } finally {
        strategy.replacePluginRoutePermissions!(
          examplePluginId,
          EXAMPLE_PERMISSIONS
        )
      }
      expect((await getEndpoint('/api/info', readToken)).status).to.equal(200)
    })

    it('an admin-only endpoint stays admin-only before a readonly pattern', async function () {
      const strategy = (
        server!.app as unknown as { securityStrategy: SecurityStrategy }
      ).securityStrategy
      strategy.replacePluginRoutePermissions!(examplePluginId, [
        { method: 'GET', path: '/api/status', permission: 'admin' },
        { method: 'GET', path: '/api/:name', permission: 'readonly' }
      ])
      try {
        expect((await getEndpoint('/api/status', readToken)).status).to.equal(
          401
        )
        expect((await getEndpoint('/api/status', writeToken)).status).to.equal(
          401
        )
        expect((await getEndpoint('/api/info', readToken)).status).to.equal(200)
        expect((await getEndpoint('/api/status', adminToken)).status).to.equal(
          200
        )
      } finally {
        strategy.replacePluginRoutePermissions!(
          examplePluginId,
          EXAMPLE_PERMISSIONS
        )
      }
    })

    it('a declared pattern does not open the plugin configuration routes', async function () {
      const strategy = (
        server!.app as unknown as { securityStrategy: SecurityStrategy }
      ).securityStrategy
      strategy.replacePluginRoutePermissions!(examplePluginId, [
        { method: 'GET', path: '/:name', permission: 'readonly' },
        { method: 'POST', path: '/:name', permission: 'readonly' }
      ])
      try {
        for (const [prefix, configPath] of [
          ['', 'config'],
          ['/skServer', 'config'],
          ['/skServer', 'CONFIG'],
          ['/skServer', 'Config']
        ]) {
          const save = await fetch(
            `${url}${prefix}/plugins/${examplePluginId}/${configPath}`,
            {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${readToken}`,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ enabled: false, configuration: {} })
            }
          )
          expect(save.status).to.equal(401)
          const read = await fetch(
            `${url}${prefix}/plugins/${examplePluginId}/${configPath}`,
            { headers: { Authorization: `Bearer ${readToken}` } }
          )
          expect(read.status).to.equal(401)
        }
      } finally {
        strategy.replacePluginRoutePermissions!(
          examplePluginId,
          EXAMPLE_PERMISSIONS
        )
      }
      expect((await getEndpoint('/api/info', readToken)).status).to.equal(200)
    })

    it('a disabled plugin no longer serves its endpoints', async function () {
      const disableResponse = await fetch(
        `${url}/skServer/plugins/${examplePluginId}/config`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${adminToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ enabled: false, configuration: {} })
        }
      )
      expect(disableResponse.status).to.equal(200)
      expect((await getEndpoint('/api/info', readToken)).status).to.equal(404)
      expect((await getEndpoint('/api/status', adminToken)).status).to.equal(
        404
      )
    })
  })

  describe('sk_get_self_path binding', () => {
    const PATH_PTR = 0
    const BUF_PTR = 1024
    const BUF_MAX_LEN = 4096
    const SPEED = 3.5

    let server: ServerInstance | null = null

    /** Calls the binding the way a WASM guest would, via linear memory. */
    function selfPathReader(dataRead: boolean): (skPath: string) => unknown {
      const memory = new WebAssembly.Memory({ initial: 1 })
      const imports = createEnvImports({
        pluginId: 'self-path-test',
        packageName: 'self-path-test',
        capabilities: {
          network: false,
          storage: 'none',
          dataRead,
          dataWrite: false,
          serialPorts: false,
          putHandlers: false
        },
        app: server!.app,
        memoryRef: { current: memory },
        rawExports: { current: null },
        asLoaderInstance: { current: null }
      })
      return (skPath: string) => {
        const pathBytes = Buffer.from(skPath, 'utf8')
        new Uint8Array(memory.buffer).set(pathBytes, PATH_PTR)
        const len: number = imports.sk_get_self_path(
          PATH_PTR,
          pathBytes.length,
          BUF_PTR,
          BUF_MAX_LEN
        )
        if (len === 0) return undefined
        return JSON.parse(
          Buffer.from(memory.buffer, BUF_PTR, len).toString('utf8')
        )
      }
    }

    before(async function () {
      const port = await freeport()
      const started: ServerInstance = await startServerP(port, false)
      server = started
      started.app.handleMessage('test', {
        updates: [
          { values: [{ path: 'navigation.speedOverGround', value: SPEED }] }
        ]
      })
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
    })

    it('returns the self vessel value for a path', function () {
      const result = selfPathReader(true)('navigation.speedOverGround') as {
        value: number
      }
      expect(result.value).to.equal(SPEED)
    })

    it('returns nothing for a path without data', function () {
      expect(selfPathReader(true)('navigation.courseOverGroundTrue')).to.equal(
        undefined
      )
    })

    it('returns nothing without the dataRead capability', function () {
      expect(selfPathReader(false)('navigation.speedOverGround')).to.equal(
        undefined
      )
    })
  })

  describe('Stopping a plugin', () => {
    const pluginId = '_test_stop-cleanup'
    const packageName = '@test/stop-cleanup'
    const noCapabilities: WasmCapabilities = {
      network: false,
      storage: 'none',
      dataRead: false,
      dataWrite: false,
      serialPorts: false,
      putHandlers: false
    }

    /**
     * Register a running plugin whose instance is a stub, so stopping it
     * exercises only the host-side teardown.
     */
    function addStoppablePlugin(): void {
      const plugin: WasmPlugin = {
        id: pluginId,
        name: 'stop cleanup',
        type: 'wasm',
        packageName,
        version: '0.0.0',
        enabled: true,
        enableDebug: false,
        keywords: [],
        packageLocation: '',
        configPath: '',
        metadata: {
          id: pluginId,
          name: 'stop cleanup',
          packageName,
          version: '0.0.0',
          wasmManifest: '',
          capabilities: noCapabilities,
          packageLocation: ''
        },
        instance: {
          exports: { stop: () => 0 }
        } as unknown as WasmPluginInstance,
        status: 'running',
        crashCount: 0,
        restartBackoff: 0
      }
      wasmPlugins.set(pluginId, plugin)
    }

    afterEach(function () {
      wasmPlugins.delete(pluginId)
    })

    it('closes TCP sockets the plugin opened', async function () {
      addStoppablePlugin()
      const server = net.createServer()
      const peerClosed = new Promise<void>((resolve) => {
        server.on('connection', (peer) => {
          peer.on('close', () => resolve())
        })
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      const { port } = server.address() as net.AddressInfo
      const connected = new Promise<void>((resolve) =>
        server.once('connection', () => resolve())
      )

      try {
        const socketId = tcpSocketManager.createSocket(pluginId)
        expect(tcpSocketManager.connect(socketId, '127.0.0.1', port)).to.equal(
          0
        )
        await connected

        await stopWasmPlugin(pluginId)

        await peerClosed
        expect(tcpSocketManager.isConnected(socketId)).to.equal(-1)
      } finally {
        server.close()
      }
    })

    it('unregisters its PUT handlers', async function () {
      addStoppablePlugin()
      const registered = new Set<string>()
      const app = {
        registerActionHandler: (
          context: string,
          path: string,
          source: string
        ) => {
          const key = `${context}/${path}/${source}`
          registered.add(key)
          return () => registered.delete(key)
        }
      }
      const memory = new WebAssembly.Memory({ initial: 1 })
      const context = Buffer.from('vessels.self')
      const putPath = Buffer.from('electrical.switches.test.state')
      // Past the end of the context string so the two do not overlap
      const pathOffset = context.length
      new Uint8Array(memory.buffer).set(context, 0)
      new Uint8Array(memory.buffer).set(putPath, pathOffset)
      const imports = createEnvImports({
        pluginId,
        packageName,
        capabilities: { ...noCapabilities, putHandlers: true },
        app,
        memoryRef: { current: memory },
        rawExports: { current: null },
        asLoaderInstance: { current: null }
      })

      expect(
        imports.sk_register_put_handler(
          0,
          context.length,
          pathOffset,
          putPath.length
        )
      ).to.equal(1)
      expect(registered.size).to.equal(1)

      await stopWasmPlugin(pluginId)

      expect(registered.size).to.equal(0)
    })

    describe('supportsPut on stop', () => {
      const sharedPath = 'electrical.switches.shared.state'
      let sent: unknown[]

      /** Registers the plugin's PUT handler for sharedPath with the real
       * action handler registry, recording the deltas it sends */
      function registerWasmHandler(): void {
        addStoppablePlugin()
        sent = []
        const app = {
          registerActionHandler,
          handleMessage: (_id: string, delta: unknown) => sent.push(delta)
        }
        const memory = new WebAssembly.Memory({ initial: 1 })
        const context = Buffer.from('vessels.self')
        const putPath = Buffer.from(sharedPath)
        new Uint8Array(memory.buffer).set(context, 0)
        new Uint8Array(memory.buffer).set(putPath, context.length)
        const imports = createEnvImports({
          pluginId,
          packageName,
          capabilities: { ...noCapabilities, putHandlers: true },
          app,
          memoryRef: { current: memory },
          rawExports: { current: null },
          asLoaderInstance: { current: null }
        })
        expect(
          imports.sk_register_put_handler(
            0,
            context.length,
            context.length,
            putPath.length
          )
        ).to.equal(1)
        sent.length = 0
      }

      const withdrawal = {
        updates: [
          { meta: [{ path: sharedPath, value: { supportsPut: false } }] }
        ]
      }

      it('withdraws it when no other handler serves the path', async function () {
        registerWasmHandler()
        await stopWasmPlugin(pluginId)
        expect(sent).to.deep.equal([withdrawal])
      })

      it('keeps it while another handler serves the path', async function () {
        const deregisterOther = registerActionHandler(
          'vessels.self',
          sharedPath,
          'other-plugin',
          () => ({ state: 'COMPLETED', statusCode: 200 })
        )
        try {
          registerWasmHandler()
          await stopWasmPlugin(pluginId)
          expect(sent).to.deep.equal([])
        } finally {
          deregisterOther()
        }
      })
    })
  })

  describe('Stopping a resource provider plugin', () => {
    let server: ServerInstance | null = null
    const providerDir = path.join(
      __dirname,
      '..',
      'examples',
      'wasm-plugins',
      'example-routes-waypoints'
    )
    const providerPackageName = '@signalk/example-routes-waypoints'
    const providerPluginId = '_signalk_example-routes-waypoints'
    const providerLink = () =>
      path.join(
        testConfigDirectory(),
        'node_modules',
        '@signalk',
        'example-routes-waypoints'
      )

    const providerPollAttempts = 40
    const providerPollIntervalMs = 50

    /** Ids of the plugins currently serving the routes resource type. */
    async function routeProviders(port: number): Promise<string[]> {
      const res = await fetch(
        `http://0.0.0.0:${port}/signalk/v2/api/resources/routes/_providers`
      )
      expect(res.status).to.equal(200)
      return res.json()
    }

    /** Enable or disable the provider plugin through the admin config API. */
    async function setEnabled(port: number, enabled: boolean): Promise<void> {
      const res = await fetch(
        `http://0.0.0.0:${port}/skServer/plugins/${providerPluginId}/config`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled, configuration: {} })
        }
      )
      expect(res.status).to.equal(200)
    }

    /**
     * Poll the provider list until the predicate holds, since plugin start
     * and stop complete asynchronously after the config request returns.
     * Returns the last list seen so the caller asserts on it.
     */
    async function waitForProviders(
      port: number,
      predicate: (providers: string[]) => boolean
    ): Promise<string[]> {
      let providers = await routeProviders(port)
      for (let i = 0; i < providerPollAttempts && !predicate(providers); i++) {
        await new Promise((r) => setTimeout(r, providerPollIntervalMs))
        providers = await routeProviders(port)
      }
      return providers
    }

    before(async function () {
      if (!fs.existsSync(path.join(providerDir, 'node_modules'))) {
        execSync('npm install', { cwd: providerDir, stdio: 'inherit' })
      }
      execSync('npm run build', { cwd: providerDir, stdio: 'inherit' })

      const pluginDest = providerLink()
      fs.mkdirSync(path.dirname(pluginDest), { recursive: true })
      fs.rmSync(pluginDest, { recursive: true, force: true })
      fs.symlinkSync(providerDir, pluginDest, 'dir')

      const port = await freeport()
      server = await startServerP(port, false, {
        settings: {
          interfaces: {
            plugins: true,
            wasm: true
          }
        }
      })
    })

    after(async function () {
      if (server) {
        await server.stop()
      }
      fs.rmSync(providerLink(), { recursive: true, force: true })
    })

    it('is unlisted as a provider on stop and listed again on restart', async function () {
      const port = server!.app.config.settings.port

      await setEnabled(port, true)
      const whileRunning = await waitForProviders(port, (p) =>
        p.includes(providerPackageName)
      )
      expect(whileRunning).to.include(providerPackageName)

      await setEnabled(port, false)
      const afterStop = await waitForProviders(
        port,
        (p) => !p.includes(providerPackageName)
      )
      expect(afterStop).to.not.include(providerPackageName)

      await setEnabled(port, true)
      const afterRestart = await waitForProviders(port, (p) =>
        p.includes(providerPackageName)
      )
      expect(afterRestart).to.include(providerPackageName)
    })
  })
})

const FAKE_MEMORY_PAGES = 200

interface FakeBufferAbiPlugin {
  exports: BufferAbiExports & Record<string, unknown>
  liveAllocations: () => number
  calls: number[]
}

/**
 * Stands in for a compiled Rust plugin: real WebAssembly memory with a bump
 * allocator, and exports that follow the buffer ABI, returning `-n` when the
 * output buffer is too small for their result.
 */
function fakeBufferAbiPlugin(
  produce: (request: string | undefined) => string
): FakeBufferAbiPlugin {
  const memory = new WebAssembly.Memory({ initial: FAKE_MEMORY_PAGES })
  const live = new Map<number, number>()
  const calls: number[] = []
  let next = 8

  /** Bump-allocates so every live allocation has a unique pointer */
  const allocate = (size: number) => {
    const ptr = next
    next += size
    live.set(ptr, size)
    return ptr
  }
  /** Asserts the host frees exactly what it allocated, with the same size */
  const deallocate = (ptr: number, size: number) => {
    expect(live.get(ptr)).to.equal(size)
    live.delete(ptr)
  }
  /** Records the offered buffer size and applies the grow-on-negative rule */
  const write = (text: string, outPtr: number, outLen: number) => {
    const bytes = Buffer.from(text, 'utf8')
    calls.push(outLen)
    if (bytes.length > outLen) return -bytes.length
    new Uint8Array(memory.buffer).set(bytes, outPtr)
    return bytes.length
  }
  /** Decodes the request the host wrote into plugin memory */
  const read = (ptr: number, len: number) =>
    Buffer.from(memory.buffer, ptr, len).toString('utf8')

  return {
    exports: {
      memory,
      allocate,
      deallocate,
      handle: (
        reqPtr: number,
        reqLen: number,
        outPtr: number,
        outLen: number
      ) => write(produce(read(reqPtr, reqLen)), outPtr, outLen),
      describe: (outPtr: number, outLen: number) =>
        write(produce(undefined), outPtr, outLen)
    },
    liveAllocations: () => live.size,
    calls
  }
}

describe('WASM buffer ABI', () => {
  const LARGE_BYTES = 200 * 1024

  it('returns output that fits the initial buffer in one call', () => {
    const plugin = fakeBufferAbiPlugin((req) => `echo:${req}`)
    const result = callBufferAbi(
      plugin.exports,
      'handle',
      plugin.exports.handle as BufferAbiFunction,
      RESPONSE_BUFFER_BYTES,
      'hello'
    )
    expect(result).to.equal('echo:hello')
    expect(plugin.calls).to.deep.equal([RESPONSE_BUFFER_BYTES])
    expect(plugin.liveAllocations()).to.equal(0)
  })

  it('grows the buffer when the export returns a negative length', () => {
    const big = 'é'.repeat(LARGE_BYTES)
    const plugin = fakeBufferAbiPlugin(() => big)
    const result = callBufferAbi(
      plugin.exports,
      'describe',
      plugin.exports.describe as BufferAbiFunction,
      METADATA_BUFFER_BYTES
    )
    expect(result).to.equal(big)
    expect(plugin.calls).to.deep.equal([
      METADATA_BUFFER_BYTES,
      Buffer.byteLength(big)
    ])
    expect(plugin.liveAllocations()).to.equal(0)
  })

  it('rejects a request above the maximum buffer size', () => {
    const plugin = fakeBufferAbiPlugin(() =>
      'x'.repeat(MAX_BUFFER_ABI_RESPONSE_BYTES + 1)
    )
    expect(() =>
      callBufferAbi(
        plugin.exports,
        'handle',
        plugin.exports.handle as BufferAbiFunction,
        RESPONSE_BUFFER_BYTES,
        '{}'
      )
    ).to.throw(/handle requested a \d+ byte response buffer, exceeding/)
    expect(plugin.calls).to.have.length(1)
    expect(plugin.liveAllocations()).to.equal(0)
  })

  it('rejects a negative length that asks for no more space, without a second call', () => {
    const plugin = fakeBufferAbiPlugin(() => '')
    let calls = 0
    const failing: BufferAbiFunction = () => {
      calls++
      return -1
    }
    expect(() =>
      callBufferAbi(
        plugin.exports,
        'handle',
        failing,
        RESPONSE_BUFFER_BYTES,
        '{}'
      )
    ).to.throw(/handle returned -1, which does not ask for more than/)
    expect(calls).to.equal(1)
    expect(plugin.liveAllocations()).to.equal(0)
  })

  it('rejects an export that still does not fit after growing', () => {
    let size = RESPONSE_BUFFER_BYTES
    const plugin = fakeBufferAbiPlugin(() => {
      size *= 2
      return 'x'.repeat(size)
    })
    expect(() =>
      callBufferAbi(
        plugin.exports,
        'handle',
        plugin.exports.handle as BufferAbiFunction,
        RESPONSE_BUFFER_BYTES,
        '{}'
      )
    ).to.throw(/handle requested \d+ bytes after being given/)
    expect(plugin.calls).to.have.length(2)
    expect(plugin.liveAllocations()).to.equal(0)
  })

  it('serves a Rust HTTP endpoint response larger than 64 KB', async () => {
    const body = 'x'.repeat(LARGE_BYTES)
    const fake = fakeBufferAbiPlugin((req) =>
      req === undefined
        ? JSON.stringify([{ method: 'GET', path: '/big', handler: 'handle' }])
        : JSON.stringify({
            statusCode: 200,
            headers: { 'Content-Type': 'text/plain' },
            body
          })
    )
    fake.exports.http_endpoints = fake.exports.describe
    const plugin = {
      id: 'buffer-abi-test',
      router: express.Router(),
      instance: { instance: { exports: fake.exports } }
    } as unknown as WasmPlugin
    // security is off here, so there are no access levels to record
    setupPluginSpecificRoutes({ securityStrategy: {} } as never, plugin)
    expect(plugin.endpointRouter).to.not.equal(undefined)

    const app = express()
    app.use(plugin.endpointRouter!)
    const server = app.listen(0)
    await new Promise((resolve) => server.once('listening', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const res = await fetch(`http://127.0.0.1:${port}/big`)
      expect(res.status).to.equal(200)
      expect(await res.text()).to.equal(body)
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})
