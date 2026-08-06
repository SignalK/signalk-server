import { ChildProcess, execFileSync, spawn } from 'child_process'
import { Transform, TransformCallback, Writable } from 'stream'
import { pgnToActisenseSerialFormat } from '@canboat/canboatjs'
import { getPGNWithNumber } from '@canboat/ts-pgns'
import type { PGN } from '@canboat/ts-pgns'
import type { CreateDebug, DebugLogger } from './types'

// The canboat Rust binary's gateway bridges accept analyzer JSON on
// stdin and encode it against the canboat schema in-process. When that
// binary is on PATH the spawned child is one of its shims, so outbound
// PGNs are handed over as JSON — one schema drives both directions —
// instead of being pre-encoded with canboatjs. With the C tools (or no
// canboat at all) the wire format written to the child is unchanged.
// Probed once: PATH does not change within a server run.
let nativeJsonTx: boolean | undefined
function canEncodeNatively(): boolean {
  if (nativeJsonTx === undefined) {
    try {
      execFileSync(process.platform === 'win32' ? 'where' : 'which', [
        'canboat'
      ])
      nativeJsonTx = true
    } catch {
      nativeJsonTx = false
    }
  }
  return nativeJsonTx
}

interface ExecuteOptions {
  command: string
  // With args, command is the program itself and no shell parses anything,
  // so values from the settings can be passed safely.
  args?: string[]
  app: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(event: string, cb: (...args: any[]) => void): void
    emit(event: string, ...args: unknown[]): void
    setProviderStatus(id: string, msg: string): void
    setProviderError(id: string, msg: string): void
  }
  providerId: string
  toChildProcess?: string
  restartOnClose?: boolean
  restartThrottleTime?: number
  createDebug?: CreateDebug
  debug?: DebugLogger
  [key: string]: unknown
}

export default class Execute extends Transform {
  private readonly options: ExecuteOptions
  private readonly debug: DebugLogger
  childProcess!: ChildProcess
  private pipeTo: Writable | null = null
  private lastStartupTime = 0
  private stopped = false

  constructor(options: ExecuteOptions) {
    super({})
    this.options = options
    const createDebug = options.createDebug ?? require('debug')
    this.debug = options.debug ?? createDebug('signalk:streams:execute')
  }

  _transform(
    chunk: Buffer,
    encoding: BufferEncoding,
    done: TransformCallback
  ): void {
    this.childProcess.stdin?.write(chunk.toString())
    done()
  }

  pipe<T extends NodeJS.WritableStream>(pipeTo: T): T {
    this.pipeTo = pipeTo as unknown as Writable
    this.startProcess(this.options.command)

    const stdOutEvent = this.options.toChildProcess ?? 'toChildProcess'
    this.debug(
      'Using event ' + stdOutEvent + " for output to child process's stdin"
    )

    this.options.app.on(stdOutEvent, (d: string) => {
      try {
        this.childProcess.stdin?.write(d + '\n')
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err)
        console.log('execute:' + message)
      }
    })

    if (stdOutEvent === 'nmea2000out') {
      this.options.app.on('nmea2000JsonOut', (pgn: PGN) => {
        // Runs inside an app-emitter handler: an uncaught throw from
        // either encoder would take the server down.
        try {
          if (canEncodeNatively()) {
            // Check against the shared schema before handing over, so a
            // malformed plugin PGN surfaces as a provider error here
            // instead of a warning inside the child's stderr. Field
            // contents are not validated: canboat's encoders treat an
            // absent or unrecognised field as "not available" rather
            // than an error, so there is nothing to reject against
            // short of a schema-walking validator.
            if (
              typeof pgn?.pgn !== 'number' ||
              getPGNWithNumber(pgn.pgn) === undefined
            ) {
              this.options.app.setProviderError(
                this.options.providerId,
                `outbound PGN rejected: unknown PGN ${pgn?.pgn}`
              )
              return
            }
            this.childProcess.stdin?.write(JSON.stringify(pgn) + '\r\n')
          } else {
            this.childProcess.stdin?.write(
              pgnToActisenseSerialFormat(pgn) + '\r\n'
            )
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err)
          this.options.app.setProviderError(
            this.options.providerId,
            `outbound PGN ${pgn?.pgn} not sent: ${message}`
          )
        }
      })
      this.options.app.emit('nmea2000OutAvailable')
    }

    super.pipe(pipeTo)
    return pipeTo
  }

  end(): this {
    this.debug('end, killing child process')
    this.stopped = true
    this.childProcess.kill()
    if (this.pipeTo) {
      this.pipeTo.end()
    }
    return this
  }

  private startProcess(command: string): void {
    const { args } = this.options
    const label = args ? [command, ...args].join(' ') : command
    this.debug(`starting |${label}|`)
    if (args) {
      this.childProcess = spawn(command, args)
    } else if (process.platform === 'win32') {
      this.childProcess = spawn('cmd', ['/c', command])
    } else {
      this.childProcess = spawn('sh', ['-c', command])
    }
    this.lastStartupTime = Date.now()
    this.options.app.setProviderStatus(this.options.providerId, 'Started')

    // A write that lands as the child is exiting fails asynchronously
    // (EPIPE), and an unhandled 'error' on a stream terminates the
    // process — the try/catch around the write sites only covers
    // synchronous throws. Report and carry on: the close handler below
    // already owns restarting.
    this.childProcess.stdin?.on('error', (err: Error) => {
      this.options.app.setProviderError(
        this.options.providerId,
        `write to |${command}| failed: ${err.message}`
      )
    })

    this.childProcess.stderr?.on('data', (data: Buffer) => {
      const msg = data.toString()
      this.options.app.setProviderError(this.options.providerId, msg)
      console.error(msg)
    })

    this.childProcess.stdout?.on('data', (data: Buffer) => {
      if (this.debug.enabled) {
        this.debug(data.toString())
      }
      this.push(data)
    })

    // Without a shell a missing program fails the spawn itself; 'close'
    // follows and restarts it like any other exit.
    this.childProcess.on('error', (err: Error) => {
      this.options.app.setProviderError(
        this.options.providerId,
        `|${label}| ${err.message}`
      )
    })

    this.childProcess.on('close', (code: number | null) => {
      const msg = `|${label}| exited with ${code}`
      console.error(msg)
      if (this.stopped) return
      if (
        this.options.restartOnClose === undefined ||
        this.options.restartOnClose
      ) {
        const throttleTime = (this.options.restartThrottleTime ?? 60) * 1000

        const sinceLast = Date.now() - this.lastStartupTime
        if (sinceLast > throttleTime) {
          this.startProcess(command)
        } else {
          const nextStart = throttleTime - sinceLast
          const waitMsg = `Waiting ${nextStart / 1000} seconds to restart`
          this.options.app.setProviderStatus(this.options.providerId, waitMsg)
          this.debug(waitMsg)
          setTimeout(() => {
            this.startProcess(command)
          }, nextStart)
        }
      }
    })
  }
}
