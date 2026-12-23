import { expect } from 'chai'
import WebSocket from 'ws'
import { startServer } from './ts-servertestutilities'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { registerActionHandler } = require('../dist/put')

const PATH = 'electrical.switches.shared.state'
const URL_PATH = PATH.replace(/\./g, '/')
const OWN_ANSWER_PATH = 'electrical.switches.answer.state'
const WS_PATH = 'electrical.switches.remote.state'
// A WebSocket client becomes a PUT target for a path in the same step
// that puts its value in the data model, so a value from each client in
// the model means both are registered.
const POLL_INTERVAL_MS = 50
const POLL_ATTEMPTS = 100

describe('PUT to a path that several handlers serve', function () {
  let stop: () => Promise<void>
  let selfPutV1: (path: string, body: object) => Promise<Response>
  let host: string
  const handled: string[] = []
  const deregister: (() => void)[] = []

  before(async function () {
    const s = await startServer()
    stop = s.stop
    selfPutV1 = s.selfPutV1
    host = s.host
    for (const source of ['plugin-a', 'plugin-b']) {
      deregister.push(
        registerActionHandler('vessels.self', PATH, source, () => {
          handled.push(source)
          return { state: 'COMPLETED', statusCode: 200 }
        })
      )
    }
    deregister.push(
      registerActionHandler(
        'vessels.self',
        OWN_ANSWER_PATH,
        'plugin-c',
        () => ({
          state: 'COMPLETED',
          statusCode: 409,
          sources: ['made-up']
        })
      )
    )
  })

  after(async function () {
    deregister.forEach((d) => d())
    await stop()
  })

  it('lists the handler sources when the PUT names none', async function () {
    const res = await selfPutV1(URL_PATH, { value: 1 })
    expect(res.status).to.equal(400)
    const reply = await res.json()
    expect(reply.sources).to.have.members(['plugin-a', 'plugin-b'])
    expect(handled).to.deep.equal([])

    const status = await (await fetch(`${host}${reply.href}`)).json()
    expect(status.sources).to.have.members(['plugin-a', 'plugin-b'])
  })

  it('lists the sources of WebSocket clients that publish the path', async function () {
    const wsUrl = `${host.replace('http', 'ws')}/signalk/v1/stream?subscribe=none`
    const clients = await Promise.all(
      ['ws-a', 'ws-b'].map(
        ($source) =>
          new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(wsUrl)
            ws.on('error', reject)
            ws.on('open', () => {
              ws.send(
                JSON.stringify({
                  context: 'vessels.self',
                  updates: [{ $source, values: [{ path: WS_PATH, value: 0 }] }]
                })
              )
              resolve(ws)
            })
          })
      )
    )
    try {
      const leaf = `${host}/signalk/v1/api/vessels/self/${WS_PATH.replace(/\./g, '/')}`
      const bothSeen = async () => {
        const res = await fetch(leaf)
        if (!res.ok) return false
        const node = await res.json()
        const seen = new Set([node.$source, ...Object.keys(node.values ?? {})])
        return seen.has('ws-a') && seen.has('ws-b')
      }
      for (let i = 0; !(await bothSeen()) && i < POLL_ATTEMPTS; i++) {
        await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS))
      }
      const res = await selfPutV1(WS_PATH.replace(/\./g, '/'), { value: 1 })
      expect(res.status).to.equal(400)
      expect((await res.json()).sources).to.have.members(['ws-a', 'ws-b'])
    } finally {
      clients.forEach((ws) => ws.close())
    }
  })

  it('keeps a handler from adding sources to its own answer', async function () {
    const res = await selfPutV1(OWN_ANSWER_PATH.replace(/\./g, '/'), {
      value: 1
    })
    expect(res.status).to.equal(409)
    expect((await res.json()).sources).to.equal(undefined)
  })

  it('runs the handler the PUT names', async function () {
    const res = await selfPutV1(URL_PATH, { value: 1, source: 'plugin-b' })
    expect(res.status).to.equal(200)
    expect((await res.json()).sources).to.equal(undefined)
    expect(handled).to.deep.equal(['plugin-b'])
  })
})
