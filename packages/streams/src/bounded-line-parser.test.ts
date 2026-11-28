import { expect } from 'chai'
import BoundedLineParser from './bounded-line-parser'

const MAX = 16

function collect(parser: BoundedLineParser): string[] {
  const lines: string[] = []
  parser.on('data', (line: string) => lines.push(line))
  return lines
}

describe('BoundedLineParser', () => {
  it('splits lines across chunk boundaries', () => {
    const parser = new BoundedLineParser(MAX, () => {})
    const lines = collect(parser)

    parser.write('$GP')
    parser.write('GLL\n$GPGGA\n')

    expect(lines).to.deep.equal(['$GPGLL', '$GPGGA'])
  })

  it('drops pending bytes beyond the limit and reports it', () => {
    let overflows = 0
    const parser = new BoundedLineParser(MAX, () => overflows++)
    const lines = collect(parser)

    parser.write(Buffer.alloc(MAX + 1, 0xaf))
    parser.write('\n$GPGLL\n')

    expect(overflows).to.equal(1)
    expect(lines).to.deep.equal(['$GPGLL'])
  })

  it('keeps a line of exactly the limit', () => {
    let overflows = 0
    const parser = new BoundedLineParser(MAX, () => overflows++)
    const lines = collect(parser)

    parser.write('a'.repeat(MAX))
    parser.write('\n')

    expect(overflows).to.equal(0)
    expect(lines).to.deep.equal(['a'.repeat(MAX)])
  })

  it('drops a line whose newline arrives in the chunk that crosses the limit', () => {
    let overflows = 0
    const parser = new BoundedLineParser(MAX, () => overflows++)
    const lines = collect(parser)

    parser.write('a'.repeat(MAX))
    parser.write('b\n$GPGLL\n')

    expect(overflows).to.equal(1)
    expect(lines).to.deep.equal(['$GPGLL'])
  })

  it('keeps a line of exactly the limit completed in a later chunk', () => {
    let overflows = 0
    const parser = new BoundedLineParser(MAX, () => overflows++)
    const lines = collect(parser)

    parser.write('a'.repeat(MAX - 1))
    parser.write('b\n$GPGLL\n')

    expect(overflows).to.equal(0)
    expect(lines).to.deep.equal(['a'.repeat(MAX - 1) + 'b', '$GPGLL'])
  })

  it('drops an oversized line within one chunk and keeps its neighbours', () => {
    let overflows = 0
    const parser = new BoundedLineParser(MAX, () => overflows++)
    const lines = collect(parser)

    parser.write(`$GPGGA\n${'a'.repeat(MAX + 1)}\n$GPGLL\n`)

    expect(overflows).to.equal(1)
    expect(lines).to.deep.equal(['$GPGGA', '$GPGLL'])
  })

  it('discards the rest of an overflowing line and reports it once', () => {
    let overflows = 0
    const parser = new BoundedLineParser(MAX, () => overflows++)
    const lines = collect(parser)

    parser.write(Buffer.alloc(MAX + 1, 0xaf))
    parser.write(Buffer.alloc(MAX + 1, 0xaf))
    parser.write('tail\n$GPGLL\n')

    expect(overflows).to.equal(1)
    expect(lines).to.deep.equal(['$GPGLL'])
  })

  it('does not pass on a discarded line when the stream ends', () => {
    const parser = new BoundedLineParser(MAX, () => {})
    const lines = collect(parser)

    parser.write(Buffer.alloc(MAX + 1, 0xaf))
    parser.write('tail')
    parser.end()

    expect(lines).to.deep.equal([])
  })
})
