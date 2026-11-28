import { Transform, TransformCallback } from 'stream'

const NEWLINE = 0x0a

/**
 * Splits a byte stream on `\n` into utf8 strings, without the line ending.
 * Once more than `maxLineLength` bytes are pending without a newline they are
 * discarded and `onOverflow` is called, so a stream that never ends a line
 * (wrong baud rate, miswired talker) cannot grow the buffer without bound.
 */
export default class BoundedLineParser extends Transform {
  private readonly maxLineLength: number
  private readonly onOverflow: () => void
  private pending: Buffer = Buffer.alloc(0)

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
      this.push(data.subarray(0, position))
      data = data.subarray(position + 1)
    }
    if (data.length > this.maxLineLength) {
      data = Buffer.alloc(0)
      this.onOverflow()
    }
    this.pending = data
    done()
  }

  _flush(done: TransformCallback): void {
    this.push(this.pending)
    this.pending = Buffer.alloc(0)
    done()
  }
}
