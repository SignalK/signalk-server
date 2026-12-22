import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createNpmMetadataClient } from '../../dist/appstore/npm-metadata.js'
import { withFetch } from './fetch-stub'

const tmpDirs: string[] = []
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appstore-npmmeta-'))
  tmpDirs.push(dir)
  return dir
}

const SEVEN_HOURS_MS = 7 * 60 * 60 * 1000

function writeCached(dir: string, writtenAt: number, signalk: object) {
  fs.mkdirSync(path.join(dir, 'npm-metadata'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'npm-metadata', 'signalk-foo@1.0.0.json'),
    JSON.stringify({
      writtenAt,
      payload: { name: 'signalk-foo', version: '1.0.0', signalk }
    })
  )
}

const json = (body: object) =>
  new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' }
  })

describe('appstore/npm-metadata client', () => {
  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('serves a fresh cache entry without asking the registry', async () => {
    const dir = tmpDir()
    writeCached(dir, Date.now(), { displayName: 'Cached' })
    await withFetch(
      () => json({}),
      async (calls) => {
        const meta = await createNpmMetadataClient(dir).get(
          'signalk-foo',
          '1.0.0'
        )
        expect(meta?.signalk?.displayName).to.equal('Cached')
        expect(calls).to.deep.equal([])
      }
    )
  })

  it('lets other work run while it reads the cache', async () => {
    const dir = tmpDir()
    writeCached(dir, Date.now(), { displayName: 'Cached' })
    const order: string[] = []
    setImmediate(() => order.push('other work'))
    await withFetch(
      () => json({}),
      async () => {
        await createNpmMetadataClient(dir).get('signalk-foo', '1.0.0')
        order.push('read done')
      }
    )
    expect(order).to.deep.equal(['other work', 'read done'])
  })

  it('falls back to an expired entry when the registry is unreachable', async () => {
    const dir = tmpDir()
    writeCached(dir, Date.now() - SEVEN_HOURS_MS, { displayName: 'Stale' })
    await withFetch(
      () => new Response('', { status: 503 }),
      async () => {
        const meta = await createNpmMetadataClient(dir).get(
          'signalk-foo',
          '1.0.0'
        )
        expect(meta?.signalk?.displayName).to.equal('Stale')
      }
    )
  })

  it('stores a fetched entry without leaving temporary files', async () => {
    const dir = tmpDir()
    await withFetch(
      () =>
        json({
          name: 'signalk-foo',
          version: '1.0.0',
          signalk: { displayName: 'Fetched' }
        }),
      async () => {
        await createNpmMetadataClient(dir).get('signalk-foo', '1.0.0')
      }
    )
    expect(fs.readdirSync(path.join(dir, 'npm-metadata'))).to.deep.equal([
      'signalk-foo@1.0.0.json'
    ])
  })

  it('returns fetched metadata when it cannot be stored', async () => {
    const dir = tmpDir()
    const realRename = fs.promises.rename
    const realRm = fs.promises.rm
    const denied = async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
    }
    fs.promises.rename = denied as typeof fs.promises.rename
    fs.promises.rm = denied as typeof fs.promises.rm
    try {
      await withFetch(
        () =>
          json({
            name: 'signalk-foo',
            version: '1.0.0',
            signalk: { displayName: 'Fetched' }
          }),
        async () => {
          const meta = await createNpmMetadataClient(dir).get(
            'signalk-foo',
            '1.0.0'
          )
          expect(meta?.signalk?.displayName).to.equal('Fetched')
        }
      )
    } finally {
      fs.promises.rename = realRename
      fs.promises.rm = realRm
    }
  })

  it('stores an entry whose file name is near the length limit', async () => {
    const dir = tmpDir()
    const name = `signalk-${'x'.repeat(230)}`
    await withFetch(
      () => json({ name, version: '1.0.0', signalk: { displayName: 'Long' } }),
      async () => {
        await createNpmMetadataClient(dir).get(name, '1.0.0')
      }
    )
    expect(fs.readdirSync(path.join(dir, 'npm-metadata'))).to.deep.equal([
      `${name}@1.0.0.json`
    ])
  })

  it('asks the registry when a refresh lands during a cache read', async () => {
    const dir = tmpDir()
    writeCached(dir, Date.now(), { displayName: 'Before refresh' })
    const client = createNpmMetadataClient(dir)
    const realReadFile = fs.promises.readFile
    fs.promises.readFile = (async (
      ...args: Parameters<typeof realReadFile>
    ) => {
      const content = await realReadFile(...args)
      void client.invalidate()
      return content
    }) as typeof realReadFile
    try {
      await withFetch(
        () =>
          json({
            name: 'signalk-foo',
            version: '1.0.0',
            signalk: { displayName: 'After refresh' }
          }),
        async () => {
          const meta = await client.get('signalk-foo', '1.0.0')
          expect(meta?.signalk?.displayName).to.equal('After refresh')
        }
      )
    } finally {
      fs.promises.readFile = realReadFile
    }
  })

  it('does not store a fetch that a refresh overtook', async () => {
    const dir = tmpDir()
    const client = createNpmMetadataClient(dir)
    await withFetch(
      async () => {
        await client.invalidate()
        return json({ name: 'signalk-foo', version: '1.0.0', signalk: {} })
      },
      async () => {
        await client.get('signalk-foo', '1.0.0')
      }
    )
    expect(fs.existsSync(path.join(dir, 'npm-metadata'))).to.equal(false)
  })
})
