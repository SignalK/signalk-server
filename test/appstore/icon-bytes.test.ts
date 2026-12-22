import { expect } from 'chai'
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { createIconBytesCache } from '../../dist/appstore/icon-bytes.js'
import { redirectTo, withFetch } from './fetch-stub'

const tmpDirs: string[] = []
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appstore-iconbytes-'))
  tmpDirs.push(dir)
  return dir
}

function writeIcon(root: string, filename: string) {
  fs.mkdirSync(path.join(root, 'icon-bytes'), { recursive: true })
  fs.writeFileSync(path.join(root, 'icon-bytes', filename), 'x')
}

describe('appstore/icon-bytes cache', () => {
  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('returns undefined when nothing is stored', async () => {
    expect(await createIconBytesCache(tmpDir()).read('signalk-foo')).to.equal(
      undefined
    )
  })

  it('reports the version the stored icon was downloaded for', async () => {
    const dir = tmpDir()
    writeIcon(dir, 'signalk-foo@0.10.1.svg')
    const stored = await createIconBytesCache(dir).read('signalk-foo')
    expect(stored?.version).to.equal('0.10.1')
    expect(stored?.contentType).to.equal('image/svg+xml')
  })

  it('finds the icon a download put in place after the listing', async () => {
    const dir = tmpDir()
    writeIcon(dir, 'signalk-foo@1.0.0.png')
    const icons = path.join(dir, 'icon-bytes')
    const stat = fs.promises.stat
    let replaced = false
    fs.promises.stat = (async (...args: Parameters<typeof stat>) => {
      if (!replaced) {
        replaced = true
        fs.writeFileSync(path.join(icons, 'signalk-foo@1.1.0.png'), 'y')
        fs.unlinkSync(path.join(icons, 'signalk-foo@1.0.0.png'))
      }
      return stat(...args)
    }) as typeof stat
    try {
      const stored = await createIconBytesCache(dir).read('signalk-foo')
      expect(stored?.version).to.equal('1.1.0')
    } finally {
      fs.promises.stat = stat
    }
  })

  it('reports the version for scoped packages', async () => {
    const dir = tmpDir()
    writeIcon(dir, '@scope__signalk-foo@1.2.3.png')
    const stored = await createIconBytesCache(dir).read('@scope/signalk-foo')
    expect(stored?.version).to.equal('1.2.3')
  })

  it('reports a prerelease version containing dots and dashes', async () => {
    const dir = tmpDir()
    writeIcon(dir, 'signalk-foo@1.0.0-beta.2.svg')
    expect(
      (await createIconBytesCache(dir).read('signalk-foo'))?.version
    ).to.equal('1.0.0-beta.2')
  })

  it('does not match a different package sharing a name prefix', async () => {
    const dir = tmpDir()
    writeIcon(dir, 'signalk-foo-extra@1.0.0.svg')
    expect(await createIconBytesCache(dir).read('signalk-foo')).to.equal(
      undefined
    )
  })

  describe('snapshot', () => {
    it('is empty when no icon directory exists', async () => {
      const snapshot = await createIconBytesCache(tmpDir()).snapshot()
      expect(snapshot.version('signalk-foo')).to.equal(undefined)
    })

    it('gives the version of each stored icon from one listing', async () => {
      const dir = tmpDir()
      writeIcon(dir, 'signalk-foo@0.10.1.svg')
      writeIcon(dir, '@scope__signalk-bar@1.0.0-beta.2.png')
      writeIcon(dir, 'signalk-foo-extra@3.0.0.svg')
      const snapshot = await createIconBytesCache(dir).snapshot()
      expect(snapshot.version('signalk-foo')).to.equal('0.10.1')
      expect(snapshot.version('@scope/signalk-bar')).to.equal('1.0.0-beta.2')
      expect(snapshot.version('signalk-foo-extra')).to.equal('3.0.0')
      expect(snapshot.version('signalk-missing')).to.equal(undefined)
    })

    it('takes the newest file when two versions are left', async () => {
      const dir = tmpDir()
      writeIcon(dir, 'signalk-foo@1.0.0.svg')
      writeIcon(dir, 'signalk-foo@2.0.0.svg')
      const old = new Date(Date.now() - 60_000)
      fs.utimesSync(
        path.join(dir, 'icon-bytes', 'signalk-foo@2.0.0.svg'),
        old,
        old
      )
      const snapshot = await createIconBytesCache(dir).snapshot()
      expect(snapshot.version('signalk-foo')).to.equal('1.0.0')
    })

    it('records a download without reading the directory again', async () => {
      const dir = tmpDir()
      const snapshot = await createIconBytesCache(dir).snapshot()
      snapshot.record('@scope/signalk-foo', '2.0.0')
      expect(snapshot.version('@scope/signalk-foo')).to.equal('2.0.0')
    })

    it('ignores files still being written', async () => {
      const dir = tmpDir()
      writeIcon(dir, '.1234.abc.tmp')
      const snapshot = await createIconBytesCache(dir).snapshot()
      expect(snapshot.version('.1234.abc')).to.equal(undefined)
    })
  })

  it('invalidate removes every stored icon', async () => {
    const dir = tmpDir()
    writeIcon(dir, 'signalk-foo@1.0.0.svg')
    const cache = createIconBytesCache(dir)
    await cache.invalidate()
    expect(await cache.read('signalk-foo')).to.equal(undefined)
  })

  describe('download', () => {
    const svgFor = (url: string) =>
      new Response(`<svg id="${url}" />`, {
        headers: { 'content-type': 'image/svg+xml' }
      })

    it('replaces the previous version rather than accumulating icons', async () => {
      const dir = tmpDir()
      const cache = createIconBytesCache(dir)

      await withFetch(svgFor, async () => {
        await cache.download(
          'signalk-foo',
          '1.0.0',
          'https://unpkg.com/signalk-foo@1.0.0/icon.svg'
        )
        expect((await cache.read('signalk-foo'))?.version).to.equal('1.0.0')

        await cache.download(
          'signalk-foo',
          '2.0.0',
          'https://unpkg.com/signalk-foo@2.0.0/icon.svg'
        )
      })
      const stored = await cache.read('signalk-foo')
      expect(stored?.version).to.equal('2.0.0')
      expect(fs.readFileSync(stored!.path, 'utf8')).to.contain(
        'signalk-foo@2.0.0'
      )
      expect(fs.readdirSync(path.join(dir, 'icon-bytes'))).to.deep.equal([
        'signalk-foo@2.0.0.svg'
      ])
    })

    describe('with an image server off the CDN', () => {
      let server: http.Server
      let origin: string
      let hits: string[]

      beforeEach(async () => {
        hits = []
        server = http.createServer((req, res) => {
          hits.push(req.url ?? '')
          res.writeHead(200, { 'content-type': 'image/png' })
          res.end('internal')
        })
        await new Promise<void>((resolve) =>
          server.listen(0, '127.0.0.1', resolve)
        )
        const addr = server.address() as { port: number }
        origin = `http://127.0.0.1:${addr.port}`
      })

      afterEach(async () => {
        await new Promise((resolve) => server.close(resolve))
      })

      it('does not request it', async () => {
        const cache = createIconBytesCache(tmpDir())

        const stored = await cache.download(
          'evil-plugin',
          '1.0.0',
          `${origin}/latest/meta-data/iam`
        )

        expect(stored).to.equal(null)
        expect(hits).to.deep.equal([])
        expect(await cache.read('evil-plugin')).to.equal(undefined)
      })

      it('does not follow a CDN redirect to it', async () => {
        const cache = createIconBytesCache(tmpDir())
        const realFetch = globalThis.fetch
        const target = `${origin}/secret.png`

        // A stubbed fetch has no built-in redirect handling, so stand in for
        // it: only a caller that asked for manual redirects sees the 302.
        const cdnRedirectingToTarget = (url: string, init?: RequestInit) => {
          if (!url.startsWith('https://unpkg.com/')) return realFetch(url, init)
          return init?.redirect === 'manual'
            ? redirectTo(target)
            : realFetch(target, init)
        }

        await withFetch(cdnRedirectingToTarget, async () => {
          const stored = await cache.download(
            'evil-plugin',
            '1.0.0',
            'https://unpkg.com/evil-plugin@1.0.0/icon.png'
          )
          expect(stored).to.equal(null)
        })
        expect(hits).to.deep.equal([])
        expect(await cache.read('evil-plugin')).to.equal(undefined)
      })
    })
  })
})
