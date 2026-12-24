import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createCache } from '../../dist/appstore/cache.js'
import type { PluginDetailPayload } from '../../dist/appstore/types.js'

const tmpDirs: string[] = []

function holdFirstRename() {
  const rename = fs.promises.rename
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let enter = () => {}
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  let held = false
  fs.promises.rename = (async (...args: Parameters<typeof rename>) => {
    if (!held) {
      held = true
      enter()
      await released
    }
    return rename(...args)
  }) as typeof rename
  return {
    entered,
    release,
    restore: () => {
      fs.promises.rename = rename
    }
  }
}

// The second operation waits for the held one by design, so there is no
// event to await: give it the time it would need to finish if it did not.
// Fails instead of hanging when the write finishes without renaming.
function renameEntered(
  rename: { entered: Promise<void> },
  write: Promise<void>
) {
  return Promise.race([
    rename.entered,
    write.then(() => {
      throw new Error('write finished without renaming')
    })
  ])
}

function settled(operation: Promise<void>) {
  return Promise.race([
    operation,
    new Promise((resolve) => setTimeout(resolve, 20))
  ])
}
function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appstore-cache-test-'))
  tmpDirs.push(dir)
  return dir
}

function samplePayload(name: string): PluginDetailPayload {
  return {
    name,
    version: '1.0.0',
    screenshots: [],
    official: false,
    deprecated: false,
    readme: '# hi',
    changelog: '',
    requires: [],
    recommends: [],
    readmeFormat: 'markdown',
    changelogFormat: 'synthesized',
    fetchedAt: Date.now(),
    fromCache: false
  }
}

describe('appstore/cache', () => {
  afterEach(() => {
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('writes and reads the list snapshot', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    await cache.writeList({ available: [1, 2] })
    const back = await cache.readList<{ available: number[] }>()
    expect(back?.payload.available).to.deep.equal([1, 2])
    expect(back?.writtenAt).to.be.a('number')
  })

  it('returns undefined when list cache missing', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    expect(await cache.readList()).to.equal(undefined)
  })

  it('invalidates list cache', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    await cache.writeList({ x: 1 })
    await cache.invalidateList()
    expect(await cache.readList()).to.equal(undefined)
  })

  it('does not bring back a list invalidated while it was written', async () => {
    const cache = createCache(tmpDir())
    const rename = holdFirstRename()
    try {
      const write = cache.writeList({ old: true })
      await renameEntered(rename, write)
      const invalidate = cache.invalidateList()
      await settled(invalidate)
      rename.release()
      await Promise.all([write, invalidate])
    } finally {
      rename.release()
      rename.restore()
    }
    expect(await cache.readList()).to.equal(undefined)
  })

  it('does not replace a newer list with an older write', async () => {
    const cache = createCache(tmpDir())
    const rename = holdFirstRename()
    try {
      const older = cache.writeList({ version: 'a' })
      await renameEntered(rename, older)
      const newer = cache.writeList({ version: 'b' })
      await settled(newer)
      rename.release()
      await Promise.all([older, newer])
    } finally {
      rename.release()
      rename.restore()
    }
    const back = await cache.readList<{ version: string }>()
    expect(back?.payload.version).to.equal('b')
  })

  it('does not bring back a detail invalidated while it was written', async () => {
    const cache = createCache(tmpDir())
    const rename = holdFirstRename()
    try {
      const write = cache.writePluginDetail(samplePayload('signalk-a'), true)
      await renameEntered(rename, write)
      const invalidate = cache.invalidatePluginDetail('signalk-a')
      await settled(invalidate)
      rename.release()
      await Promise.all([write, invalidate])
    } finally {
      rename.release()
      rename.restore()
    }
    expect(await cache.readPluginDetail('signalk-a')).to.equal(undefined)
  })

  it('evicts a detail another cache of the directory was writing', async () => {
    const dir = tmpDir()
    const writer = createCache(dir)
    const evicter = createCache(dir)
    const rename = holdFirstRename()
    const heldRename = fs.promises.rename
    const rm = fs.promises.rm
    let renamed = false
    const rmAfterRename: boolean[] = []
    fs.promises.rename = (async (...args: Parameters<typeof heldRename>) => {
      await heldRename(...args)
      renamed = true
    }) as typeof heldRename
    fs.promises.rm = (async (...args: Parameters<typeof rm>) => {
      rmAfterRename.push(renamed)
      return rm(...args)
    }) as typeof rm
    try {
      const write = writer.writePluginDetail(samplePayload('signalk-a'), true)
      await renameEntered(rename, write)
      const invalidate = evicter.invalidatePluginDetail('signalk-a')
      await settled(invalidate)
      rename.release()
      await Promise.all([write, invalidate])
    } finally {
      fs.promises.rm = rm
      rename.release()
      rename.restore()
    }
    expect(rmAfterRename).to.deep.equal([true])
    expect(await evicter.readPluginDetail('signalk-a')).to.equal(undefined)
  })

  it('retains installed plugin detail indefinitely', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const payload = samplePayload('signalk-example')
    await cache.writePluginDetail(payload, true)
    const file = path.join(
      dir,
      'appstore-cache',
      'plugins',
      'signalk-example',
      'detail.json'
    )
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.writtenAt = Date.now() - 30 * 24 * 3600 * 1000 // 30 days ago
    fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
    const back = await cache.readPluginDetail('signalk-example')
    expect(back?.payload.name).to.equal('signalk-example')
  })

  it('expires non-installed plugin detail after TTL', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const payload = samplePayload('signalk-other')
    await cache.writePluginDetail(payload, false)
    const file = path.join(
      dir,
      'appstore-cache',
      'plugins',
      'signalk-other',
      'detail.json'
    )
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    raw.writtenAt = Date.now() - 10 * 60 * 60 * 1000 // 10 hours ago
    fs.writeFileSync(file, JSON.stringify(raw), 'utf8')
    expect(await cache.readPluginDetail('signalk-other')).to.equal(undefined)
  })

  it('safely stores scoped package names', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const payload = samplePayload('@signalk/foo')
    await cache.writePluginDetail(payload, true)
    expect(
      (await cache.readPluginDetail('@signalk/foo'))?.payload.name
    ).to.equal('@signalk/foo')
  })

  it('marks cached detail payloads with fromCache=true', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    const payload = samplePayload('x')
    await cache.writePluginDetail(payload, true)
    const back = await cache.readPluginDetail('x')
    expect(back?.payload.fromCache).to.equal(true)
  })

  it('invalidates a specific plugin detail', async () => {
    const dir = tmpDir()
    const cache = createCache(dir)
    await cache.writePluginDetail(samplePayload('x'), true)
    await cache.invalidatePluginDetail('x')
    expect(await cache.readPluginDetail('x')).to.equal(undefined)
  })
})
