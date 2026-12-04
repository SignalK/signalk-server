import { expect } from 'chai'
import { EventEmitter } from 'node:events'

type LoadFn = (
  request: string,
  parent: NodeModule | null,
  isMain: boolean
) => unknown

// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require('node:module') as typeof import('node:module') & {
  _load: LoadFn
}

const helperModulePath = require.resolve('../dist/mdnsPatch.js')
const networkInterfaceRequest = '@astronautlabs/mdns/dist/NetworkInterface'

describe('patchAstronautLabsMdns', () => {
  const originalLoad = Module._load

  afterEach(() => {
    Module._load = originalLoad
    delete require.cache[helperModulePath]
  })

  function loadPatchedHelper(bindSocket: () => Promise<unknown>) {
    class FakeNetworkInterface {}

    ;(
      FakeNetworkInterface.prototype as { _bindSocket: typeof bindSocket }
    )._bindSocket = bindSocket

    Module._load = ((request, parent, isMain) => {
      if (request === networkInterfaceRequest) {
        return { NetworkInterface: FakeNetworkInterface }
      }

      return originalLoad(request, parent, isMain)
    }) as LoadFn

    delete require.cache[helperModulePath]

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { patchAstronautLabsMdns } = require('../dist/mdnsPatch.js') as {
      patchAstronautLabsMdns: () => void
    }

    patchAstronautLabsMdns()

    return FakeNetworkInterface
  }

  it('suppresses @astronautlabs/mdns EADDRINUSE membership noise', async () => {
    const logged: unknown[][] = []
    const originalConsoleError = console.error

    console.error = (...args: unknown[]) => {
      logged.push(args)
    }

    try {
      const ignoredError = new Error(
        'addMembership EADDRINUSE'
      ) as NodeJS.ErrnoException
      ignoredError.code = 'EADDRINUSE'

      const FakeNetworkInterface = loadPatchedHelper(async () => {
        console.error(
          'Fatal error: Could not add membership to interface 192.168.0.148',
          ignoredError
        )
        console.error('should still be logged')
      })

      await (
        FakeNetworkInterface.prototype as {
          _bindSocket: () => Promise<unknown>
        }
      )._bindSocket()

      expect(logged).to.have.length(1)
      expect(logged[0][0]).to.equal('should still be logged')
    } finally {
      console.error = originalConsoleError
    }
  })

  it('leaves other membership errors visible', async () => {
    const logged: unknown[][] = []
    const originalConsoleError = console.error

    console.error = (...args: unknown[]) => {
      logged.push(args)
    }

    try {
      const visibleError = new Error(
        'addMembership EACCES'
      ) as NodeJS.ErrnoException
      visibleError.code = 'EACCES'

      const FakeNetworkInterface = loadPatchedHelper(async () => {
        console.error(
          'Fatal error: Could not add membership to interface 192.168.0.148',
          visibleError
        )
      })

      await (
        FakeNetworkInterface.prototype as {
          _bindSocket: () => Promise<unknown>
        }
      )._bindSocket()

      expect(logged).to.have.length(1)
      expect(logged[0][0]).to.equal(
        'Fatal error: Could not add membership to interface 192.168.0.148'
      )
      expect(logged[0][1]).to.equal(visibleError)
    } finally {
      console.error = originalConsoleError
    }
  })

  it('does not clobber a later console.error wrapper on uninstall', async () => {
    const originalConsoleError = console.error
    const logged: unknown[][] = []
    const laterConsoleError: typeof console.error = (...args: unknown[]) => {
      logged.push(args)
    }

    console.error = (...args: unknown[]) => {
      logged.push(['original', ...args])
    }

    try {
      const FakeNetworkInterface = loadPatchedHelper(async () => {
        console.error = laterConsoleError
      })

      await (
        FakeNetworkInterface.prototype as {
          _bindSocket: () => Promise<unknown>
        }
      )._bindSocket()

      expect(console.error).to.equal(laterConsoleError)

      console.error('still wrapped')

      expect(logged).to.deep.equal([['still wrapped']])
    } finally {
      console.error = originalConsoleError
    }
  })
})

describe('patchAstronautLabsMdns sleep detection', () => {
  const originalLoad = Module._load
  const originalSetInterval = global.setInterval
  const originalNow = Date.now
  const sleepRequest = '@astronautlabs/mdns/dist/sleep'
  const CHECK_MS = 60 * 1000

  // The modules themselves, which the patch reads at each check.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const os = require('node:os') as { networkInterfaces: unknown }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const dgram = require('node:dgram') as { createSocket: unknown }
  const originalNetworkInterfaces = os.networkInterfaces
  const originalCreateSocket = dgram.createSocket

  // What the routing table answers for mDNS: the source address, 'no route',
  // 'prohibited', or 'broken' for a socket that fails before it asks.
  let route = '192.168.0.10'
  let address = '192.168.0.10'
  let wired = 'eth0'
  let idle: Record<string, unknown[]> = {}
  let opened = 0
  let closed = 0
  let interval: ReturnType<typeof setInterval> | undefined

  beforeEach(() => {
    route = '192.168.0.10'
    address = '192.168.0.10'
    wired = 'eth0'
    idle = {}
    opened = 0
    closed = 0
    os.networkInterfaces = () => ({
      [wired]: [{ address, internal: false }],
      wlan0: [{ address: '10.0.0.5', internal: false }],
      lo: [{ address: '127.0.0.1', internal: true }],
      ...idle
    })
    dgram.createSocket = () => {
      opened++
      const socket = new EventEmitter() as EventEmitter &
        Record<string, unknown>
      socket.unref = () => socket
      socket.close = () => {
        closed++
      }
      socket.address = () => ({ address: route, family: 'IPv4', port: 40000 })
      // Like node:dgram: a failed connect goes to the callback, a failed
      // bind to 'error'.
      socket.connect = (
        _port: number,
        _address: string,
        done: (error?: Error) => void
      ) => {
        const answer = route
        process.nextTick(() => {
          if (answer === 'no route') {
            done(
              Object.assign(new Error('connect ENETUNREACH'), {
                code: 'ENETUNREACH'
              })
            )
          } else if (answer === 'prohibited') {
            done(Object.assign(new Error('connect EACCES'), { code: 'EACCES' }))
          } else if (answer === 'broken') {
            socket.emit(
              'error',
              Object.assign(new Error('bind EMFILE'), { code: 'EMFILE' })
            )
          } else {
            done()
          }
        })
      }
      return socket
    }
  })

  afterEach(() => {
    Module._load = originalLoad
    global.setInterval = originalSetInterval
    Date.now = originalNow
    os.networkInterfaces = originalNetworkInterfaces
    dgram.createSocket = originalCreateSocket
    clearInterval(interval)
    interval = undefined
    delete require.cache[helperModulePath]
    expect(closed, 'sockets closed').to.equal(opened)
  })

  // Lets the patch finish reading the network state.
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  // The library's sleep emitter, patched, with a way to run its check once
  // the given time has passed.
  async function patchedSleep() {
    let now = originalNow()
    Date.now = () => now
    const sleep = new EventEmitter()
    let check: (() => void) | undefined
    Module._load = ((request, parent, isMain) => {
      if (request === sleepRequest) {
        return { sleep }
      }
      return originalLoad(request, parent, isMain)
    }) as LoadFn
    global.setInterval = ((fn: () => void, ms: number) => {
      const handle = originalSetInterval(fn, ms)
      if (ms === CHECK_MS) {
        check = fn
        interval = handle
      }
      return handle
    }) as typeof global.setInterval
    delete require.cache[helperModulePath]
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { patchAstronautLabsMdns } = require('../dist/mdnsPatch.js') as {
      patchAstronautLabsMdns: () => void
    }
    patchAstronautLabsMdns()
    global.setInterval = originalSetInterval
    await settle()
    let wakes = 0
    sleep.on('wake', () => wakes++)
    const tick = async (ms = CHECK_MS) => {
      now += ms
      check!()
      await settle()
    }
    return { sleep, tick, wakes: () => wakes }
  }

  it('does not pass on the wake the library reports for a check on time', async () => {
    const { sleep, wakes } = await patchedSleep()
    sleep.emit('wake')
    expect(wakes()).to.equal(0)
  })

  it('reports a wake only when its check comes late, as after sleep', async () => {
    const { tick, wakes } = await patchedSleep()
    // Timers fire a little late; that is not sleep.
    await tick(CHECK_MS + 1000)
    await tick(CHECK_MS + 1000)
    expect(wakes()).to.equal(0)
    await tick(10 * CHECK_MS)
    expect(wakes()).to.equal(1)
    await tick(CHECK_MS + 1000)
    await tick(CHECK_MS + 1000)
    expect(wakes()).to.equal(1)
  })

  it('reports a wake when the host addresses change', async () => {
    const { tick, wakes } = await patchedSleep()
    await tick()
    expect(wakes()).to.equal(0)
    address = '192.168.0.11'
    await tick()
    expect(wakes()).to.equal(1)
    await tick()
    expect(wakes()).to.equal(1)
  })

  it('reports a wake when an address moves to another interface', async () => {
    const { tick, wakes } = await patchedSleep()
    await tick()
    expect(wakes()).to.equal(0)
    // eth0 joins a bridge, which takes over its address.
    wired = 'br0'
    await tick()
    expect(wakes()).to.equal(1)
  })

  it('reports no wake when an interface without addresses comes or goes', async () => {
    const { tick, wakes } = await patchedSleep()
    idle = { docker0: [], lo1: [{ address: '::1', internal: true }] }
    await tick()
    idle = {}
    await tick()
    expect(wakes()).to.equal(0)
  })

  it('reports a wake when mDNS goes out on another interface', async () => {
    const { tick, wakes } = await patchedSleep()
    await tick()
    expect(wakes()).to.equal(0)
    // The default route moves to wlan0; the addresses stay the same.
    route = '10.0.0.5'
    await tick()
    expect(wakes()).to.equal(1)
    await tick()
    expect(wakes()).to.equal(1)
  })

  it('reports one wake for a late check that finds the network changed', async () => {
    const { tick, wakes } = await patchedSleep()
    route = '10.0.0.5'
    await tick(10 * CHECK_MS)
    expect(wakes()).to.equal(1)
  })

  it('holds its wakes while no route leads to mDNS', async () => {
    const { tick, wakes } = await patchedSleep()
    route = 'no route'
    address = '192.168.0.11'
    await tick()
    await tick(10 * CHECK_MS)
    expect(wakes()).to.equal(0)
    // The wake from sleep comes once a route is back, and only once.
    route = '192.168.0.10'
    address = '192.168.0.10'
    await tick()
    expect(wakes()).to.equal(1)
    await tick()
    expect(wakes()).to.equal(1)
  })

  it('holds its wakes while the route for mDNS cannot be used', async () => {
    const { tick, wakes } = await patchedSleep()
    // A prohibit route, and a route on an interface without an address.
    for (const unusable of ['prohibited', '0.0.0.0']) {
      route = unusable
      address = address === '192.168.0.10' ? '192.168.0.11' : '192.168.0.10'
      await tick()
    }
    expect(wakes()).to.equal(0)
    route = '192.168.0.10'
    await tick()
    expect(wakes()).to.equal(0)
  })

  it('reports no wake when the route comes back unchanged', async () => {
    const { tick, wakes } = await patchedSleep()
    route = 'no route'
    await tick()
    route = '192.168.0.10'
    await tick()
    expect(wakes()).to.equal(0)
  })

  it('reports the changes found once the route is back', async () => {
    const { tick, wakes } = await patchedSleep()
    route = 'no route'
    await tick()
    route = '10.0.0.5'
    address = '192.168.0.11'
    await tick()
    expect(wakes()).to.equal(1)
  })

  it('keeps the last source while it cannot be told', async () => {
    const { tick, wakes } = await patchedSleep()
    route = 'broken'
    await tick()
    route = '192.168.0.10'
    await tick()
    expect(wakes()).to.equal(0)
    route = 'broken'
    address = '192.168.0.11'
    await tick()
    expect(wakes()).to.equal(1)
  })
})

describe('patchAstronautLabsMdns probing', () => {
  const originalLoad = Module._load
  const sleepRequest = '@astronautlabs/mdns/dist/sleep'
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { Responder } = require('@astronautlabs/mdns/dist/Responder') as {
    Responder: new (
      intf: unknown,
      records: unknown[],
      bridgeable: unknown[]
    ) => EventEmitter &
      Record<string, unknown> & {
        start: () => void
        stop: () => void
      }
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { ARecord } = require('@astronautlabs/mdns/dist/ResourceRecord') as {
    ARecord: new (fields: { name: string; address: string }) => unknown
  }
  const hadOwnTransition = Object.prototype.hasOwnProperty.call(
    Responder.prototype,
    'transition'
  )
  const ownTransition = (Responder.prototype as Record<string, unknown>)
    .transition

  afterEach(() => {
    Module._load = originalLoad
    delete require.cache[helperModulePath]
    if (hadOwnTransition) {
      ;(Responder.prototype as Record<string, unknown>).transition =
        ownTransition
    } else {
      delete (Responder.prototype as Record<string, unknown>).transition
    }
  })

  function patch() {
    // No sleep check: it is not what these tests are about.
    Module._load = ((request, parent, isMain) =>
      request === sleepRequest
        ? {}
        : originalLoad(request, parent, isMain)) as LoadFn
    delete require.cache[helperModulePath]
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { patchAstronautLabsMdns } = require('../dist/mdnsPatch.js') as {
      patchAstronautLabsMdns: () => void
    }
    patchAstronautLabsMdns()
    patchAstronautLabsMdns()
  }

  // A responder for a hostname on an interface whose cache has the hostname
  // or not, and whose probe finds no conflict.
  function hostnameResponder(cached: boolean) {
    const intf = Object.assign(new EventEmitter(), {
      cache: { has: () => cached, hasConflictWith: () => false }
    })
    const responder = new Responder(
      intf,
      [new ARecord({ name: 'host.local.', address: '192.168.0.10' })],
      []
    )
    responder.createProbe = () => {
      const handlers: Record<string, (early: boolean) => void> = {}
      const probe = {
        add: () => probe,
        bridgeable: () => probe,
        once: (event: string, handler: (early: boolean) => void) => {
          handlers[event] = handler
          return probe
        },
        start: () => process.nextTick(() => handlers.complete(false))
      }
      return probe
    }
    responder.createMulticastResponse = () => {
      const response = {
        add: () => response,
        repeat: () => response,
        start: () => undefined
      }
      return response
    }
    let completed = 0
    responder.on('probingComplete', () => completed++)
    return { responder, completed: () => completed }
  }

  const settle = () => new Promise((resolve) => setImmediate(resolve))

  it('reports a finished probe after probing in full', async () => {
    patch()
    const { responder, completed } = hostnameResponder(false)
    responder.start()
    await settle()
    expect(completed()).to.equal(1)
    responder.stop()
  })

  it('reports a probe skipped for cached records once', async () => {
    patch()
    const { responder, completed } = hostnameResponder(true)
    responder.start()
    await settle()
    expect(completed()).to.equal(1)
    responder.stop()
  })
})
