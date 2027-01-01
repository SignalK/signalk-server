import { ChildProcess, spawn } from 'child_process'
import { Transform, TransformCallback, Writable } from 'stream'
import { pgnToActisenseSerialFormat } from '@canboat/canboatjs'
import type { PGN } from '@canboat/ts-pgns'
import type { CreateDebug, DebugLogger } from './types'

// A plugin that sends a bad value usually keeps sending it, so the same
// failure is logged at most this often.
const ENCODE_FAILURE_LOG_INTERVAL_MS = 60_000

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
  private readonly encodeFailures = new Map<
    string,
    { loggedAt: number; skipped: number }
  >()

  constructor(options: ExecuteOptions) {
    super({})
    this.options = options
    const createDebug = options.createDebug ?? require('debug')
    this.debug = options.debug ?? createDebug('signalk:streams:execute')
  }

  private logEncodeFailure(text: string): void {
    const now = Date.now()
    const entry = this.encodeFailures.get(text)
    if (entry && now - entry.loggedAt < ENCODE_FAILURE_LOG_INTERVAL_MS) {
      entry.skipped++
      return
    }
    for (const [key, old] of this.encodeFailures) {
      if (now - old.loggedAt >= ENCODE_FAILURE_LOG_INTERVAL_MS) {
        this.encodeFailures.delete(key)
      }
    }
    const skipped = entry?.skipped ?? 0
    console.error(skipped > 0 ? `${text} (${skipped} more not logged)` : text)
    this.encodeFailures.set(text, { loggedAt: now, skipped: 0 })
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
        // The encoder throws on values that do not fit their field, and a
        // throw here would surface in whichever plugin emitted the PGN. It
        // is logged rather than set as the provider's error: that status
        // stays until the next one, and the connection itself still works.
        let line: string
        try {
          line = pgnToActisenseSerialFormat(pgn)
        } catch (err: unknown) {
          const reason = err instanceof Error ? err.message : String(err)
          this.logEncodeFailure(
            `${this.options.providerId}: error sending outbound PGN ${pgn?.pgn}: ${reason}`
          )
          return
        }
        this.childProcess.stdin?.write(line + '\r\n')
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
