// End-to-end coverage for PGN 130310 conflict keys: deltas land in the
// SK tree and GET /skServer/n2kDeviceStatus derives pgnSourceKeys from
// it. The admin UI's detectInstanceConflicts flags two devices only when
// their keys overlap (sourceLabels.test.ts). A DST810 (sea temperature) and an SCX-20 (outside
// temperature + pressure) both on device instance 0 share PGN 130310
// but publish disjoint leaf paths — no conflict. A second barometer
// publishing the same leaf path still flags.

import { expect } from 'chai'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP, sendDelta } from './servertestutilities'

type DeviceStatusPayload = {
  pgnDataInstances: Record<string, Record<string, number[]>>
  pgnSourceKeys: Record<string, Record<string, string[]>>
}

const SOURCE_KEYS_TIMEOUT_MS = 5_000
const SOURCE_KEYS_POLL_INTERVAL_MS = 25

const n2kDelta = (
  src: string,
  values: { path: string; value: number }[],
  pgn = 130310
) => ({
  updates: [
    {
      source: { label: 'IPG100', type: 'NMEA2000', src, pgn },
      values
    }
  ]
})

const overlaps = (a: string[], b: string[]) => a.some((k) => b.includes(k))

describe('GET /skServer/n2kDeviceStatus 130310 source keys', function () {
  let url: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any

  const fetchDeviceStatus = async (): Promise<DeviceStatusPayload> => {
    const res = await fetch(`${url}/skServer/n2kDeviceStatus`)
    expect(res.status).to.equal(200)
    return res.json()
  }

  // Ingestion is asynchronous (streambundle pumps on the next tick), so
  // poll until every expected sourceRef shows up in pgnSourceKeys.
  const waitForSourceKeys = async (
    sourceRefs: string[]
  ): Promise<DeviceStatusPayload> => {
    const deadline = Date.now() + SOURCE_KEYS_TIMEOUT_MS
    for (;;) {
      const payload = await fetchDeviceStatus()
      if (sourceRefs.every((ref) => payload.pgnSourceKeys[ref]?.['130310'])) {
        return payload
      }
      if (Date.now() > deadline) {
        throw new Error(
          'pgnSourceKeys never populated for ' +
            sourceRefs.join(', ') +
            '; got ' +
            JSON.stringify(payload.pgnSourceKeys)
        )
      }
      await new Promise((resolve) =>
        setTimeout(resolve, SOURCE_KEYS_POLL_INTERVAL_MS)
      )
    }
  }

  const waitFor130312 = async (sourceRef: string) => {
    const deadline = Date.now() + SOURCE_KEYS_TIMEOUT_MS
    while (!(await fetchDeviceStatus()).pgnSourceKeys[sourceRef]?.['130312']) {
      if (Date.now() > deadline) {
        throw new Error(`no 130312 key for ${sourceRef}`)
      }
      await new Promise((resolve) =>
        setTimeout(resolve, SOURCE_KEYS_POLL_INTERVAL_MS)
      )
    }
  }

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    const port = await freeport()
    url = `http://0.0.0.0:${port}`
    server = await startServerP(port, false)
    const deltaUrl = `${url}/signalk/v1/api/_test/delta`
    // DST810: populates only the water-temperature field of 130310
    await sendDelta(
      n2kDelta('35', [{ path: 'environment.water.temperature', value: 293.5 }]),
      deltaUrl
    )
    // SCX-20: populates outside temperature + pressure
    await sendDelta(
      n2kDelta('4', [
        { path: 'environment.outside.temperature', value: 288.15 },
        { path: 'environment.outside.pressure', value: 101325 }
      ]),
      deltaUrl
    )
  })

  after(async function () {
    await server.stop()
  })

  it('keys each 130310 sender by its published leaf paths', async function () {
    const payload = await waitForSourceKeys(['IPG100.35', 'IPG100.4'])
    expect(payload.pgnSourceKeys['IPG100.35']['130310']).to.deep.equal([
      'environment.water.temperature'
    ])
    expect(payload.pgnSourceKeys['IPG100.4']['130310']).to.deep.equal([
      'environment.outside.pressure',
      'environment.outside.temperature'
    ])
  })

  it('sea-temp vs outside-temp senders on instance 0 do not overlap', async function () {
    const payload = await waitForSourceKeys(['IPG100.35', 'IPG100.4'])
    expect(
      overlaps(
        payload.pgnSourceKeys['IPG100.35']['130310'],
        payload.pgnSourceKeys['IPG100.4']['130310']
      )
    ).to.equal(false)
  })

  it('a second sender of the same 130310 field overlaps', async function () {
    await sendDelta(
      n2kDelta('7', [{ path: 'environment.outside.pressure', value: 101300 }]),
      `${url}/signalk/v1/api/_test/delta`
    )
    const payload = await waitForSourceKeys(['IPG100.4', 'IPG100.7'])
    expect(
      overlaps(
        payload.pgnSourceKeys['IPG100.4']['130310'],
        payload.pgnSourceKeys['IPG100.7']['130310']
      )
    ).to.equal(true)
  })

  it('keeps a 130310 key after the same path arrives with 130312', async function () {
    const deltaUrl = `${url}/signalk/v1/api/_test/delta`
    await sendDelta(
      n2kDelta(
        '35',
        [{ path: 'environment.water.temperature', value: 293.6 }],
        130312
      ),
      deltaUrl
    )
    await waitFor130312('IPG100.35')
    const payload = await fetchDeviceStatus()
    expect(payload.pgnSourceKeys['IPG100.35']['130310']).to.deep.equal([
      'environment.water.temperature'
    ])
  })
})
