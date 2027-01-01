import bcrypt from 'bcryptjs'
import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { WithConfig } from '../src/app'
import { Config } from '../src/config/config'
import {
  disableSecurityToBackup,
  recoverReplacedSecurityConfig,
  restoreSecurityBackup,
  SettingsWriter
} from '../src/securityBackup'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP } from './servertestutilities'

type Settings = Config['settings']

const STRATEGY = './tokensecurity'
const CURRENT = JSON.stringify({ devices: [{ clientId: 'current' }] })
const BACKUP = JSON.stringify({ users: [{ username: 'admin' }] })

describe('security backup', () => {
  let configPath: string
  let app: WithConfig
  let written: Settings[]
  let restoreConsoleError: () => void

  const file = (name: string) => path.join(configPath, name)
  const read = (name: string) => fs.readFileSync(file(name), 'utf8')
  const exists = (name: string) => fs.existsSync(file(name))

  const okWriter: SettingsWriter = (settings, cb) => {
    written.push(structuredClone(settings))
    cb()
  }
  const failingWriter =
    (failOnCall: number): SettingsWriter =>
    (settings, cb) => {
      written.push(structuredClone(settings))
      cb(written.length === failOnCall ? new Error('disk full') : null)
    }

  const run = (
    fn: (cb: (err?: Error) => void) => void
  ): Promise<Error | undefined> => new Promise((resolve) => fn(resolve))

  beforeEach(() => {
    configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-security-backup-'))
    app = {
      config: { configPath, settings: { pipedProviders: [] } }
    } as unknown as WithConfig
    written = []
    const originalError = console.error
    console.error = () => {}
    restoreConsoleError = () => {
      console.error = originalError
    }
  })

  afterEach(() => {
    restoreConsoleError()
    fs.rmSync(configPath, { recursive: true, force: true })
  })

  describe('restoreSecurityBackup', () => {
    beforeEach(() => {
      fs.writeFileSync(file('security.json'), CURRENT)
      fs.writeFileSync(file('security.json.disabled'), BACKUP)
    })

    it('puts the backup in place and enables the strategy', async () => {
      const err = await run((cb) =>
        restoreSecurityBackup(app, STRATEGY, okWriter, cb)
      )
      expect(err).to.equal(undefined)
      expect(read('security.json')).to.equal(BACKUP)
      expect(exists('security.json.disabled')).to.equal(false)
      expect(exists('security.json.replaced')).to.equal(false)
      expect(app.config.settings.security).to.deep.equal({
        strategy: STRATEGY
      })
      expect(written[0].security).to.deep.equal({ strategy: STRATEGY })
    })

    it('changes nothing when the settings write fails', async () => {
      const originalSettings = app.config.settings
      const err = await run((cb) =>
        restoreSecurityBackup(app, STRATEGY, failingWriter(1), cb)
      )
      expect(err?.message).to.equal('disk full')
      expect(read('security.json')).to.equal(CURRENT)
      expect(read('security.json.disabled')).to.equal(BACKUP)
      expect(app.config.settings).to.equal(originalSettings)
      expect(app.config.settings.security).to.equal(undefined)
    })

    it('keeps the current configuration when the backup cannot be moved', async () => {
      fs.rmSync(file('security.json.disabled'))
      const originalSettings = app.config.settings
      const err = await run((cb) =>
        restoreSecurityBackup(app, STRATEGY, okWriter, cb)
      )
      expect(err).to.be.instanceOf(Error)
      expect(read('security.json')).to.equal(CURRENT)
      expect(exists('security.json.replaced')).to.equal(false)
      expect(app.config.settings).to.equal(originalSettings)
      expect(written).to.have.length(2)
      expect(written[1].security).to.equal(undefined)
    })

    it('works when there is no current security.json', async () => {
      fs.rmSync(file('security.json'))
      const err = await run((cb) =>
        restoreSecurityBackup(app, STRATEGY, okWriter, cb)
      )
      expect(err).to.equal(undefined)
      expect(read('security.json')).to.equal(BACKUP)
    })
  })

  describe('disableSecurityToBackup', () => {
    beforeEach(() => {
      fs.writeFileSync(file('security.json'), CURRENT)
      app.config.settings.security = { strategy: STRATEGY }
    })

    it('moves security.json to the backup and removes the strategy', async () => {
      const err = await run((cb) => disableSecurityToBackup(app, okWriter, cb))
      expect(err).to.equal(undefined)
      expect(exists('security.json')).to.equal(false)
      expect(read('security.json.disabled')).to.equal(CURRENT)
      expect(app.config.settings.security).to.equal(undefined)
    })

    it('changes nothing when the settings write fails', async () => {
      const err = await run((cb) =>
        disableSecurityToBackup(app, failingWriter(1), cb)
      )
      expect(err?.message).to.equal('disk full')
      expect(read('security.json')).to.equal(CURRENT)
      expect(exists('security.json.disabled')).to.equal(false)
      expect(app.config.settings.security).to.deep.equal({
        strategy: STRATEGY
      })
    })

    it('leaves an older backup alone when there is no security.json and the write fails', async () => {
      fs.rmSync(file('security.json'))
      fs.writeFileSync(file('security.json.disabled'), BACKUP)
      await run((cb) => disableSecurityToBackup(app, failingWriter(1), cb))
      expect(exists('security.json')).to.equal(false)
      expect(read('security.json.disabled')).to.equal(BACKUP)
    })
  })

  describe('recoverReplacedSecurityConfig', () => {
    let restoreConsoleLog: () => void
    beforeEach(() => {
      const originalLog = console.log
      console.log = () => {}
      restoreConsoleLog = () => {
        console.log = originalLog
      }
    })
    afterEach(() => restoreConsoleLog())

    it('puts back a replaced configuration when security.json is missing', () => {
      fs.writeFileSync(file('security.json.replaced'), CURRENT)
      recoverReplacedSecurityConfig(app)
      expect(read('security.json')).to.equal(CURRENT)
      expect(exists('security.json.replaced')).to.equal(false)
    })

    it('does not overwrite an existing security.json', () => {
      fs.writeFileSync(file('security.json'), BACKUP)
      fs.writeFileSync(file('security.json.replaced'), CURRENT)
      recoverReplacedSecurityConfig(app)
      expect(read('security.json')).to.equal(BACKUP)
    })
  })
})

describe('security restore route', function () {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any
  let url: string
  let configDir: string
  const originalConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-security-routes-'))
    fs.writeFileSync(
      path.join(configDir, 'security.json.disabled'),
      JSON.stringify({
        users: [
          {
            username: 'admin',
            type: 'admin',
            password: await bcrypt.hash('secret', 4)
          }
        ]
      })
    )
    const port = await freeport()
    url = `http://127.0.0.1:${port}`
    server = await startServerP(port, false, {}, undefined, configDir)
  })

  after(async function () {
    await server.stop()
    fs.rmSync(configDir, { recursive: true, force: true })
    if (originalConfigDir === undefined) {
      delete process.env.SIGNALK_NODE_CONFIG_DIR
    } else {
      process.env.SIGNALK_NODE_CONFIG_DIR = originalConfigDir
    }
  })

  it('restores the backup', async () => {
    const res = await fetch(`${url}/skServer/enableSecurity`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        restore: true,
        username: 'admin',
        password: 'secret'
      })
    })
    expect(res.status).to.equal(200)
    expect(fs.existsSync(path.join(configDir, 'security.json'))).to.equal(true)
    expect(
      fs.existsSync(path.join(configDir, 'security.json.disabled'))
    ).to.equal(false)
    expect(server.app.config.settings.security).to.deep.equal({
      strategy: './tokensecurity'
    })
  })
})
