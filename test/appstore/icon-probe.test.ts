import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  createIconProbeCache as createCache,
  probeIconUrl
} from '../../dist/appstore/icon-probe.js'

const tmpDirs: string[] = []
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appstore-iconprobe-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

function snapshotIn(dir: string) {
  return createCache(dir).read()
}

describe('appstore/icon-probe cache', () => {
  it('returns undefined for unknown entries', async () => {
    const snapshot = await snapshotIn(tmpDir())
    expect(snapshot.get('@signalk/foo', '1.0.0', './icon.svg')).to.equal(
      undefined
    )
  })

  it('keeps saved results for later snapshots', async () => {
    const dir = tmpDir()
    const a = await snapshotIn(dir)
    const url = 'https://unpkg.com/@signalk/foo@1.0.0/public/icon.svg'
    a.set('@signalk/foo', '1.0.0', './icon.svg', url)
    await a.save()
    const b = await snapshotIn(dir)
    expect(b.get('@signalk/foo', '1.0.0', './icon.svg')).to.equal(url)
  })

  it('writes nothing until save()', async () => {
    const dir = tmpDir()
    const snapshot = await snapshotIn(dir)
    const file = path.join(dir, 'iconUrls.json')
    for (let i = 0; i < 50; i++) {
      snapshot.set('pkg', '1.0.0', `./icon-${i}.svg`, `url-${i}`)
    }
    expect(fs.existsSync(file)).to.equal(false)
    await snapshot.save()
    const written = JSON.parse(fs.readFileSync(file, 'utf8'))
    expect(Object.keys(written)).to.have.lengthOf(50)
  })

  it('keeps the results of two passes saving one after the other', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const [a, b] = await Promise.all([cache.read(), cache.read()])
    a.set('a', '1.0.0', './x', 'url-a')
    b.set('b', '1.0.0', './x', 'url-b')
    await Promise.all([a.save(), b.save()])
    const later = await cache.read()
    expect(later.get('a', '1.0.0', './x')).to.equal('url-a')
    expect(later.get('b', '1.0.0', './x')).to.equal('url-b')
  })

  it('does not replay an earlier save of a shared snapshot', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const [shared, single] = await Promise.all([cache.read(), cache.read()])
    shared.set('a', '1.0.0', './x', null)
    await shared.save()
    single.set('a', '1.0.0', './x', 'url-a')
    await single.save()
    shared.set('b', '1.0.0', './x', 'url-b')
    await shared.save()
    const later = await cache.read()
    expect(later.get('a', '1.0.0', './x')).to.equal('url-a')
    expect(later.get('b', '1.0.0', './x')).to.equal('url-b')
  })

  it('keeps the later probe when an earlier one saves last', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const [background, detail] = await Promise.all([cache.read(), cache.read()])
    const now = Date.now
    try {
      Date.now = () => now() - 1000
      background.set('a', '1.0.0', './x', null)
      Date.now = now
      detail.set('a', '1.0.0', './x', 'url-a')
    } finally {
      Date.now = now
    }
    await detail.save()
    await background.save()
    const later = await cache.read()
    expect(later.get('a', '1.0.0', './x')).to.equal('url-a')
  })

  it('keeps the later probe recorded in the same millisecond', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const [background, detail] = await Promise.all([cache.read(), cache.read()])
    const now = Date.now
    const fixed = now()
    Date.now = () => fixed
    try {
      background.set('a', '1.0.0', './x', null)
      detail.set('a', '1.0.0', './x', 'url-a')
    } finally {
      Date.now = now
    }
    await detail.save()
    await background.save()
    const later = await cache.read()
    expect(later.get('a', '1.0.0', './x')).to.equal('url-a')
  })

  it('keeps stored entries when a save cannot read the file', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const first = await cache.read()
    first.set('a', '1.0.0', './x', 'url-a')
    await first.save()
    const second = await cache.read()
    second.set('b', '1.0.0', './x', 'url-b')
    const readFile = fs.promises.readFile
    fs.promises.readFile = (async () => {
      throw Object.assign(new Error('EIO'), { code: 'EIO' })
    }) as typeof readFile
    try {
      await second.save()
    } finally {
      fs.promises.readFile = readFile
    }
    const later = await cache.read()
    expect(later.get('a', '1.0.0', './x')).to.equal('url-a')
  })

  it('does not write back a pass that a refresh overtook', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const snapshot = await cache.read()
    snapshot.set('pkg', '1.0.0', './icon.svg', 'url')
    await cache.invalidate()
    await snapshot.save()
    expect(fs.existsSync(path.join(dir, 'iconUrls.json'))).to.equal(false)
  })

  it('removes a save still running when a refresh comes in', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const snapshot = await cache.read()
    snapshot.set('pkg', '1.0.0', './icon.svg', 'url')
    const realRename = fs.promises.rename
    let renaming: () => void = () => undefined
    const renameStarted = new Promise<void>((started) => {
      fs.promises.rename = (async (...args: Parameters<typeof realRename>) => {
        started()
        // Hold the save between its generation check and its publication.
        await new Promise<void>((release) => {
          renaming = release
        })
        return realRename(...args)
      }) as typeof realRename
    })
    try {
      const saved = snapshot.save()
      await renameStarted
      const invalidated = cache.invalidate()
      renaming()
      await Promise.all([saved, invalidated])
    } finally {
      fs.promises.rename = realRename
    }
    expect(fs.existsSync(path.join(dir, 'iconUrls.json'))).to.equal(false)
  })

  it('distinguishes null from undefined (null = probed, 404)', async () => {
    const snapshot = await snapshotIn(tmpDir())
    snapshot.set('@signalk/foo', '1.0.0', './icon.svg', null)
    const result = snapshot.get('@signalk/foo', '1.0.0', './icon.svg')
    expect(result).to.equal(null)
    expect(result).not.to.equal(undefined)
  })

  it('keys by package + version + declared path independently', async () => {
    const snapshot = await snapshotIn(tmpDir())
    snapshot.set('a', '1.0.0', './x', 'url-a')
    snapshot.set('a', '2.0.0', './x', 'url-b')
    snapshot.set('b', '1.0.0', './x', 'url-c')
    snapshot.set('a', '1.0.0', './y', 'url-d')
    expect(snapshot.get('a', '1.0.0', './x')).to.equal('url-a')
    expect(snapshot.get('a', '2.0.0', './x')).to.equal('url-b')
    expect(snapshot.get('b', '1.0.0', './x')).to.equal('url-c')
    expect(snapshot.get('a', '1.0.0', './y')).to.equal('url-d')
  })

  it('invalidate() removes the file', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const snapshot = await cache.read()
    snapshot.set('a', '1.0.0', './x', 'url')
    await snapshot.save()
    await cache.invalidate()
    const other = await createCache(dir).read()
    expect(other.get('a', '1.0.0', './x')).to.equal(undefined)
  })
})

type FetchLike = (
  input: string | URL,
  init?: { method?: string }
) => Promise<Response>

function withStubbedFetch(
  handler: (url: string) => { ok: boolean; status?: number },
  fn: () => Promise<void>
): Promise<void> {
  const original = globalThis.fetch
  const stub: FetchLike = async (input) => {
    const url = typeof input === 'string' ? input : input.toString()
    const r = handler(url)
    return {
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 404)
    } as Response
  }
  ;(globalThis as unknown as { fetch: FetchLike }).fetch = stub
  return fn().finally(() => {
    ;(globalThis as unknown as { fetch: typeof original }).fetch = original
  })
}

describe('appstore/icon-probe probeIconUrl', () => {
  it('returns the declared URL when it HEADs 200', async () => {
    const cache = await snapshotIn(tmpDir())
    await withStubbedFetch(
      () => ({ ok: true }),
      async () => {
        const r = await probeIconUrl('@signalk/x', '1.0.0', './icon.svg', cache)
        expect(r).to.equal('https://unpkg.com/@signalk/x@1.0.0/icon.svg')
      }
    )
  })

  it('preserves subpath under ./public/ when declared path 404s (freeboard-sk case)', async () => {
    const cache = await snapshotIn(tmpDir())
    const target =
      'https://unpkg.com/@signalk/freeboard-sk@2.21.0/public/assets/icons/icon-72x72.png'
    await withStubbedFetch(
      (url) => ({ ok: url === target }),
      async () => {
        const r = await probeIconUrl(
          '@signalk/freeboard-sk',
          '2.21.0',
          './assets/icons/icon-72x72.png',
          cache
        )
        expect(r).to.equal(target)
      }
    )
  })

  it('falls back to basename under ./public/ for flat layouts (app-dock case)', async () => {
    const cache = await snapshotIn(tmpDir())
    const target =
      'https://unpkg.com/@signalk/app-dock@1.0.0/public/app-icon.svg'
    await withStubbedFetch(
      (url) => ({ ok: url === target }),
      async () => {
        const r = await probeIconUrl(
          '@signalk/app-dock',
          '1.0.0',
          './app-icon.svg',
          cache
        )
        expect(r).to.equal(target)
      }
    )
  })

  it('returns null when no candidate works and caches the negative', async () => {
    const cache = await snapshotIn(tmpDir())
    await withStubbedFetch(
      () => ({ ok: false, status: 404 }),
      async () => {
        const r = await probeIconUrl(
          '@signalk/missing',
          '1.0.0',
          './icon.svg',
          cache
        )
        expect(r).to.equal(null)
        expect(cache.get('@signalk/missing', '1.0.0', './icon.svg')).to.equal(
          null
        )
      }
    )
  })

  it('resolves absolute URLs to null without fetching them', async () => {
    const cache = await snapshotIn(tmpDir())
    let called = false
    await withStubbedFetch(
      () => {
        called = true
        return { ok: true }
      },
      async () => {
        for (const declared of [
          'https://example.com/icon.svg',
          'http://127.0.0.1:3000/icon.png',
          '//example.com/icon.svg',
          'data:image/svg+xml,<svg/>'
        ]) {
          expect(
            await probeIconUrl('x', '1', declared, cache),
            declared
          ).to.equal(null)
          expect(cache.get('x', '1', declared), declared).to.equal(undefined)
        }
        expect(called).to.equal(false)
      }
    )
  })
})
