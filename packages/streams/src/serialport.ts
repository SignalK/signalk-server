import { execSync } from 'child_process'
import { Transform, TransformCallback } from 'stream'
import shellescape from 'any-shell-escape'
import BoundedLineParser from './bounded-line-parser'
import type { CreateDebug, DebugLogger } from './types'

interface SerialStreamOptions {
  device: string
  baudrate: number
  app: {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on(event: string, cb: (...args: any[]) => void): void
    emit(event: string, ...args: unknown[]): void
    emitPropertyValue(name: string, value: unknown): void
    setProviderStatus(id: string, msg: string): void
    setProviderError(id: string, msg: string): void
  }
  providerId: string
  toStdout?: string | string[]
  maxPendingWrites?: number
  reconnect?: boolean
  createDebug?: CreateDebug
}

// Most bytes buffered without a newline: far above any NMEA sentence but
// still holding a long Signal K delta.
export const MAX_LINE_LENGTH = 64 * 1024

export default class SerialStream extends Transform {
  private readonly options: SerialStreamOptions
  private readonly debug: DebugLogger
  private serial: import('serialport').SerialPort | null = null
  private reconnectEnabled: boolean
  private reconnectDelay = 1000
  private isFirstError = true
  private readonly maxPendingWrites: number
  private reconnectTimeout: ReturnType<typeof setTimeout> | null = null
  private lineOverflowReported = false

  constructor(options: SerialStreamOptions) {
    super()

    this.options = options
    this.reconnectEnabled = options.reconnect ?? true
    this.maxPendingWrites = options.maxPendingWrites ?? 5

    const createDebug = options.createDebug ?? require('debug')
    this.debug = createDebug('signalk:streams:serialport')

    let pendingWrites = 0
    const stdOutEvents = Array.isArray(this.options.toStdout)
      ? [...this.options.toStdout]
      : ([this.options.toStdout].filter(Boolean) as string[])
    const standardOutEventName = `serial-${this.options.providerId}-toStdout`
    stdOutEvents.push(standardOutEventName)

    for (const event of stdOutEvents) {
      this.options.app.on(event, (d: string | Buffer) => {
        if (!this.serial) {
          return
        }
        if (pendingWrites > this.maxPendingWrites) {
          this.debug('Buffer overflow, not writing:' + d)
          return
        }
        this.debug('Writing:' + d)
        const data = Buffer.isBuffer(d) ? d : d + '\r\n'
        const flushed = this.serial.write(data, (err) => {
          if (err) {
            this.debug('Write error: ' + err.message)
          }
        })
        setImmediate(() => {
          this.options.app.emit('connectionwrite', {
            providerId: this.options.providerId
          })
        })
        if (!flushed) {
          pendingWrites++
          this.serial.once('drain', () => {
            pendingWrites--
          })
        }
      })
    }

    this.options.app.emitPropertyValue('serialport', {
      id: this.options.providerId,
      eventNames: {
        toStdout: standardOutEventName
      }
    })

    this.start()
  }

  start(): void {
    if (this.serial !== null) {
      this.serial.unpipe(this)
      this.serial.removeAllListeners()
      this.serial = null
    }

    if (this.reconnectEnabled === false) {
      return
    }

    if (process.env['PRESERIALCOMMAND']) {
      execSync(
        `${process.env['PRESERIALCOMMAND']} ${shellescape(this.options.device)}`
      )
    }

    const { SerialPort } = require('serialport') as typeof import('serialport')

    this.serial = new SerialPort({
      path: this.options.device,
      baudRate: this.options.baudrate
    })

    this.serial.on('open', () => {
      this.reconnectDelay = 1000
      this.options.app.setProviderStatus(
        this.options.providerId,
        `Connected to ${this.options.device}`
      )
      this.isFirstError = true
      this.lineOverflowReported = false
      const parser = new BoundedLineParser(MAX_LINE_LENGTH, () =>
        this.reportLineOverflow()
      )
      this.serial!.pipe(parser).pipe(this)
    })

    // Closing the port in end() emits close, or "Port is not open" if it
    // never opened, and neither means the device went away.
    this.serial.on('error', (x: Error) => {
      if (!this.reconnectEnabled) {
        return
      }
      this.options.app.setProviderError(this.options.providerId, x.message)
      if (this.isFirstError) {
        console.log(x.message)
      }
      this.debug(x.message)
      this.isFirstError = false
      this.scheduleReconnect(x.message)
    })

    this.serial.on('close', (err?: Error | null) => {
      if (!this.reconnectEnabled) {
        return
      }
      this.options.app.setProviderError(
        this.options.providerId,
        'Closed, reconnecting...'
      )
      this.scheduleReconnect(err?.message ?? 'Closed')
    })
  }

  end(): this {
    this.reconnectEnabled = false
    if (this.reconnectTimeout) {
      clearTimeout(this.reconnectTimeout)
    }
    if (this.serial) {
      this.serial.close()
    }
    return this
  }

  _transform(
    chunk: Buffer,
    encoding: BufferEncoding,
    done: TransformCallback
  ): void {
    if (this.lineOverflowReported) {
      this.lineOverflowReported = false
      this.options.app.setProviderStatus(
        this.options.providerId,
        `Connected to ${this.options.device}`
      )
    }
    this.push(chunk)
    done()
  }

  // Reported once per run of garbage so a continuous stream does not flood
  // the provider status.
  private reportLineOverflow(): void {
    if (this.lineOverflowReported) {
      return
    }
    this.lineOverflowReported = true
    this.options.app.setProviderError(
      this.options.providerId,
      `No line delimiter received from ${this.options.device} within ${MAX_LINE_LENGTH} bytes, discarding data. Check wiring and baud rate.`
    )
  }

  // The retry message is the last error before the port reopens, so it
  // becomes Last Error on reconnect; it carries the cause to keep that useful.
  private scheduleReconnect(cause: string): void {
    this.reconnectDelay *= this.reconnectDelay < 60 * 1000 ? 1.5 : 1
    const msg = `Not connected (retry delay ${(
      this.reconnectDelay / 1000
    ).toFixed(0)} s): ${cause}`
    this.debug(msg)
    this.options.app.setProviderError(this.options.providerId, msg)
    this.reconnectTimeout = setTimeout(() => this.start(), this.reconnectDelay)
  }
}
