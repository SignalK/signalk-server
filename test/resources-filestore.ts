import chai from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { FileStore } from '../packages/resources-provider-plugin/src/filestorage'
chai.should()

const TRAVERSAL_IDS = ['../outside.json', '../../outside.json', '..', '.', '']

describe('Resources provider FileStore', () => {
  let basePath: string
  let store: FileStore
  const outsideFile = () => path.join(basePath, 'resources', 'outside.json')

  beforeEach(async () => {
    basePath = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-filestore-'))
    store = new FileStore('resources-provider', () => {})
    await store.init({
      basePath,
      settings: { standard: { notes: true } }
    })
    fs.writeFileSync(outsideFile(), JSON.stringify({ secret: 'value' }))
  })

  afterEach(() => fs.rmSync(basePath, { recursive: true, force: true }))

  it('reads a resource inside its type directory', async () => {
    await store.setResource({ type: 'notes', id: 'note1', value: { a: 1 } })
    const note = await store.getResource('notes', 'note1')
    note.should.include({ a: 1 })
  })

  for (const id of TRAVERSAL_IDS) {
    it(`refuses to read id ${JSON.stringify(id)}`, async () => {
      await store
        .getResource('notes', id)
        .then(() => chai.assert.fail('read outside notes directory'))
        .catch((e: Error) => e.message.should.match(/Invalid resource id/))
    })
  }

  it('refuses to write outside the type directory', async () => {
    await store
      .setResource({ type: 'notes', id: '../written.json', value: { a: 1 } })
      .then(() => chai.assert.fail('wrote outside notes directory'))
      .catch((e: Error) => e.message.should.match(/Invalid resource id/))
    fs.existsSync(
      path.join(basePath, 'resources', 'written.json')
    ).should.equal(false)
  })

  describe('concurrent writes', () => {
    const ROUNDS = 200
    const long = { text: 'x'.repeat(4000) }
    const short = { text: 'y' }

    it('never shows a reader a partly written resource', async () => {
      await store.setResource({ type: 'notes', id: 'note1', value: long })
      for (let i = 0; i < ROUNDS; i++) {
        const [, read] = await Promise.all([
          store.setResource({
            type: 'notes',
            id: 'note1',
            value: i % 2 ? long : short
          }),
          store.getResource('notes', 'note1')
        ])
        read.should.have.property('text')
      }
    })

    it('keeps the last of two writes', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        await Promise.all([
          store.setResource({ type: 'notes', id: 'note1', value: long }),
          store.setResource({ type: 'notes', id: 'note1', value: short })
        ])
        const note = await store.getResource('notes', 'note1')
        note.should.include(short)
      }
    })

    it('keeps a delete that follows a write', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        await Promise.all([
          store.setResource({ type: 'notes', id: 'note1', value: long }),
          store.setResource({ type: 'notes', id: 'note1', value: null })
        ])
        fs.existsSync(
          path.join(basePath, 'resources', 'notes', 'note1')
        ).should.equal(false)
      }
    })

    it('lists only stored resources while writing', async () => {
      await store.setResource({ type: 'notes', id: 'note1', value: short })
      for (let i = 0; i < ROUNDS; i++) {
        const [, listed] = await Promise.all([
          store.setResource({
            type: 'notes',
            id: 'note1',
            value: i % 2 ? short : long
          }),
          store.getResources('notes', {})
        ])
        Object.keys(listed).should.deep.equal(['note1'])
      }
    })
  })

  it('writes a resource right after a failed delete of it', async () => {
    const [deleted, written] = await Promise.allSettled([
      store.setResource({ type: 'notes', id: 'missing', value: null }),
      store.setResource({ type: 'notes', id: 'missing', value: { a: 1 } })
    ])
    deleted.status.should.equal('rejected')
    written.status.should.equal('fulfilled')
    const note = await store.getResource('notes', 'missing')
    note.should.include({ a: 1 })
  })

  it('writes a collection on another file system', async function () {
    const otherRoot = '/dev/shm'
    const notes = path.join(basePath, 'resources', 'notes')
    if (
      !fs.existsSync(otherRoot) ||
      fs.statSync(otherRoot).dev === fs.statSync(notes).dev
    ) {
      this.skip()
    }
    const elsewhere = fs.mkdtempSync(path.join(otherRoot, 'sk-filestore-'))
    try {
      fs.rmSync(notes, { recursive: true })
      fs.symlinkSync(elsewhere, notes)
      await store.setResource({ type: 'notes', id: 'note1', value: { a: 1 } })
      const note = await store.getResource('notes', 'note1')
      note.should.include({ a: 1 })
      fs.readdirSync(path.join(elsewhere, '.tmp')).should.be.empty
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  it('leaves no temporary file after a failed write', async () => {
    fs.mkdirSync(path.join(basePath, 'resources', 'notes', 'taken', 'child'), {
      recursive: true
    })
    await store
      .setResource({ type: 'notes', id: 'taken', value: { a: 1 } })
      .then(
        () => chai.assert.fail('wrote over a directory'),
        (e: NodeJS.ErrnoException) => chai.expect(e.code).to.equal('EISDIR')
      )
    fs.readdirSync(path.join(basePath, 'resources'), {
      recursive: true,
      withFileTypes: true
    })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .should.deep.equal(['outside.json'])
  })

  it('keeps writing a collection that holds a resource named .tmp', async () => {
    const stored = path.join(basePath, 'resources', 'notes', '.tmp')
    fs.writeFileSync(stored, JSON.stringify({ kept: true }))
    await store.setResource({ type: 'notes', id: 'note1', value: { a: 1 } })
    const note = await store.getResource('notes', 'note1')
    note.should.include({ a: 1 })
    JSON.parse(fs.readFileSync(stored, 'utf8')).should.deep.equal({
      kept: true
    })
    const listed = await store.getResources('notes', { limit: 1 })
    Object.keys(listed).should.deep.equal(['note1'])
  })

  it('does not recreate a collection directory that has gone', async () => {
    const notes = path.join(basePath, 'resources', 'notes')
    fs.rmSync(notes, { recursive: true })
    await store
      .setResource({ type: 'notes', id: 'note1', value: { a: 1 } })
      .then(
        () => chai.assert.fail('wrote into a missing collection'),
        (e: NodeJS.ErrnoException) => chai.expect(e.code).to.equal('ENOENT')
      )
    fs.existsSync(notes).should.equal(false)
  })

  it('keeps the permissions of a stored resource', async function () {
    if (process.platform === 'win32') {
      this.skip()
    }
    const RESTRICTED = 0o640
    const NARROW_UMASK = 0o077
    const file = path.join(basePath, 'resources', 'notes', 'note1')
    await store.setResource({ type: 'notes', id: 'note1', value: { a: 1 } })
    fs.chmodSync(file, RESTRICTED)
    const umask = process.umask(NARROW_UMASK)
    try {
      await store.setResource({ type: 'notes', id: 'note1', value: { a: 2 } })
    } finally {
      process.umask(umask)
    }
    ;(fs.statSync(file).mode & 0o777).should.equal(RESTRICTED)
  })

  it('stores a resource with a 255-character id', async () => {
    const id = 'n'.repeat(255)
    await store.setResource({ type: 'notes', id, value: { a: 1 } })
    const note = await store.getResource('notes', id)
    note.should.include({ a: 1 })
  })

  for (const id of ['.tmp', '.TMP']) {
    it(`refuses id ${id}, the name of the temporary directory`, async () => {
      await store.setResource({ type: 'notes', id, value: { a: 1 } }).then(
        () => chai.assert.fail('wrote the temporary directory'),
        (e: Error) => e.message.should.match(/Invalid resource id/)
      )
      await store.getResource('notes', id).then(
        () => chai.assert.fail('read the temporary directory'),
        (e: Error) => e.message.should.match(/Invalid resource id/)
      )
    })
  }

  it('refuses to delete outside the type directory', async () => {
    await store
      .setResource({ type: 'notes', id: '../outside.json', value: null })
      .then(() => chai.assert.fail('deleted outside notes directory'))
      .catch((e: Error) => e.message.should.match(/Invalid resource id/))
    fs.existsSync(outsideFile()).should.equal(true)
  })
})
