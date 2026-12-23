import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { atomicWriteFileSync } from '../src/atomicWrite'

describe('atomicWrite', () => {
  let dir: string

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-'))
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('atomicWriteFileSync writes content and leaves no temp file', () => {
    const file = path.join(dir, 'config.json')

    atomicWriteFileSync(file, 'sync-content')

    expect(fs.readFileSync(file, 'utf8')).to.equal('sync-content')
    expect(fs.readdirSync(dir)).to.deep.equal(['config.json'])
  })
})
