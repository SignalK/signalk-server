import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createCache } from '../../dist/appstore/cache.js'
import { buildOfflineResponse } from '../../dist/appstore/offline.js'

const tmpDirs: string[] = []
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appstore-offline-test-'))
  tmpDirs.push(dir)
  return dir
}

describe('appstore/offline', () => {
  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns cached list when available and marks storeAvailable=false', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    await cache.writeList({ available: [{ name: 'pkg' }], installed: [] })
    const app = { plugins: [] }
    const r = await buildOfflineResponse(app, cache)
    expect(r.storeAvailable).to.equal(false)
    expect(r.fromCache).to.equal(true)
    expect(r.available).to.deep.equal([{ name: 'pkg' }])
  })

  it('builds a minimal response from local plugins when no cache exists', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const app = {
      plugins: [
        { packageName: 'signalk-x', version: '1.0.0', id: 'x' },
        { packageName: 'signalk-y', version: '2.0.0', id: 'y' }
      ],
      webapps: [{ name: 'signalk-web', version: '3.0.0' }]
    }
    const r = (await buildOfflineResponse(app, cache)) as Record<
      string,
      unknown
    >
    expect(r.storeAvailable).to.equal(false)
    expect(r.fromCache).to.equal(false)
    const installed = r.installed as Array<{ name: string; isPlugin: boolean }>
    expect(installed).to.have.length(3)
    expect(installed.find((i) => i.name === 'signalk-x')?.isPlugin).to.equal(
      true
    )
    expect(installed.find((i) => i.name === 'signalk-web')?.isPlugin).to.equal(
      false
    )
  })

  it('marks installed WASM plugins as plugins and as WASM', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const app = {
      plugins: [
        { packageName: 'signalk-node', version: '1.0.0', id: 'node' },
        {
          packageName: 'signalk-wasm',
          version: '1.0.0',
          id: 'wasm',
          type: 'wasm'
        }
      ]
    }
    const r = (await buildOfflineResponse(app, cache)) as Record<
      string,
      unknown
    >
    const installed = r.installed as Array<{
      name: string
      isPlugin: boolean
      isWasm: boolean
    }>
    const wasm = installed.find((i) => i.name === 'signalk-wasm')
    expect(wasm?.isPlugin).to.equal(true)
    expect(wasm?.isWasm).to.equal(true)
    expect(installed.find((i) => i.name === 'signalk-node')?.isWasm).to.equal(
      false
    )
  })

  it('deduplicates across plugins/webapps/addons', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const app = {
      plugins: [{ packageName: 'same', version: '1.0.0' }],
      addons: [{ name: 'same', version: '1.0.0' }]
    }
    const r = (await buildOfflineResponse(app, cache)) as Record<
      string,
      unknown
    >
    expect((r.installed as unknown[]).length).to.equal(1)
  })

  it('skips entries with no name', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const app = {
      plugins: [{ version: '1.0.0' }]
    }
    const r = (await buildOfflineResponse(app, cache)) as Record<
      string,
      unknown
    >
    expect((r.installed as unknown[]).length).to.equal(0)
  })
})
