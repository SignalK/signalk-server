import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  atomicDeleteFile,
  atomicWriteFile,
  atomicWriteFileSync,
  atomicWriteOwnerOnlyFileSync,
  isTemporaryFile
} from './files'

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

describe('atomicDeleteFile', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-delete-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('keeps a delete that follows a write', async () => {
    const file = path.join(dir, 'config.json')

    await Promise.all([
      atomicWriteFile(file, 'content'),
      atomicDeleteFile(file)
    ])

    expect(fs.readdirSync(dir)).to.deep.equal([])
  })

  it('keeps a write that follows a delete', async () => {
    const file = path.join(dir, 'config.json')
    fs.writeFileSync(file, 'old')

    await Promise.all([atomicDeleteFile(file), atomicWriteFile(file, 'new')])

    expect(fs.readFileSync(file, 'utf8')).to.equal('new')
  })

  it('rejects a delete of a missing file and runs the next change', async () => {
    const file = path.join(dir, 'config.json')

    const deleting = atomicDeleteFile(file)
    const writing = atomicWriteFile(file, 'content')

    try {
      await deleting
      expect.fail('expected the delete to reject')
    } catch (err) {
      expect((err as NodeJS.ErrnoException).code).to.equal('ENOENT')
    }
    await writing
    expect(fs.readFileSync(file, 'utf8')).to.equal('content')
  })
})

describe('atomicWriteFileSync', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-sync-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('writes content and leaves no temporary file', () => {
    const file = path.join(dir, 'config.json')
    fs.writeFileSync(file, 'old')

    atomicWriteFileSync(file, 'sync-content')

    expect(fs.readFileSync(file, 'utf8')).to.equal('sync-content')
    expect(fs.readdirSync(dir)).to.deep.equal(['config.json'])
  })

  it('leaves nothing behind when the write fails', () => {
    const file = path.join(dir, 'missing', 'config.json')

    expect(() => atomicWriteFileSync(file, 'content')).to.throw()
    expect(fs.readdirSync(dir)).to.deep.equal([])
  })

  it('writes an owner-only file', function () {
    if (process.platform === 'win32') {
      this.skip()
    }
    const file = path.join(dir, 'secret')
    fs.writeFileSync(file, 'old', { mode: 0o644 })
    fs.chmodSync(file, 0o644)

    atomicWriteOwnerOnlyFileSync(file, 'secret')

    expect(fs.statSync(file).mode & 0o777).to.equal(0o600)
    expect(fs.readFileSync(file, 'utf8')).to.equal('secret')
    expect(fs.readdirSync(dir)).to.deep.equal(['secret'])
  })
})

describe('isTemporaryFile', () => {
  it('tells temporary files from others', () => {
    expect(isTemporaryFile('.0123456789ab.tmp')).to.equal(true)
    expect(isTemporaryFile('config.json')).to.equal(false)
    expect(isTemporaryFile('.tmp')).to.equal(false)
    expect(isTemporaryFile('notes.tmp')).to.equal(false)
  })
})
