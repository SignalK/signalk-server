import { expect } from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { writePluginConfig } from '../src/wasm/wasm-storage'

describe('Saved WASM plugin configuration file mode', function () {
  let directory: string

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'signalk-wasm-perm-'))
  })

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it('is readable by the owner only after an existing file is saved', () => {
    const configFile = path.join(directory, 'wasmplugin.json')
    fs.writeFileSync(configFile, JSON.stringify({ enabled: true }), {
      mode: 0o644
    })

    writePluginConfig(configFile, {
      enabled: true,
      configuration: { token: 'secret' }
    })

    expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).to.deep.include({
      configuration: { token: 'secret' }
    })
    if (process.platform !== 'win32') {
      expect(fs.statSync(configFile).mode & 0o777).to.equal(0o600)
    }
  })

  it('is readable by the owner only when the file is created', () => {
    const configFile = path.join(directory, 'nested', 'wasmplugin.json')

    writePluginConfig(configFile, { enabled: false })

    expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).to.deep.equal({
      enabled: false
    })
    if (process.platform !== 'win32') {
      expect(fs.statSync(configFile).mode & 0o777).to.equal(0o600)
    }
  })
})
