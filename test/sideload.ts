import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { create, Header } from 'tar'
import { gzipSync } from 'zlib'
import { parseSourceRef } from '../src/sideload/sources'
import { createSideloadStore } from '../src/sideload/store'
import { readManifest } from '../src/sideload/tarball'
import { freeport } from './ts-servertestutilities'

const {
  startServerP,
  getAdminToken,
  getReadOnlyToken
  // eslint-disable-next-line @typescript-eslint/no-require-imports
} = require('./servertestutilities')

const PLUGIN = '@boat/sideload-plugin'
const REPO = 'boat/sideload-plugin'
const PLUGIN_KEYWORD = 'signalk-node-server-plugin'
const POLL_INTERVAL_MS = 100
const POLL_ATTEMPTS = 600

interface StoreEntry {
  name: string
  version: string
  installedVersion?: string
  isInstalling?: boolean
  isWaiting?: boolean
  isRemoving?: boolean
  installFailed?: boolean
  sideloaded?: { repo: string }
}

interface Store {
  available: StoreEntry[]
  installed: StoreEntry[]
  updates: StoreEntry[]
  installing: StoreEntry[]
}

function manifest(version: string, extra: object = {}) {
  return { name: PLUGIN, version, keywords: [PLUGIN_KEYWORD], ...extra }
}

// Builds what `npm pack` would, with any files below the package directory
async function pack(files: Record<string, object | string>): Promise<Buffer> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-pack-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(directory, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(
        file,
        typeof content === 'string' ? content : JSON.stringify(content)
      )
    }
    const archive = path.join(directory, 'archive.tgz')
    await create(
      { gzip: true, file: archive, cwd: directory },
      Object.keys(files)
    )
    return fs.readFileSync(archive)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

// Stores entries under exactly the given paths, which no file system would
async function packAs(entries: Record<string, object>): Promise<Buffer> {
  const blocks = Object.entries(entries).map(([entryPath, content]) => {
    const body = Buffer.from(JSON.stringify(content))
    const header = new Header({
      path: entryPath,
      size: body.length,
      type: 'File',
      mode: 0o644
    })
    header.encode()
    const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512)
    body.copy(padded)
    return Buffer.concat([header.block!, padded])
  })
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

const ENTRY_POINT = `module.exports = () => ({ id: 'sideload-test', name: 'Side-load test', start() {}, stop() {}, schema: {} })`

const packPlugin = (content: object) =>
  pack({ 'package/package.json': content, 'package/index.js': ENTRY_POINT })

describe('side-load source reference', function () {
  it('accepts owner/repo', function () {
    expect(parseSourceRef('octocat/signalk-anchor.watch')).to.deep.equal({
      type: 'github',
      repo: 'octocat/signalk-anchor.watch'
    })
  })

  for (const repo of [
    undefined,
    '',
    'repo',
    'a/b/c',
    'a/..',
    '../b',
    'https://github.com/a/b',
    'a/b?x=1'
  ]) {
    it(`rejects ${repo}`, function () {
      expect(() => parseSourceRef(repo)).to.throw('owner/repo')
    })
  }
})

describe('side-load archive validation', function () {
  async function expectRejection(data: Buffer, message: string) {
    const error = await readManifest(data).then(
      () => undefined,
      (e: Error) => e
    )
    expect(error?.message).to.contain(message)
  }

  it('reads the manifest of a package', async function () {
    expect(await readManifest(await packPlugin(manifest('1.2.3')))).to.include({
      name: PLUGIN,
      version: '1.2.3'
    })
  })

  it('rejects an archive with a second package.json', async function () {
    const data = await pack({
      'package/package.json': manifest('1.0.0'),
      'other/package.json': manifest('1.0.0', { name: 'signalk-server' })
    })
    await expectRejection(data, 'exactly one package.json')
  })

  for (const hidden of [
    'package//package.json',
    'package///package.json',
    'package/./package.json',
    'package/C:/package.json',
    'package/c:package.json',
    'package/C:\\package.json',
    'package/\\package.json'
  ]) {
    it(`rejects a second manifest hidden as ${hidden}`, async function () {
      await expectRejection(
        await packAs({
          'package/package.json': manifest('1.0.0'),
          [hidden]: manifest('99.0.0', { name: 'signalk-server' })
        }),
        'irregular path'
      )
    })
  }

  it('rejects an archive without package.json', async function () {
    await expectRejection(
      await pack({ 'package/index.json': {} }),
      'exactly one package.json'
    )
  })

  for (const [what, content, message] of [
    ['a path as name', manifest('1.0.0', { name: '../x' }), 'package name'],
    ['a bad version', manifest('1.0'), 'package version'],
    ['no keyword', manifest('1.0.0', { keywords: ['x'] }), 'keywords']
  ] as const) {
    it(`rejects ${what}`, async function () {
      await expectRejection(await packPlugin(content), message)
    })
  }
})

describe('side-loading', function () {
  this.timeout(120000)

  let server: {
    stop: () => Promise<unknown>
    app: { config: { settings: object } }
  }
  let realFetch: typeof global.fetch
  let configDir: string
  let host: string
  let adminToken: string
  let readToken: string
  let release: { assetId: number; archive: Buffer }
  let onDownload: (() => void) | undefined

  function publish(assetId: number, archive: Buffer) {
    release = { assetId, archive }
  }

  // GitHub serves `release`; npm knows nothing, as for a private plugin
  function stubFetch() {
    realFetch = global.fetch
    global.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === `https://api.github.com/repos/${REPO}/releases/latest`) {
        return Promise.resolve(
          Response.json({
            assets: [
              {
                id: release.assetId,
                name: 'plugin.tgz',
                browser_download_url: 'https://github.test/plugin.tgz'
              }
            ]
          })
        )
      }
      if (url === 'https://github.test/plugin.tgz') {
        onDownload?.()
        return Promise.resolve(new Response(new Uint8Array(release.archive)))
      }
      if (url.startsWith('https://registry.npmjs.org/-/v1/search')) {
        return Promise.resolve(Response.json({ objects: [], total: 0 }))
      }
      if (url.startsWith('https://')) {
        return Promise.resolve(new Response('{}', { status: 404 }))
      }
      return realFetch(input, init)
    }) as typeof global.fetch
  }

  async function startServer() {
    const port = await freeport()
    host = `http://localhost:${port}`
    server = await startServerP(
      port,
      true,
      { settings: { interfaces: { plugins: true, wasm: false } } },
      {},
      configDir
    )
    adminToken = await getAdminToken(server)
    readToken = await getReadOnlyToken(server)
  }

  async function restartServer() {
    await server.stop()
    await startServer()
    await request('PUT', '/sideload/settings', { enabled: true })
  }

  before(async function () {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-sideload-test-'))
    stubFetch()
    await startServer()
  })

  after(async function () {
    if (server) await server.stop()
    if (realFetch) global.fetch = realFetch
    if (configDir) fs.rmSync(configDir, { recursive: true, force: true })
  })

  async function request(
    method: string,
    route: string,
    body?: object,
    token = adminToken
  ) {
    const res = await fetch(`${host}/skServer/appstore${route}`, {
      method,
      headers: {
        Cookie: `JAUTHENTICATION=${token}`,
        'Content-Type': 'application/json'
      },
      body: body && JSON.stringify(body)
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }

  const getStore = async () =>
    (await request('GET', '/available/')).body as Store

  async function settled(): Promise<Store> {
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
      const store = await getStore()
      if (
        !store.installing.some(
          (a) => a.isInstalling || a.isWaiting || a.isRemoving
        )
      ) {
        return store
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
    }
    throw new Error('operation did not finish')
  }

  const dependency = () =>
    JSON.parse(fs.readFileSync(path.join(configDir, 'package.json'), 'utf8'))
      .dependencies?.[PLUGIN]

  const archives = () =>
    fs
      .readdirSync(path.join(configDir, 'sideloaded'))
      .filter((file) => file.endsWith('.tgz'))

  it('is off until the admin enables it', async function () {
    publish(1, await packPlugin(manifest('1.0.0')))
    const res = await request('POST', '/sideload/install', { repo: REPO })
    expect(res.status).to.equal(403)
  })

  it('is closed to read-only users', async function () {
    const res = await request(
      'PUT',
      '/sideload/settings',
      { enabled: true },
      readToken
    )
    expect(res.status).to.equal(401)
  })

  it('does not let a failed install block the name', async function () {
    publish(
      1,
      await packPlugin(
        manifest('1.0.0', { dependencies: { missing: 'file:./nowhere.tgz' } })
      )
    )
    await request('PUT', '/sideload/settings', { enabled: true })
    await request('POST', '/sideload/install', { repo: REPO })
    await settled()

    const res = await request('POST', `/install/${PLUGIN}/1.0.0`)
    expect(res.status).to.equal(404)
    expect(archives()).to.deep.equal([])
  })

  it('installs the latest release', async function () {
    publish(1, await packPlugin(manifest('1.0.0')))
    const answers = await Promise.all(
      [1, 2].map(() => request('POST', '/sideload/install', { repo: REPO }))
    )
    // Asked for twice, as by two open tabs
    expect(answers.map((a) => a.status).sort()).to.deep.equal([200, 409])
    await settled()

    expect(dependency()).to.match(
      /^file:sideloaded\/boat__sideload-plugin-1\.0\.0-/
    )
    expect(archives()).to.have.length(1)
    expect(dependency()).to.contain(archives()[0])
    const pending = (await getStore()).installing.find((a) => a.name === PLUGIN)
    expect(pending?.sideloaded?.repo).to.equal(REPO)
  })

  it('lists it as installed after a restart', async function () {
    await restartServer()
    const listed = (await getStore()).installed.find((a) => a.name === PLUGIN)
    expect(listed?.sideloaded?.repo).to.equal(REPO)
    expect(listed?.installedVersion).to.equal('1.0.0')
  })

  it('knows the source when the server stops before npm reports', async function () {
    const store = createSideloadStore(configDir)
    const current = store.installed().get(PLUGIN)!
    const next = { ...current, version: '1.0.1', file: 'interrupted.tgz' }
    const packageJson = path.join(configDir, 'package.json')
    const original = fs.readFileSync(packageJson, 'utf8')
    try {
      store.begin(PLUGIN, next)
      fs.writeFileSync(packageJson, original.replace(current.file, next.file))
      expect(store.installed().get(PLUGIN)?.version).to.equal('1.0.1')
    } finally {
      fs.writeFileSync(packageJson, original)
      store.discard(PLUGIN, next.file)
    }
  })

  it('hides it from read-only users', async function () {
    const store = (await request('GET', '/available/', undefined, readToken))
      .body as Store
    expect(store.available.map((a) => a.name)).to.not.include(PLUGIN)
    const detail = await request(
      'GET',
      `/plugin/${PLUGIN}`,
      undefined,
      readToken
    )
    expect(detail.status).to.equal(404)
  })

  it('serves a detail page', async function () {
    const detail = await request('GET', `/plugin/${PLUGIN}`)
    expect(detail.status).to.equal(200)
    expect(detail.body.sideloaded.repo).to.equal(REPO)
  })

  it('refuses to install it from npm', async function () {
    const res = await request('POST', `/install/${PLUGIN}/9.0.0`)
    expect(res.status).to.equal(409)
  })

  it('offers a newer release and installs it', async function () {
    publish(2, await packPlugin(manifest('1.1.0')))
    await request('POST', '/refresh')
    let store = await getStore()
    for (let i = 0; i < POLL_ATTEMPTS && store.updates.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      store = await getStore()
    }
    expect(store.updates.map((a) => a.version)).to.deep.equal(['1.1.0'])

    const res = await request('POST', `/sideload/update/${PLUGIN}`)
    expect(res.status).to.equal(200)
    await settled()

    expect(dependency()).to.contain('1.1.0')
    expect(archives()).to.have.length(1)
  })

  it('rejects an update that changes the package name', async function () {
    publish(3, await packPlugin(manifest('2.0.0', { name: 'other-plugin' })))
    const res = await request('POST', `/sideload/update/${PLUGIN}`)
    expect(res.status).to.equal(400)
    expect(res.body.error).to.contain('instead of')
  })

  it('keeps the installed archive when an update fails', async function () {
    publish(
      4,
      await packPlugin(
        manifest('1.2.0', { dependencies: { missing: 'file:./nowhere.tgz' } })
      )
    )
    await request('POST', `/sideload/update/${PLUGIN}`)
    const store = await settled()

    expect(store.installing.find((a) => a.name === PLUGIN)?.installFailed).to.be
      .true
    expect(dependency()).to.contain('1.1.0')
    expect(archives()).to.have.length(1)
    expect(archives()[0]).to.contain('1.1.0')
  })

  it('does not replace a package that comes with the server', async function () {
    publish(5, await packPlugin(manifest('1.0.0', { name: 'express' })))
    const res = await request('POST', '/sideload/install', { repo: REPO })
    expect(res.status).to.equal(403)
  })

  it('does not replace a package installed otherwise', async function () {
    const packageJson = path.join(configDir, 'package.json')
    const original = fs.readFileSync(packageJson, 'utf8')
    const changed = JSON.parse(original)
    changed.dependencies['from-npm'] = '^1.0.0'
    fs.writeFileSync(packageJson, JSON.stringify(changed))
    try {
      publish(6, await packPlugin(manifest('1.0.0', { name: 'from-npm' })))
      const res = await request('POST', '/sideload/install', { repo: REPO })
      expect(res.status).to.equal(409)
      expect(res.body.error).to.contain('remove it first')
    } finally {
      fs.writeFileSync(packageJson, original)
    }
  })

  it('does not install what is removed while it downloads', async function () {
    publish(7, await packPlugin(manifest('1.3.0')))
    const records = path.join(configDir, 'sideloaded', 'sideloaded.json')
    const original = fs.readFileSync(records, 'utf8')
    onDownload = () => fs.writeFileSync(records, '{}')
    try {
      const res = await request('POST', `/sideload/update/${PLUGIN}`)
      expect(res.status).to.equal(409)
    } finally {
      onDownload = undefined
      fs.writeFileSync(records, original)
    }
    expect(archives()).to.have.length(1)
  })

  it('removes the package and its archive', async function () {
    const res = await request('POST', `/remove/${PLUGIN}`)
    expect(res.status).to.equal(200)
    await settled()

    expect(dependency()).to.equal(undefined)
    expect(archives()).to.deep.equal([])
  })
})
