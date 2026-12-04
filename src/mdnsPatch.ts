import * as dgram from 'node:dgram'
import type { EventEmitter } from 'node:events'
import * as os from 'node:os'
import { createDebug } from './debug'

const debug = createDebug('signalk-server:mdns-patch')
const MEMBERSHIP_ERROR_PREFIX =
  'Fatal error: Could not add membership to interface '

type BindSocket = (this: unknown, ...args: unknown[]) => Promise<unknown>

type PatchedBindSocket = BindSocket & {
  __signalkPatched?: true
}

type NetworkInterfaceModule = {
  NetworkInterface?: {
    prototype?: {
      _bindSocket?: PatchedBindSocket
    }
  }
}

type SleepModule = {
  sleep?: EventEmitter & { __signalkPatched?: true }
}

type Responder = EventEmitter & { state: string }

type Transition = (this: Responder, to: string, ...args: unknown[]) => void

type ResponderModule = {
  Responder?: {
    prototype?: { transition?: Transition & { __signalkPatched?: true } }
  }
}

// @astronautlabs/mdns looks for a wake from sleep once a minute, but takes a
// check that comes on time for one and a late one for none: every
// advertisement and query restarts about once a minute, and a real wake
// goes unnoticed. Its own check stays silent and this one, the way it was
// meant, takes its place. As the library reads the host's addresses, and
// the interface mDNS goes out on, only when it starts, it restarts too when
// either changes. No restart happens while mDNS cannot go out: the library
// would fail to find its interface and stop advertising for good.
const SLEEP_CHECK_MS = 60 * 1000
const SLEEP_FUDGE_MS = 5 * 1000
const MDNS_ADDRESS = '224.0.0.251'
const MDNS_PORT = 5353

let patchApplied = false
let activeConsoleFilterCount = 0
let restoreConsoleError: (() => void) | undefined

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

function isIgnorableMembershipError(args: unknown[]): boolean {
  const [message, error] = args

  return (
    typeof message === 'string' &&
    message.startsWith(MEMBERSHIP_ERROR_PREFIX) &&
    isErrnoException(error) &&
    error.code === 'EADDRINUSE'
  )
}

function installConsoleFilter() {
  activeConsoleFilterCount += 1

  if (activeConsoleFilterCount > 1) {
    return
  }

  const originalConsoleError = console.error

  const wrappedConsoleError: typeof console.error = (...args: unknown[]) => {
    if (isIgnorableMembershipError(args)) {
      const address = (args[0] as string).slice(MEMBERSHIP_ERROR_PREFIX.length)
      debug.enabled &&
        debug(
          `Ignoring @astronautlabs/mdns addMembership EADDRINUSE on ${address}`
        )
      return
    }

    originalConsoleError(...args)
  }

  console.error = wrappedConsoleError

  restoreConsoleError = () => {
    if (console.error === wrappedConsoleError) {
      console.error = originalConsoleError
    }
    restoreConsoleError = undefined
  }
}

function uninstallConsoleFilter() {
  if (activeConsoleFilterCount === 0) {
    return
  }

  activeConsoleFilterCount -= 1

  if (activeConsoleFilterCount === 0) {
    restoreConsoleError?.()
  }
}

// Each interface with its addresses, as the library advertises one
// interface's addresses for the hostname.
function hostAddresses(): string {
  return Object.entries(os.networkInterfaces())
    .map(([name, addresses = []]) => ({
      name,
      addresses: addresses
        .filter((address) => !address.internal)
        .map((address) => address.address)
        .sort()
        .join(',')
    }))
    .filter(({ addresses }) => addresses !== '')
    .map(({ name, addresses }) => `${name}=${addresses}`)
    .sort()
    .join(' ')
}

// The address the host sends mDNS from, '' when that cannot be told, or
// undefined when mDNS cannot go out. The library finds it by its own
// query and advertises that interface's addresses for the hostname.
// Connecting a UDP socket only asks the routing table; nothing is sent.
function mdnsSource(): Promise<string | undefined> {
  return new Promise((resolve) => {
    let socket: dgram.Socket | undefined
    let done = false
    const finish = (address: string | undefined) => {
      if (done) return
      done = true
      try {
        socket?.close()
      } catch {
        // already closed
      }
      resolve(address)
    }
    try {
      const udp = dgram.createSocket('udp4')
      socket = udp
      udp.unref()
      udp.once('error', () => finish(''))
      // A failed connect, which finds no usable route, comes to this
      // callback rather than as an 'error' event.
      udp.connect(MDNS_PORT, MDNS_ADDRESS, (error?: Error) => {
        if (error) {
          finish(undefined)
          return
        }
        try {
          const { address } = udp.address()
          finish(address === '0.0.0.0' ? undefined : address)
        } catch {
          finish('')
        }
      })
    } catch {
      finish('')
    }
  })
}

function patchSleepDetection() {
  let sleepModule: SleepModule

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    sleepModule = require('@astronautlabs/mdns/dist/sleep')
  } catch (error) {
    debug.enabled &&
      debug(`Unable to patch @astronautlabs/mdns sleep detection: ${error}`)
    return
  }

  const sleep = sleepModule.sleep
  if (!sleep || typeof sleep.emit !== 'function' || sleep.__signalkPatched) {
    return
  }

  const emit = sleep.emit.bind(sleep)
  sleep.emit = (event: string | symbol, ...args: unknown[]) =>
    event === 'wake' ? false : emit(event, ...args)

  let last = Date.now()
  let network: string | undefined
  let source = ''
  let woke = false
  const check = async () => {
    const addresses = hostAddresses()
    const found = await mdnsSource()
    if (found === undefined) return
    source = found || source
    const current = `${addresses} from ${source}`
    const changed = network !== undefined && current !== network
    network = current
    if (woke || changed) {
      debug.enabled &&
        debug(
          woke
            ? 'Woke from sleep, restarting mDNS'
            : 'Host network changed, restarting mDNS'
        )
      woke = false
      emit('wake')
    }
  }
  const runCheck = () =>
    check().catch((error) => {
      debug.enabled && debug(`Unable to check the network for mDNS: ${error}`)
    })

  void runCheck()
  setInterval(() => {
    const now = Date.now()
    if (now - last > SLEEP_CHECK_MS + SLEEP_FUDGE_MS) woke = true
    last = now
    void runCheck()
  }, SLEEP_CHECK_MS).unref()

  sleep.__signalkPatched = true
}

// The library's responders report a finished probe only when they skip it
// for records they have cached; dnssd, which the library ports, reports a
// full probe as well. An advertisement starts its service once its hostname
// is probed, so on a fresh start, with nothing cached, it would announce the
// hostname alone.
function patchProbingComplete() {
  let responderModule: ResponderModule

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    responderModule = require('@astronautlabs/mdns/dist/Responder')
  } catch (error) {
    debug.enabled &&
      debug(`Unable to patch @astronautlabs/mdns Responder: ${error}`)
    return
  }

  const prototype = responderModule.Responder?.prototype
  const transition = prototype?.transition
  if (
    !prototype ||
    typeof transition !== 'function' ||
    transition.__signalkPatched
  ) {
    return
  }

  const patched: Transition & { __signalkPatched?: true } = function (
    this: Responder,
    to: string,
    ...args: unknown[]
  ) {
    transition.call(this, to, ...args)
    // A skipped probe, which enters with a truthy argument, reports itself.
    if (to === 'responding' && !args[0] && this.state === 'responding') {
      this.emit('probingComplete')
    }
  }
  patched.__signalkPatched = true
  prototype.transition = patched
}

export function patchAstronautLabsMdns() {
  patchProbingComplete()
  patchSleepDetection()

  if (patchApplied) {
    return
  }

  let networkInterfaceModule: NetworkInterfaceModule

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    networkInterfaceModule = require('@astronautlabs/mdns/dist/NetworkInterface')
  } catch (error) {
    debug.enabled &&
      debug(`Unable to patch @astronautlabs/mdns NetworkInterface: ${error}`)
    return
  }

  const prototype = networkInterfaceModule.NetworkInterface?.prototype
  const originalBindSocket = prototype?._bindSocket

  if (typeof originalBindSocket !== 'function') {
    debug.enabled &&
      debug('Unable to patch @astronautlabs/mdns NetworkInterface._bindSocket')
    return
  }

  if (originalBindSocket.__signalkPatched) {
    patchApplied = true
    return
  }

  const patchedBindSocket: PatchedBindSocket = function patchedBindSocket(
    this: unknown,
    ...args: unknown[]
  ) {
    installConsoleFilter()

    try {
      const result = originalBindSocket.apply(this, args)
      return result.finally(() => {
        uninstallConsoleFilter()
      })
    } catch (error) {
      uninstallConsoleFilter()
      throw error
    }
  }

  patchedBindSocket.__signalkPatched = true
  networkInterfaceModule.NetworkInterface!.prototype!._bindSocket =
    patchedBindSocket
  patchApplied = true
}
