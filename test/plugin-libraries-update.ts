import archiver from 'archiver'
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
const RESTORED_FILE_BYTES = 64 * 1024 * 1024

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

// Like writeNpmStub, but an install waits while the hold file exists, and
// every call logs its start and end, so a test can see npm calls overlap.
function writeHoldingNpmStub(
  binDir: string,
  logFile: string,
  holdFile: string
) {
  fs.mkdirSync(binDir, { recursive: true })
  const stub = path.join(binDir, 'npm')
  fs.writeFileSync(
    stub,
    `#!/bin/sh
echo "start $@" >> ${JSON.stringify(logFile)}
case " $* " in
  *" install "*)
    while [ -f ${JSON.stringify(holdFile)} ]; do sleep 0.05; done
    ;;
esac
echo "end $@" >> ${JSON.stringify(logFile)}
echo "0.0.0-npm-stub"
exit 0
`
  )
  fs.chmodSync(stub, 0o755)
}

// The registry search finds the installed plugin; every other registry
// request fails.
function stubNpmRegistry() {
  const realFetch = global.fetch
  global.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://registry.npmjs.org/-/v1/search')) {
      const objects = url.includes('signalk-node-server-plugin')
        ? [
            {
              package: {
                name: PLUGIN_NAME,
                version: '1.0.0',
                keywords: ['signalk-node-server-plugin'],
                date: new Date().toISOString(),
                links: {}
              }
            }
          ]
        : []
      return Promise.resolve(Response.json({ objects, total: objects.length }))
    }
    if (url.startsWith('http://localhost')) {
      return realFetch(input, init)
    }
    return Promise.resolve(new Response('{}', { status: 404 }))
  }) as typeof global.fetch
  return () => {
    global.fetch = realFetch
  }
}

// npm calls that change the config directory, leaving out version probes.
function npmWrites(logFile: string): string[] {
  return npmCalls(logFile).filter((c) => !c.endsWith('--version'))
}

async function waitFor(condition: () => boolean) {
  for (let i = 0; i < POLL_ATTEMPTS && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
  }
  expect(condition()).to.equal(true)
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
  require('fs').appendFileSync(${JSON.stringify(path.join(configDir, 'plugin-loads.log'))}, 'load\\n')
  return { id: '${PLUGIN_NAME}', name: '${PLUGIN_NAME}', start() {}, stop() {}, schema() { return {} } }
}
`
  )
}

// The server dependencies as a finished install leaves them
function seedServerDependencies(configDir: string) {
  writePackage(
    path.join(configDir, 'node_modules', '@signalk', 'server-dependencies'),
    {
      name: '@signalk/server-dependencies',
      version: serverDependenciesVersion,
      dependencies: { '@signalk/server-api': `^${serverDependenciesVersion}` }
    }
  )
  writePackage(path.join(configDir, 'node_modules', '@signalk', 'server-api'), {
    name: '@signalk/server-api',
    version: serverDependenciesVersion
  })
}

function pluginLoads(configDir: string): number {
  try {
    return fs
      .readFileSync(path.join(configDir, 'plugin-loads.log'), 'utf-8')
      .trim()
      .split('\n').length
  } catch {
    return 0
  }
}

const appStoreInstallCall = `--save --ignore-scripts install -- ${PLUGIN_NAME}@1.0.0`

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

  let host: string

  const start = async () => {
    const port = await freeport()
    host = `http://localhost:${port}`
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
    seedServerDependencies(configDir)
    await start()
    await new Promise((resolve) => setTimeout(resolve, QUIET_PERIOD_MS))
    expect(npmCalls(logFile).filter((c) => c.startsWith('install'))).to.be.empty
  })

  it('installs them again when an install of the server’s version was cut short', async function () {
    seedServerDependencies(configDir)
    fs.rmSync(path.join(configDir, 'node_modules', '@signalk', 'server-api'), {
      recursive: true
    })
    await start()
    await waitFor(() => npmCalls(logFile).includes(installCall))
  })

  it('loads plugins after a reload only once the server dependencies are installed', async function () {
    const holdFile = path.join(configDir, 'hold-npm')
    fs.writeFileSync(holdFile, '')
    writeHoldingNpmStub(path.join(configDir, 'bin'), logFile, holdFile)
    await start()
    await waitFor(() => npmWrites(logFile).includes(`start ${installCall}`))
    expect(pluginLoads(configDir)).to.equal(1)

    await stop!()
    stop = undefined
    const restarted = start()
    await new Promise((resolve) => setTimeout(resolve, QUIET_PERIOD_MS))
    expect(pluginLoads(configDir)).to.equal(1)

    fs.rmSync(holdFile)
    await restarted
    expect(npmWrites(logFile)).to.include(`end ${installCall}`)
    expect(pluginLoads(configDir)).to.equal(2)
  })

  it('lets App Store work run after a restore of a backup with nothing to restore', async function () {
    seedServerDependencies(configDir)
    const restoreFetch = stubNpmRegistry()
    try {
      await start()
      const archive = archiver('zip')
      const chunks: Buffer[] = []
      archive.on('data', (chunk: Buffer) => chunks.push(chunk))
      const zipped = new Promise((resolve) => archive.on('end', resolve))
      await archive.finalize()
      await zipped
      const form = new FormData()
      form.append(
        'file',
        new Blob([Buffer.concat(chunks)]),
        'signalk-empty.backup'
      )
      const validated = await fetch(`${host}/skServer/validateBackup`, {
        method: 'POST',
        body: form
      })
      expect(validated.status).to.equal(200)
      const session = /restoreSession=([^;]+)/.exec(
        validated.headers.get('set-cookie') ?? ''
      )?.[1]
      expect(session).to.be.a('string')

      const restored = await fetch(`${host}/skServer/restore`, {
        method: 'POST',
        headers: {
          Cookie: `restoreSession=${session}`,
          'Content-Type': 'application/json'
        },
        body: '{}'
      })
      expect(restored.status).to.equal(202)
      const removed = await fetch(
        `${host}/skServer/appstore/remove/${PLUGIN_NAME}`,
        { method: 'POST' }
      )
      expect(removed.status).to.equal(200)

      await waitFor(() =>
        npmWrites(logFile).some((c) => c.endsWith(`remove -- ${PLUGIN_NAME}`))
      )
      expect(npmWrites(logFile)[0]).to.equal('--save --ignore-scripts remove')
    } finally {
      restoreFetch()
    }
  })

  it('runs npm after a restore only once the restored files are written over the old ones', async function () {
    seedServerDependencies(configDir)
    // Big enough that writing it takes longer than starting npm
    const restoredMarker = 'restored-marker'
    const restoredContent = 'x'.repeat(RESTORED_FILE_BYTES) + restoredMarker
    fs.writeFileSync(
      path.join(configDir, 'baseDeltas.json'),
      'o'.repeat(RESTORED_FILE_BYTES)
    )
    fs.writeFileSync(
      path.join(configDir, 'bin', 'npm'),
      `#!/bin/sh
echo "$@ $(tail -c ${restoredMarker.length} baseDeltas.json)" >> ${JSON.stringify(logFile)}
exit 0
`
    )
    await start()
    const archive = archiver('zip', { zlib: { level: 1 } })
    const chunks: Buffer[] = []
    archive.on('data', (chunk: Buffer) => chunks.push(chunk))
    const zipped = new Promise((resolve) => archive.on('end', resolve))
    archive.append(restoredContent, { name: 'baseDeltas.json' })
    await archive.finalize()
    await zipped
    const form = new FormData()
    form.append('file', new Blob([Buffer.concat(chunks)]), 'signalk-x.backup')
    const validated = await fetch(`${host}/skServer/validateBackup`, {
      method: 'POST',
      body: form
    })
    expect(validated.status).to.equal(200)
    const session = /restoreSession=([^;]+)/.exec(
      validated.headers.get('set-cookie') ?? ''
    )?.[1]

    const restored = await fetch(`${host}/skServer/restore`, {
      method: 'POST',
      headers: {
        Cookie: `restoreSession=${session}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ 'baseDeltas.json': true })
    })
    expect(restored.status).to.equal(202)

    await waitFor(() =>
      npmCalls(logFile).some((c) =>
        c.startsWith('--save --ignore-scripts remove')
      )
    )
    expect(
      npmCalls(logFile).find((c) =>
        c.startsWith('--save --ignore-scripts remove')
      )
    ).to.equal(`--save --ignore-scripts remove ${restoredMarker}`)
  })

  it('lets an App Store started by a reload wait for npm still running', async function () {
    const holdFile = path.join(configDir, 'hold-npm')
    fs.writeFileSync(holdFile, '')
    writeHoldingNpmStub(path.join(configDir, 'bin'), logFile, holdFile)
    const restoreFetch = stubNpmRegistry()
    try {
      seedServerDependencies(configDir)
      await start()
      const install = await fetch(
        `${host}/skServer/appstore/install/${PLUGIN_NAME}/1.0.0`,
        { method: 'POST' }
      )
      expect(install.status).to.equal(200)
      await waitFor(() =>
        npmWrites(logFile).includes(`start ${appStoreInstallCall}`)
      )

      // A reload stops the App Store without waiting for its npm job.
      await stop!()
      await start()
      const res = await fetch(
        `${host}/skServer/appstore/remove/${PLUGIN_NAME}`,
        { method: 'POST' }
      )
      expect(res.status).to.equal(200)
      await new Promise((resolve) => setTimeout(resolve, QUIET_PERIOD_MS))
      expect(npmWrites(logFile)).to.deep.equal([`start ${appStoreInstallCall}`])

      fs.rmSync(holdFile)
      await waitFor(() => npmWrites(logFile).length >= 4)
      const calls = npmWrites(logFile)
      expect(calls[1]).to.equal(`end ${appStoreInstallCall}`)
      expect(calls[2]).to.match(/^start /)
      expect(calls[2]).to.include(PLUGIN_NAME)
    } finally {
      restoreFetch()
    }
  })
  it('shows an App Store started by a reload the operations queued before it', async function () {
    const holdFile = path.join(configDir, 'hold-npm')
    fs.writeFileSync(holdFile, '')
    writeHoldingNpmStub(path.join(configDir, 'bin'), logFile, holdFile)
    const restoreFetch = stubNpmRegistry()
    try {
      seedServerDependencies(configDir)
      await start()
      const install = await fetch(
        `${host}/skServer/appstore/install/${PLUGIN_NAME}/1.0.0`,
        { method: 'POST' }
      )
      expect(install.status).to.equal(200)
      await waitFor(() =>
        npmWrites(logFile).includes(`start ${appStoreInstallCall}`)
      )
      const res = await fetch(
        `${host}/skServer/appstore/remove/${PLUGIN_NAME}`,
        { method: 'POST' }
      )
      expect(res.status).to.equal(200)

      await stop!()
      await start()
      fs.rmSync(holdFile)
      await waitFor(() => npmWrites(logFile).length >= 4)

      let log: { isRemove?: boolean; code?: number } = {}
      for (let i = 0; i < POLL_ATTEMPTS && log.code === undefined; i++) {
        const logRes = await fetch(
          `${host}/skServer/appstore/installLog/${PLUGIN_NAME}`
        )
        if (logRes.status === 200) log = await logRes.json()
        if (log.code === undefined) {
          await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
        }
      }
      expect(log).to.include({ isRemove: true, code: 0 })
    } finally {
      restoreFetch()
    }
  })
})
