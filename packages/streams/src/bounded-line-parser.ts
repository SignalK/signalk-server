import { Transform, TransformCallback } from 'stream'

const NEWLINE = 0x0a

/**
 * Splits a byte stream on `\n` into utf8 strings, without the line ending.
 * A line longer than `maxLineLength` bytes is never passed on: it is discarded
 * up to its terminating newline and `onOverflow` is called once for it. This
 * also keeps a stream that never ends a line (wrong baud rate, miswired
 * talker) from growing the buffer without bound.
 */
export default class BoundedLineParser extends Transform {
  private readonly maxLineLength: number
  private readonly onOverflow: () => void
  private pending: Buffer = Buffer.alloc(0)
  private discarding = false

  constructor(maxLineLength: number, onOverflow: () => void) {
    super({ encoding: 'utf8' })
    this.maxLineLength = maxLineLength
    this.onOverflow = onOverflow
  }

  _transform(
    chunk: Buffer,
    encoding: BufferEncoding,
    done: TransformCallback
  ): void {
    let data = Buffer.concat([this.pending, chunk])
    let position: number
    while ((position = data.indexOf(NEWLINE)) !== -1) {
      if (this.discarding) {
        this.discarding = false
      } else if (position > this.maxLineLength) {
        this.onOverflow()
      } else {
        this.push(data.subarray(0, position))
      }
      data = data.subarray(position + 1)
    }
    if (this.discarding) {
      data = Buffer.alloc(0)
    } else if (data.length > this.maxLineLength) {
      data = Buffer.alloc(0)
      this.discarding = true
      this.onOverflow()
    }
    this.pending = data
    done()
  }

  _flush(done: TransformCallback): void {
    if (!this.discarding) {
      this.push(this.pending)
    }
    this.pending = Buffer.alloc(0)
    done()
  }
}
