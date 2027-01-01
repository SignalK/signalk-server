import { expect } from 'chai'
import { AddressInfo, createServer, Server, Socket } from 'net'
import Simple from './simple'
type SimpleOptions = ConstructorParameters<typeof Simple>[0]
import { createMockApp, createDebugStub } from './test-helpers'

const BATTERY = {
  pgn: 127508,
  prio: 2,
  dst: 255,
  fields: { instance: 0, voltage: 26.27, current: -63.9 }
}
const BATTERY_YDWG = '09F21400 00 43 0A 81 FD FF FF FF\r\n'
const WAIT_TIMEOUT = 2000
const POLL_INTERVAL = 5

interface Gateway {
  server: Server
  port: number
  sockets: Socket[]
  received: string
}

async function startGateway(): Promise<Gateway> {
  const server = createServer()
  const gateway: Gateway = { server, port: 0, sockets: [], received: '' }
  server.on('connection', (socket: Socket) => {
    gateway.sockets.push(socket)
    socket.on('data', (data: Buffer) => {
      gateway.received += data.toString()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  gateway.port = (server.address() as AddressInfo).port
  return gateway
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + WAIT_TIMEOUT
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`)
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL))
  }
}

type MockApp = ReturnType<typeof createMockApp>

function startConnection(app: MockApp, providerId: string, port: number) {
  const simpleApp = app as unknown as SimpleOptions['app']
  return new Simple({
    app: simpleApp,
    providerId,
    type: 'NMEA2000',
    subOptions: {
      app: simpleApp,
      providerId,
      type: 'ydwg02-wasm',
      host: '127.0.0.1',
      port,
      jsonOutEvent: `${providerId}JsonOut`
    } as SimpleOptions['subOptions'],
    emitPropertyValue: () => undefined,
    onPropertyValues: () => undefined,
    createDebug: createDebugStub()
  })
}

// The gateway accepting the socket comes a tick before the client's
// 'connect', which is when the transport starts writing.
const clientConnected = (app: MockApp, providerId: string) =>
  waitFor(
    () =>
      app.providerStatuses.some(
        ({ id, msg }) => id === providerId && msg.startsWith('Connected to')
      ),
    `${providerId} to connect`
  )

async function stopGateway(gateway: Gateway): Promise<void> {
  gateway.sockets.forEach((socket) => socket.destroy())
  await new Promise((resolve) => gateway.server.close(resolve))
}

describe('Simple wasm gateway TX', () => {
  it('writes each connection’s outbound frames to its own gateway only', async () => {
    const app = createMockApp()
    const gateways = [await startGateway(), await startGateway()]
    const connections = gateways.map((gateway, i) =>
      startConnection(app, `bus${i + 1}`, gateway.port)
    )

    try {
      await Promise.all([
        clientConnected(app, 'bus1'),
        clientConnected(app, 'bus2')
      ])
      app.emit('bus2JsonOut', BATTERY)
      // TCP keeps order: had bus2's frame gone to the first gateway too,
      // it would arrive there ahead of bus1's.
      app.emit('bus1JsonOut', BATTERY)
      await waitFor(
        () => gateways.every((g) => g.received.length >= BATTERY_YDWG.length),
        'both gateways to receive a frame'
      )

      expect(gateways[0]!.received).to.equal(BATTERY_YDWG)
      expect(gateways[1]!.received).to.equal(BATTERY_YDWG)
    } finally {
      connections.forEach((connection) => connection.end())
      await Promise.all(gateways.map(stopGateway))
    }
  })

  it('leaves a restarted connection one transmit subscription', async () => {
    const app = createMockApp()
    const gateways = [await startGateway(), await startGateway()]
    const first = startConnection(app, 'bus1', gateways[0]!.port)
    let second: Simple | undefined

    try {
      await clientConnected(app, 'bus1')
      first.end()
      app.providerStatuses.length = 0
      second = startConnection(app, 'bus1', gateways[1]!.port)
      await clientConnected(app, 'bus1')

      expect(app.listenerCount('bus1JsonOut')).to.equal(1)
      expect(app.listenerCount('ydwg02-out:bus1')).to.equal(1)
    } finally {
      first.end()
      second?.end()
      await Promise.all(gateways.map(stopGateway))
    }
  })
})

const IPG_DEFAULT_PORT = 6543

function startIpgConnection(app: MockApp, port?: unknown) {
  const simpleApp = app as unknown as SimpleOptions['app']
  return new Simple({
    app: simpleApp,
    providerId: 'ipg',
    type: 'NMEA2000',
    subOptions: {
      app: simpleApp,
      providerId: 'ipg',
      type: 'maretron-ipg-wasm',
      host: '127.0.0.1',
      ...(port === undefined ? {} : { port })
    } as SimpleOptions['subOptions'],
    emitPropertyValue: () => undefined,
    onPropertyValues: () => undefined,
    createDebug: createDebugStub()
  })
}

describe('Simple maretron-ipg-wasm', () => {
  for (const [label, port] of [
    ['no port', undefined],
    ['an empty port', '']
  ] as const) {
    it(`connects on the IPG default port given ${label}`, () => {
      const app = createMockApp()
      const targets: unknown[][] = []
      // Stubbed so the test needs no free port 6543 on the host.
      const connect = Socket.prototype.connect
      Socket.prototype.connect = function (
        this: Socket,
        ...args: unknown[]
      ): Socket {
        targets.push(args.slice(0, 2))
        return this
      } as typeof Socket.prototype.connect
      let connection: Simple | undefined
      try {
        connection = startIpgConnection(app, port)

        expect(targets).to.deep.equal([[IPG_DEFAULT_PORT, '127.0.0.1']])
        expect(app.providerErrors).to.deep.equal([])
      } finally {
        Socket.prototype.connect = connect
        connection?.end()
      }
    })
  }

  it('refuses an explicit port 0', () => {
    const app = createMockApp()
    const connection = startIpgConnection(app, 0)
    connection.end()

    expect(app.providerErrors).to.deep.equal([
      {
        id: 'ipg',
        msg: 'host and port are required for a TCP wasm N2K connection'
      }
    ])
  })
})

describe('Simple TCP wasm gateways', () => {
  for (const type of ['maretron-ipg-wasm', 'w2k-1-n2k-actisense-wasm']) {
    it(`${type} connects over TCP when a serial device is left in its options`, () => {
      const app = createMockApp()
      const simpleApp = app as unknown as SimpleOptions['app']
      const targets: unknown[][] = []
      const connect = Socket.prototype.connect
      Socket.prototype.connect = function (
        this: Socket,
        ...args: unknown[]
      ): Socket {
        targets.push(args.slice(0, 2))
        return this
      } as typeof Socket.prototype.connect
      let connection: Simple | undefined
      try {
        connection = new Simple({
          app: simpleApp,
          providerId: 'gateway',
          type: 'NMEA2000',
          subOptions: {
            app: simpleApp,
            providerId: 'gateway',
            type,
            host: '127.0.0.1',
            port: 6543,
            device: '/dev/ttyUSB-left-from-ngt1'
          } as SimpleOptions['subOptions'],
          emitPropertyValue: () => undefined,
          onPropertyValues: () => undefined,
          createDebug: createDebugStub()
        })

        expect(targets).to.deep.equal([[6543, '127.0.0.1']])
        expect(app.providerErrors).to.deep.equal([])
      } finally {
        Socket.prototype.connect = connect
        connection?.end()
      }
    })
  }
})
