import { expect } from 'chai'
import fs from 'fs'
import os from 'os'
import path from 'path'
import type { ConfigApp } from '../src/config/config'

const UUID_PATTERN =
  /^urn:mrn:signalk:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function loadFrom() {
  const app = {
    config: {},
    get: (key: string) => (key === 'env' ? 'test' : undefined),
    set: () => undefined,
    use: () => undefined
  } as unknown as ConfigApp
  // load() honours the module-global disableWriteSettings, which other
  // suites in the same mocha process set by passing settings to the
  // constructor. A private copy of the module starts without it.
  const modulePath = require.resolve('../src/config/config')
  delete require.cache[modulePath]
  const saved = process.argv
  process.argv = ['node', 'signalk-server']
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../src/config/config').load(app)
  } finally {
    process.argv = saved
    delete require.cache[modulePath]
  }
  return app
}

function selfDelta(value: object) {
  return {
    context: 'vessels.self',
    updates: [{ values: [{ path: '', value }] }]
  }
}

describe('load() gives the server a self identity', () => {
  let dir: string
  let savedConfigDir: string | undefined
  let savedSettingsEnv: string | undefined
  let savedSkipCheck: string | undefined
  let savedBootstrapId: string | undefined
  let savedBootstrapName: string | undefined

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-identity-'))
    savedConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR
    savedSettingsEnv = process.env.SIGNALK_NODE_SETTINGS
    savedSkipCheck = process.env.SKIP_ADMINUI_VERSION_CHECK
    savedBootstrapId = process.env.BOOTSTRAP_SIGNALK_VESSEL_ID
    savedBootstrapName = process.env.BOOTSTRAP_SIGNALK_VESSEL_NAME
    process.env.SIGNALK_NODE_CONFIG_DIR = dir
    delete process.env.SIGNALK_NODE_SETTINGS
    delete process.env.BOOTSTRAP_SIGNALK_VESSEL_ID
    delete process.env.BOOTSTRAP_SIGNALK_VESSEL_NAME
    process.env.SKIP_ADMINUI_VERSION_CHECK = '1'
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ pipedProviders: [] })
    )
  })

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
    restore('SIGNALK_NODE_CONFIG_DIR', savedConfigDir)
    restore('SIGNALK_NODE_SETTINGS', savedSettingsEnv)
    restore('SKIP_ADMINUI_VERSION_CHECK', savedSkipCheck)
    restore('BOOTSTRAP_SIGNALK_VESSEL_ID', savedBootstrapId)
    restore('BOOTSTRAP_SIGNALK_VESSEL_NAME', savedBootstrapName)
  })

  const baseDeltasFile = () => path.join(dir, 'baseDeltas.json')
  const writeBaseDeltas = (contents: string) =>
    fs.writeFileSync(baseDeltasFile(), contents)
  const readBaseDeltas = () =>
    JSON.parse(fs.readFileSync(baseDeltasFile(), 'utf8'))

  it('uses the mmsi when there is one', () => {
    writeBaseDeltas(
      JSON.stringify([selfDelta({ name: 'Aline', mmsi: '244123456' })])
    )
    const app = loadFrom()
    expect(app.selfId).to.equal('urn:mrn:imo:mmsi:244123456')
    expect(app.selfContext).to.equal('vessels.urn:mrn:imo:mmsi:244123456')
  })

  it('generates a uuid when the self delta has only a name', () => {
    writeBaseDeltas(JSON.stringify([selfDelta({ name: 'Einstein' })]))
    const app = loadFrom()
    expect(app.selfType).to.equal('uuid')
    expect(app.selfId).to.match(UUID_PATTERN)
    expect(app.selfContext).to.equal(`vessels.${app.selfId}`)
    expect(app.config.vesselName).to.equal('Einstein')
  })

  it('generates a uuid when the mmsi was cleared', () => {
    writeBaseDeltas(JSON.stringify([selfDelta({ name: 'Einstein', mmsi: '' })]))
    expect(loadFrom().selfId).to.match(UUID_PATTERN)
  })

  it('keeps the generated uuid across restarts', () => {
    writeBaseDeltas(JSON.stringify([selfDelta({ name: 'Einstein' })]))
    const first = loadFrom().selfId
    expect(loadFrom().selfId).to.equal(first)
    expect(readBaseDeltas()).to.deep.equal([
      selfDelta({ name: 'Einstein', uuid: first })
    ])
  })

  it('keeps the generated uuid across restarts on a fresh install', () => {
    const first = loadFrom().selfId
    expect(first).to.match(UUID_PATTERN)
    expect(loadFrom().selfId).to.equal(first)
  })

  it('does not create baseDeltas.json when running from defaults.json', () => {
    fs.writeFileSync(
      path.join(dir, 'settings.json'),
      JSON.stringify({ pipedProviders: [], useBaseDeltas: false })
    )
    fs.writeFileSync(
      path.join(dir, 'defaults.json'),
      JSON.stringify({ vessels: { self: { name: 'Einstein' } } })
    )
    expect(loadFrom().selfId).to.match(UUID_PATTERN)
    expect(fs.existsSync(baseDeltasFile())).to.be.false
  })

  it('preserves malformed data before subsequent runtime saves', async () => {
    const damaged = '{ "name": "Aline", "mmsi": "244123456"'
    writeBaseDeltas(damaged)
    const app = loadFrom()
    app.config.baseDeltaEditor.setSelfValue('name', 'Replacement')
    await app.config.baseDeltaEditor.save(baseDeltasFile())
    const backups = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('baseDeltas.json.corrupt-'))
    expect(backups).to.have.length(1)
    expect(fs.readFileSync(path.join(dir, backups[0]), 'utf8')).to.equal(
      damaged
    )
    expect(loadFrom().config.vesselName).to.equal('Replacement')
    expect(loadFrom().selfId).to.equal(app.selfId)
  })

  it('preserves both damaged files when recovery repeats in the same millisecond', () => {
    const now = Date.now
    Date.now = () => 1700000000000
    try {
      for (const damaged of ['{ first', '{ second']) {
        writeBaseDeltas(damaged)
        loadFrom()
      }
    } finally {
      Date.now = now
    }
    const backups = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('baseDeltas.json.corrupt-'))
    expect(backups).to.have.length(2)
    expect(
      backups.map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    ).to.have.members(['{ first', '{ second'])
  })

  it('preserves valid JSON with an invalid top-level structure', () => {
    writeBaseDeltas('{"name":"Aline"}')
    loadFrom()
    const backups = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith('baseDeltas.json.corrupt-'))
    expect(backups).to.have.length(1)
    expect(fs.readFileSync(path.join(dir, backups[0]), 'utf8')).to.equal(
      '{"name":"Aline"}'
    )
  })

  it('does not move a directory mistaken for baseDeltas.json', () => {
    fs.mkdirSync(baseDeltasFile())
    expect(() => loadFrom()).to.throw()
    expect(fs.statSync(baseDeltasFile()).isDirectory()).to.be.true
  })
  it('preserves the original when the backup cannot be created', () => {
    const damaged = '{ incomplete'
    writeBaseDeltas(damaged)
    const rename = fs.renameSync
    fs.renameSync = () => {
      throw new Error('backup unavailable')
    }
    try {
      expect(() => loadFrom()).to.throw('backup unavailable')
      expect(fs.readFileSync(baseDeltasFile(), 'utf8')).to.equal(damaged)
    } finally {
      fs.renameSync = rename
    }
  })

  it('bootstraps uuid and name from env vars on first boot and persists them', () => {
    const id = 'urn:mrn:signalk:uuid:b7590868-1d62-47d9-989c-32321b349fb9'
    process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = id
    process.env.BOOTSTRAP_SIGNALK_VESSEL_NAME = 'Dev Boat 1'

    const first = loadFrom()
    expect(first.selfType).to.equal('uuid')
    expect(first.selfId).to.equal(id)
    expect(first.selfContext).to.equal(`vessels.${id}`)
    expect(first.config.vesselName).to.equal('Dev Boat 1')
    expect(readBaseDeltas()).to.deep.equal([
      selfDelta({ uuid: id, name: 'Dev Boat 1' })
    ])

    process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = '244123456'
    process.env.BOOTSTRAP_SIGNALK_VESSEL_NAME = 'Changed Name'
    const second = loadFrom()
    expect(second.selfId).to.equal(id)
    expect(second.config.vesselName).to.equal('Dev Boat 1')
  })

  it('bootstraps mmsi from urn:mrn:imo:mmsi: URN', () => {
    process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = 'urn:mrn:imo:mmsi:244123456'
    const first = loadFrom()
    expect(first.selfType).to.equal('mmsi')
    expect(first.selfId).to.equal('urn:mrn:imo:mmsi:244123456')
    expect(readBaseDeltas()).to.deep.equal([selfDelta({ mmsi: '244123456' })])
  })

  it('bootstraps mmsi from a bare 9-digit value', () => {
    process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = '244123456'
    const app = loadFrom()
    expect(app.selfType).to.equal('mmsi')
    expect(app.selfId).to.equal('urn:mrn:imo:mmsi:244123456')
    expect(readBaseDeltas()).to.deep.equal([selfDelta({ mmsi: '244123456' })])
  })

  it('normalizes a bare uuid v4 in BOOTSTRAP_SIGNALK_VESSEL_ID', () => {
    const bare = 'b7590868-1d62-47d9-989c-32321b349fb9'
    process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = bare
    const app = loadFrom()
    expect(app.selfId).to.equal(`urn:mrn:signalk:uuid:${bare}`)
  })

  it('ignores bootstrap env vars when baseDeltas.json already exists', () => {
    writeBaseDeltas(
      JSON.stringify([selfDelta({ name: 'Aline', mmsi: '244123456' })])
    )
    process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = 'not-even-valid'
    process.env.BOOTSTRAP_SIGNALK_VESSEL_NAME = 'Should Be Ignored'
    const app = loadFrom()
    expect(app.selfId).to.equal('urn:mrn:imo:mmsi:244123456')
    expect(app.config.vesselName).to.equal('Aline')
  })

  it('applies only missing bootstrap fields when migrating partial defaults.json', () => {
    fs.writeFileSync(
      path.join(dir, 'defaults.json'),
      JSON.stringify({ vessels: { self: { name: 'Existing Boat' } } })
    )
    const id = 'urn:mrn:signalk:uuid:b7590868-1d62-47d9-989c-32321b349fb9'
    process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = id
    process.env.BOOTSTRAP_SIGNALK_VESSEL_NAME = 'Should Not Overwrite'
    const app = loadFrom()
    expect(app.selfId).to.equal(id)
    expect(app.config.vesselName).to.equal('Existing Boat')
    expect(readBaseDeltas()).to.deep.equal([
      selfDelta({ name: 'Existing Boat', uuid: id })
    ])
  })

  it('applies BOOTSTRAP_SIGNALK_VESSEL_NAME with a generated uuid when ID is unset', () => {
    process.env.BOOTSTRAP_SIGNALK_VESSEL_NAME = 'Named Boat'
    const app = loadFrom()
    expect(app.selfId).to.match(UUID_PATTERN)
    expect(app.config.vesselName).to.equal('Named Boat')
    expect(readBaseDeltas()).to.deep.equal([
      selfDelta({ name: 'Named Boat', uuid: app.selfId })
    ])
  })

  it('rejects malformed BOOTSTRAP_SIGNALK_VESSEL_ID without writing baseDeltas.json', () => {
    for (const bad of [
      'vessels.urn:mrn:imo:mmsi:244123456',
      'urn:mrn:imo:mmsi:12345',
      'urn:mrn:signalk:uuid:not-a-uuid'
    ]) {
      process.env.BOOTSTRAP_SIGNALK_VESSEL_ID = bad
      expect(() => loadFrom()).to.throw(/Invalid BOOTSTRAP_SIGNALK_VESSEL_ID/)
      expect(fs.existsSync(baseDeltasFile())).to.be.false
    }
  })
})
