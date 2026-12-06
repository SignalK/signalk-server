import { Transform, TransformCallback } from 'stream'
import { StringDecoder } from 'string_decoder'

interface LinerOptions {
  lineSeparator?: string
  /**
   * Called instead of logging to the console when the pending partial line
   * grows past the limit and is discarded.
   */
  onLineOverflow?: () => void
  [key: string]: unknown
}

/** Longest partial line kept while waiting for a line terminator. */
export const MAX_LINE_LENGTH = 2048

export default class Liner extends Transform {
  private readonly lineSeparator: string
  private readonly onLineOverflow?: () => void
  private lastLineData: string | null = null
  /** Joins multi-byte UTF-8 characters that are split across chunks. */
  private readonly decoder = new StringDecoder('utf8')

  constructor(options: LinerOptions = {}) {
    super({ objectMode: true })
    this.lineSeparator = options.lineSeparator ?? '\n'
    this.onLineOverflow = options.onLineOverflow
  }

  _transform(
    chunk: Buffer,
    encoding: BufferEncoding,
    done: TransformCallback
  ): void {
    let data = this.decoder.write(chunk)
    if (this.lastLineData) {
      data = this.lastLineData + data
    }

    const lines = data.split(this.lineSeparator)
    this.lastLineData = lines.splice(lines.length - 1, 1)[0] ?? null

    // Complete lines go out first so a consumer sees them before the overflow
    // report and does not take them for data that arrived after the garbage.
    for (const line of lines) {
      this.push(line)
    }

    if (this.lastLineData && this.lastLineData.length > MAX_LINE_LENGTH) {
      if (this.onLineOverflow) {
        this.onLineOverflow()
      } else {
        console.error(
          `Are you sure you are using the correct line terminator? Not going to handle lines longer than ${MAX_LINE_LENGTH} chars.`
        )
      }
      this.lastLineData = ''
    }

    done()
  }

  _flush(done: TransformCallback): void {
    const rest = this.decoder.end()
    if (rest) {
      this.lastLineData = (this.lastLineData ?? '') + rest
    }
    if (this.lastLineData) {
      this.push(this.lastLineData)
    }
    this.lastLineData = null
    done()
  }
}
