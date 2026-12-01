import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { freeport } from './ts-servertestutilities'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startServerP } = require('./servertestutilities')
const serverDependenciesVersion: string = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '../packages/server-dependencies/package.json'),
    'utf-8'
  )
).version

const PLUGIN_NAME = 'librariesplugin'
const POLL_INTERVAL_MS = 100
const POLL_ATTEMPTS = 100
const QUIET_PERIOD_MS = 1000
const SUITE_TIMEOUT_MS = 60000

// Records every npm call instead of running it, so the server's startup path
// is real but nothing reaches the network.
function writeNpmStub(binDir: string, logFile: string) {
  fs.mkdirSync(binDir, { recursive: true })
  const stub = path.join(binDir, 'npm')
  fs.writeFileSync(
    stub,
    `#!/bin/sh
echo "$@" >> ${JSON.stringify(logFile)}
echo "0.0.0-npm-stub"
exit 0
`
  )
  fs.chmodSync(stub, 0o755)
}

function writePackage(dir: string, pkg: object) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg))
}

function seedConfigDir(configDir: string) {
  writePackage(configDir, {
    name: 'signalk-server-config',
    version: '0.0.1',
    dependencies: { [PLUGIN_NAME]: '^1.0.0' }
  })
  const pluginDir = path.join(configDir, 'node_modules', PLUGIN_NAME)
  writePackage(pluginDir, {
    name: PLUGIN_NAME,
    version: '1.0.0',
    keywords: ['signalk-node-server-plugin'],
    main: 'index.js'
  })
  fs.writeFileSync(
    path.join(pluginDir, 'index.js'),
    `module.exports = function () {
  return { id: '${PLUGIN_NAME}', name: '${PLUGIN_NAME}', start() {}, stop() {}, schema() { return {} } }
}
`
  )
}

const installCall = `install --save --save-exact --ignore-scripts -- @signalk/server-dependencies@${serverDependenciesVersion}`

function npmCalls(logFile: string): string[] {
  try {
    return fs.readFileSync(logFile, 'utf-8').trim().split('\n')
  } catch {
    return []
  }
}

describe('plugin libraries after a server update', function () {
  this.timeout(SUITE_TIMEOUT_MS)

  let configDir: string
  let logFile: string
  let originalPath: string | undefined
  let stop: (() => Promise<unknown>) | undefined

  const start = async () => {
    const port = await freeport()
    const server = await startServerP(
      port,
      false,
      { settings: { interfaces: { plugins: true } } },
      undefined,
      configDir
    )
    stop = () => server.stop()
  }

  beforeEach(function () {
    if (process.platform === 'win32') {
      this.skip()
    }
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-plugin-libs-'))
    seedConfigDir(configDir)
    const binDir = path.join(configDir, 'bin')
    logFile = path.join(configDir, 'npm-calls.log')
    writeNpmStub(binDir, logFile)
    originalPath = process.env.PATH
    process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`
  })

  afterEach(async function () {
    if (stop) await stop()
    stop = undefined
    if (originalPath !== undefined) process.env.PATH = originalPath
    if (configDir) fs.rmSync(configDir, { recursive: true, force: true })
  })

  it('installs the server dependencies of a new server version beside plugins', async function () {
    await start()
    for (
      let i = 0;
      i < POLL_ATTEMPTS && !npmCalls(logFile).includes(installCall);
      i++
    ) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    expect(npmCalls(logFile)).to.include(installCall)
  })

  it('leaves them alone when the config directory has the server’s version', async function () {
    writePackage(
      path.join(configDir, 'node_modules', '@signalk', 'server-dependencies'),
      {
        name: '@signalk/server-dependencies',
        version: serverDependenciesVersion
      }
    )
    await start()
    await new Promise((resolve) => setTimeout(resolve, QUIET_PERIOD_MS))
    expect(npmCalls(logFile).filter((c) => c.startsWith('install'))).to.be.empty
  })
})
