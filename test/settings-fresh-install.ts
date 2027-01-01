import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { load, writeSettingsFile } from '../src/config/config'
import { ConfigApp } from '../src/config/config'

// load() consults these before config.configPath / the temp dir, so they
// must not leak in from the environment (and must be restored afterwards).
const ENV_OVERRIDES = [
  'SIGNALK_NODE_SETTINGS',
  'SIGNALK_NODE_CONFIG_DIR',
  'SIGNALK_NODE_CONDFIG_DIR'
]

function makeApp(configPath: string): ConfigApp {
  return {
    config: { configPath },
    argv: {},
    // load() ends by wiring development/production middleware into what
    // is normally the express app; the stubs keep the test at the config
    // layer and make both branches no-ops.
    get: () => 'test',
    use: () => undefined
  } as unknown as ConfigApp
}

describe('settings defaults on fresh install', () => {
  let dir: string
  let savedEnv: Record<string, string | undefined>

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-fresh-install-'))
    savedEnv = {}
    for (const key of ENV_OVERRIDES) {
      savedEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    for (const key of ENV_OVERRIDES) {
      if (savedEnv[key] === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = savedEnv[key]
      }
    }
  })

  it('seeds enforceDataTimeouts true when no settings file exists', () => {
    const app = makeApp(dir)

    load(app)

    expect(app.config.settings.enforceDataTimeouts).to.equal(true)
    // The seed is an in-memory default, not an eager write: settings.json
    // appears only when the user first saves settings.
    expect(fs.existsSync(path.join(dir, 'settings.json'))).to.equal(false)
  })

  it('does not seed enforceDataTimeouts for a missing file named in SIGNALK_NODE_SETTINGS', () => {
    process.env.SIGNALK_NODE_SETTINGS = path.join(dir, 'named-settings.json')
    const app = makeApp(dir)

    load(app)

    expect(app.config.settings.enforceDataTimeouts).to.equal(undefined)
  })

  describe('playing back a raw log', () => {
    let savedArgv: string[]

    beforeEach(() => {
      savedArgv = process.argv
    })

    afterEach(() => {
      process.argv = savedArgv
    })

    const playBack = (...flags: string[]) => {
      // load() reads the command line itself
      process.argv = [
        savedArgv[0],
        savedArgv[1],
        '--data',
        path.join(dir, 'recorded.log'),
        ...flags
      ]
      const app = makeApp(dir)
      load(app)
      return app
    }

    it('does not seed enforceDataTimeouts while the recorded timestamps are kept', () => {
      expect(playBack().config.settings.enforceDataTimeouts).to.equal(undefined)
    })

    it('seeds enforceDataTimeouts when the timestamps are replaced with now', () => {
      expect(
        playBack('--override-timestamps').config.settings.enforceDataTimeouts
      ).to.equal(true)
    })
  })

  it('leaves enforceDataTimeouts unset when a settings file predates it', () => {
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ pipedProviders: [] })
    )
    const app = makeApp(dir)

    load(app)

    expect(app.config.settings.enforceDataTimeouts).to.equal(undefined)
  })

  it('keeps an explicit enforceDataTimeouts false', () => {
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ enforceDataTimeouts: false, pipedProviders: [] })
    )
    const app = makeApp(dir)

    load(app)

    expect(app.config.settings.enforceDataTimeouts).to.equal(false)
  })

  it('does not seed when the settings file is unreadable', () => {
    // The recovery path for a corrupt settings file must not switch
    // enforcement on: that is an existing installation, not a fresh one.
    fs.writeFileSync(path.join(dir, 'settings.json'), '{ not json')
    const app = makeApp(dir)

    load(app)

    expect(app.config.settings.enforceDataTimeouts).to.equal(undefined)
  })

  it('persists the seeded value with the first settings save', (done) => {
    const app = makeApp(dir)
    load(app)

    writeSettingsFile(app, app.config.settings, (err: unknown) => {
      if (err) {
        return done(err)
      }
      const onDisk = JSON.parse(
        fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')
      )
      expect(onDisk.enforceDataTimeouts).to.equal(true)

      const reloaded = makeApp(dir)
      load(reloaded)
      expect(reloaded.config.settings.enforceDataTimeouts).to.equal(true)
      done()
    })
  })
})
