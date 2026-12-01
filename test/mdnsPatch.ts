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

  // The address the routing table picks for mDNS; '' makes the lookup fail.
  let mdnsSource = '192.168.0.10'

  beforeEach(() => {
    mdnsSource = '192.168.0.10'
    dgram.createSocket = () => {
      const socket = new EventEmitter() as EventEmitter &
        Record<string, unknown>
      socket.unref = () => socket
      socket.close = () => undefined
      socket.address = () => ({ address: mdnsSource })
      socket.connect = (_port: number, _address: string, done: () => void) => {
        const source = mdnsSource
        process.nextTick(() =>
          source ? done() : socket.emit('error', new Error('ENETUNREACH'))
        )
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
    delete require.cache[helperModulePath]
  })

  // Lets the patch finish reading the network state.
  const settle = () => new Promise((resolve) => setImmediate(resolve))

  // The library's sleep emitter, patched, with the check the patch runs.
  async function patchedSleep() {
    const sleep = new EventEmitter()
    let check: (() => void) | undefined
    Module._load = ((request, parent, isMain) => {
      if (request === sleepRequest) {
        return { sleep }
      }
      return originalLoad(request, parent, isMain)
    }) as LoadFn
    global.setInterval = ((fn: () => void, ms: number) => {
      if (ms === CHECK_MS) check = fn
      return originalSetInterval(fn, ms)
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
    return { sleep, check: check!, wakes: () => wakes }
  }

  it('does not pass on the wake the library reports for a check on time', async () => {
    const { sleep, wakes } = await patchedSleep()
    sleep.emit('wake')
    expect(wakes()).to.equal(0)
  })

  it('reports a wake only when its check comes late, as after sleep', async () => {
    let now = originalNow()
    Date.now = () => now
    const { check, wakes } = await patchedSleep()
    // Timers fire a little late; that is not sleep.
    const tick = async (ms: number) => {
      now += ms
      check()
      await settle()
    }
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
    let now = originalNow()
    Date.now = () => now
    let address = '192.168.0.10'
    os.networkInterfaces = () => ({
      eth0: [{ address, internal: false }],
      lo: [{ address: '127.0.0.1', internal: true }]
    })
    const { check, wakes } = await patchedSleep()
    const tick = async () => {
      now += CHECK_MS
      check()
      await settle()
    }
    await tick()
    expect(wakes()).to.equal(0)
    address = '10.0.0.5'
    await tick()
    expect(wakes()).to.equal(1)
    await tick()
    expect(wakes()).to.equal(1)
  })

  it('reports a wake when mDNS goes out on another interface', async () => {
    let now = originalNow()
    Date.now = () => now
    os.networkInterfaces = () => ({
      eth0: [{ address: '192.168.0.10', internal: false }],
      wlan0: [{ address: '10.0.0.5', internal: false }]
    })
    const { check, wakes } = await patchedSleep()
    const tick = async () => {
      now += CHECK_MS
      check()
      await settle()
    }
    await tick()
    expect(wakes()).to.equal(0)
    // The default route moves to wlan0; the addresses stay the same.
    mdnsSource = '10.0.0.5'
    await tick()
    expect(wakes()).to.equal(1)
    await tick()
    expect(wakes()).to.equal(1)
  })

  it('reports no wake while the interface for mDNS cannot be found', async () => {
    let now = originalNow()
    Date.now = () => now
    mdnsSource = ''
    const { check, wakes } = await patchedSleep()
    const tick = async () => {
      now += CHECK_MS
      check()
      await settle()
    }
    await tick()
    await tick()
    expect(wakes()).to.equal(0)
  })
})
