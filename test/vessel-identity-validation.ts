import { expect } from 'chai'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerFromConfigP } from './servertestutilities'

const UUID = 'urn:mrn:signalk:uuid:c0d79334-4e25-4245-8892-54e8ccc8021d'
const BARE_UUID = 'a92bb894-1501-4cca-9a0a-d4913c73d2b5'
const UPDATED_UUID = `urn:mrn:signalk:uuid:${BARE_UUID}`
const MMSI = '244123456'

interface VesselInfo {
  name: string
  mmsi?: string | null
  uuid?: string | null
}

for (const legacy of [false, true]) {
  describe(`Vessel identity validation with ${legacy ? 'defaults.json' : 'baseDeltas.json'}`, function () {
    this.timeout(SERVER_START_TIMEOUT)
    let dir: string
    let host: string
    let file: string
    let server: { stop(): Promise<void> } | undefined
    let previousConfigDir: string | undefined
    let previousDisableUpdates: string | undefined
    const info = async (): Promise<VesselInfo> =>
      fetch(`${host}/skServer/vessel`).then((r) =>
        r.json()
      ) as Promise<VesselInfo>
    const save = (body: Record<string, unknown>) =>
      fetch(`${host}/skServer/vessel`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })

    beforeEach(async () => {
      previousConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR
      previousDisableUpdates = process.env.SIGNALK_DISABLE_SERVER_UPDATES
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-identity-validation-'))
      const port = await freeport()
      host = `http://127.0.0.1:${port}`
      fs.writeFileSync(
        path.join(dir, 'settings.json'),
        JSON.stringify({
          port,
          interfaces: { plugins: false },
          mdns: false,
          useBaseDeltas: !legacy,
          pipedProviders: []
        })
      )
      fs.writeFileSync(
        path.join(dir, 'defaults.json'),
        JSON.stringify({
          vessels: { self: { name: 'Identity test', uuid: UUID, mmsi: MMSI } }
        })
      )
      file = path.join(dir, legacy ? 'defaults.json' : 'baseDeltas.json')
      server = await startServerFromConfigP(dir)
    })

    afterEach(async () => {
      await server?.stop()
      server = undefined
      const settingsFile = path.join(dir, 'settings.json')
      if (fs.existsSync(settingsFile)) {
        delete require.cache[require.resolve(settingsFile)]
      }
      fs.rmSync(dir, { recursive: true, force: true })
      if (previousConfigDir === undefined)
        delete process.env.SIGNALK_NODE_CONFIG_DIR
      else process.env.SIGNALK_NODE_CONFIG_DIR = previousConfigDir
      if (previousDisableUpdates === undefined)
        delete process.env.SIGNALK_DISABLE_SERVER_UPDATES
      else process.env.SIGNALK_DISABLE_SERVER_UPDATES = previousDisableUpdates
    })

    for (const [field, invalidValues] of Object.entries({
      mmsi: [
        '24412345',
        '2441234567',
        '24412345x',
        '244123456\n',
        244123456,
        false
      ],
      uuid: [
        'not-a-uuid',
        ' ',
        BARE_UUID.replace('-4cca-', '-1cca-'),
        `urn:other:uuid:${BARE_UUID}`,
        123,
        false
      ]
    })) {
      it(`rejects an invalid ${field} before changing any vessel data`, async () => {
        const original = await info()
        const persisted = fs.readFileSync(file, 'utf8')
        for (const invalid of invalidValues) {
          const response = await save({
            ...original,
            name: 'Unwanted change',
            [field]: invalid
          })
          expect(
            response.status,
            `${field}=${JSON.stringify(invalid)}`
          ).to.equal(400)
          expect(await response.text()).to.contain(field.toUpperCase())
          expect(await info()).to.deep.equal(original)
          expect(fs.readFileSync(file, 'utf8')).to.equal(persisted)
        }
      })
    }

    for (const [format, input] of [
      ['bare', BARE_UUID],
      ['padded', `  ${UPDATED_UUID}\t`],
      ['padded bare', `  ${BARE_UUID}\n`]
    ]) {
      it(`saves a ${format} UUID in Signal K format and restores it after restart`, async () => {
        const original = await info()
        const response = await save({ ...original, uuid: input })
        expect(response.status, await response.text()).to.equal(200)
        expect(await info()).to.include({ uuid: UPDATED_UUID, mmsi: MMSI })

        const port = await freeport()
        await server?.stop()
        server = undefined
        const settingsFile = path.join(dir, 'settings.json')
        const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
        fs.writeFileSync(settingsFile, JSON.stringify({ ...settings, port }))
        delete require.cache[require.resolve(settingsFile)]
        host = `http://127.0.0.1:${port}`
        server = await startServerFromConfigP(dir)
        expect(await info()).to.include({ uuid: UPDATED_UUID, mmsi: MMSI })
      })
    }

    it('accepts nine-digit identities and permits clearing optional identifiers', async () => {
      const original = await info()
      for (const mmsi of [MMSI, '982441234', '002441234']) {
        expect((await save({ ...original, mmsi })).status).to.equal(200)
        expect(await info()).to.include({ mmsi, uuid: UUID })
      }
      for (const empty of ['', null]) {
        expect((await save({ ...original, mmsi: empty })).status).to.equal(200)
        expect((await info()).mmsi).not.to.be.ok
        expect((await info()).uuid).to.equal(UUID)
      }
      for (const empty of ['', null, undefined]) {
        expect((await save({ ...original, uuid: empty })).status).to.equal(200)
        expect((await info()).mmsi).to.equal(MMSI)
        expect((await info()).uuid).not.to.be.ok
      }
    })
  })
}
