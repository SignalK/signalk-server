import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { atomicWriteFile } from './files'

describe('atomicWriteFile', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('keeps the last of many overlapping writes and no temporary file', async () => {
    const OVERLAPPING_WRITES = 25
    const file = path.join(dir, 'config.json')

    await Promise.all(
      Array.from({ length: OVERLAPPING_WRITES }, (_, i) =>
        atomicWriteFile(file, `content-${i}`)
      )
    )

    expect(fs.readFileSync(file, 'utf8')).to.equal(
      `content-${OVERLAPPING_WRITES - 1}`
    )
    expect(fs.readdirSync(dir)).to.deep.equal(['config.json'])
  })

  it('orders writes to one file however it is named', async () => {
    const file = path.join(dir, 'config.json')

    await Promise.all([
      atomicWriteFile(file, 'first'),
      atomicWriteFile(path.join(dir, '.', 'config.json'), 'second')
    ])

    expect(fs.readFileSync(file, 'utf8')).to.equal('second')
  })

  it('keeps writes to different files independent', async () => {
    const a = path.join(dir, 'a.json')
    const b = path.join(dir, 'b.json')

    await Promise.all([
      atomicWriteFile(a, 'a-1'),
      atomicWriteFile(b, 'b-1'),
      atomicWriteFile(a, 'a-2')
    ])

    expect(fs.readFileSync(a, 'utf8')).to.equal('a-2')
    expect(fs.readFileSync(b, 'utf8')).to.equal('b-1')
  })

  it('writes a file whose name is as long as the file system allows', async () => {
    const file = path.join(dir, 'x'.repeat(255))

    await atomicWriteFile(file, 'content')

    expect(fs.readFileSync(file, 'utf8')).to.equal('content')
  })

  it('writes binary data', async () => {
    const file = path.join(dir, 'data.bin')
    const data = Uint8Array.from([0, 1, 254, 255])

    await atomicWriteFile(file, data)

    expect([...fs.readFileSync(file)]).to.deep.equal([...data])
  })

  it('keeps the permissions of the file it replaces', async function () {
    if (process.platform === 'win32') {
      this.skip()
    }
    const file = path.join(dir, 'secret.json')
    fs.writeFileSync(file, 'old', { mode: 0o600 })
    fs.chmodSync(file, 0o600)

    await atomicWriteFile(file, 'new')

    expect(fs.statSync(file).mode & 0o777).to.equal(0o600)
    expect(fs.readFileSync(file, 'utf8')).to.equal('new')
  })

  it('puts the temporary file in the directory it is given', async () => {
    const file = path.join(dir, 'config.json')
    const tmpDir = path.join(dir, 'tmp')

    try {
      await atomicWriteFile(file, 'content', { tmpDir })
      expect.fail('expected the write to reject without its tmpDir')
    } catch (err) {
      expect(path.dirname((err as NodeJS.ErrnoException).path ?? '')).to.equal(
        tmpDir
      )
    }

    fs.mkdirSync(tmpDir)
    await atomicWriteFile(file, 'content', { tmpDir })

    expect(fs.readFileSync(file, 'utf8')).to.equal('content')
    expect(fs.readdirSync(tmpDir)).to.deep.equal([])
  })

  it('rejects a failing write, leaves nothing behind and recovers', async () => {
    const missingDir = path.join(dir, 'missing')
    const file = path.join(missingDir, 'config.json')

    try {
      await atomicWriteFile(file, 'first')
      expect.fail('expected the write to reject')
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).to.equal('ENOENT')
    }

    fs.mkdirSync(missingDir)
    await atomicWriteFile(file, 'second')

    expect(fs.readFileSync(file, 'utf8')).to.equal('second')
    expect(fs.readdirSync(missingDir)).to.deep.equal(['config.json'])
  })
})
