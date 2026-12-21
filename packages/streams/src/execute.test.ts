import { expect } from 'chai'
import { Writable } from 'stream'
import Execute from './execute'
import { createMockApp, createDebugStub } from './test-helpers'

function createCollectingWritable(): Writable & { chunks: string[] } {
  const chunks: string[] = []
  const writable = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) {
      chunks.push(chunk.toString())
      writable.emit('chunk', chunk.toString())
      callback()
    }
  })
  return Object.assign(writable, { chunks })
}

describe('Execute', () => {
  it('captures stdout from child process', function (done) {
    this.timeout(5000)
    const app = createMockApp()
    const exec = new Execute({
      command: 'echo hello',
      app,
      providerId: 'test-exec',
      restartOnClose: false,
      createDebug: createDebugStub()
    })

    const writable = createCollectingWritable()
    writable.on('chunk', () => {
      if (writable.chunks.join('').includes('hello')) {
        expect(app.providerStatuses.some((s) => s.msg === 'Started')).to.equal(
          true
        )
        exec.end()
        done()
      }
    })
    exec.pipe(writable)
  })

  it('reports stderr on app provider error', function (done) {
    this.timeout(5000)
    const app = createMockApp()
    const origSetError = app.setProviderError.bind(app)
    app.setProviderError = (id: string, msg: string) => {
      origSetError(id, msg)
      if (msg.includes('error')) {
        exec.end()
        done()
      }
    }

    const exec = new Execute({
      command: 'echo error >&2',
      app,
      providerId: 'test-exec',
      restartOnClose: false,
      createDebug: createDebugStub()
    })

    const writable = createCollectingWritable()
    exec.pipe(writable)
  })

  it('writes to child process stdin via app event', function (done) {
    this.timeout(5000)
    const app = createMockApp()
    const origSetStatus = app.setProviderStatus.bind(app)
    app.setProviderStatus = (id: string, msg: string) => {
      origSetStatus(id, msg)
      if (msg === 'Started') {
        setImmediate(() => app.emit('testInput', 'hello from event'))
      }
    }

    const exec = new Execute({
      command: 'cat',
      app,
      providerId: 'test-exec',
      toChildProcess: 'testInput',
      restartOnClose: false,
      createDebug: createDebugStub()
    })

    const writable = createCollectingWritable()
    writable.on('chunk', () => {
      if (writable.chunks.join('').includes('hello from event')) {
        exec.end()
        done()
      }
    })
    exec.pipe(writable)
  })

  it('passes args to the program without a shell', function (done) {
    this.timeout(5000)
    const app = createMockApp()
    const exec = new Execute({
      command: 'printf',
      args: ['%s', '$(echo injected); echo injected'],
      app,
      providerId: 'test-exec',
      restartOnClose: false,
      createDebug: createDebugStub()
    })

    const writable = createCollectingWritable()
    writable.on('chunk', () => {
      const output = writable.chunks.join('')
      if (output.includes('echo injected')) {
        expect(output).to.equal('$(echo injected); echo injected')
        exec.end()
        done()
      }
    })
    exec.pipe(writable)
  })

  it('reports a program that cannot be started', function (done) {
    this.timeout(5000)
    const app = createMockApp()
    const origSetError = app.setProviderError.bind(app)
    app.setProviderError = (id: string, msg: string) => {
      origSetError(id, msg)
      if (msg.includes('ENOENT')) {
        exec.end()
        done()
      }
    }

    const exec = new Execute({
      command: 'no-such-program-for-signalk-tests',
      args: [],
      app,
      providerId: 'test-exec',
      restartOnClose: false,
      createDebug: createDebugStub()
    })

    exec.pipe(createCollectingWritable())
  })

  it('logs an outbound PGN that cannot be encoded, once a minute', function (done) {
    this.timeout(5000)
    const app = createMockApp()
    const exec = new Execute({
      command: 'cat',
      app,
      providerId: 'test-exec',
      toChildProcess: 'nmea2000out',
      restartOnClose: false,
      createDebug: createDebugStub()
    })
    const writable = createCollectingWritable()
    exec.pipe(writable)

    const logged: string[] = []
    const origError = console.error
    const origNow = Date.now
    let now = 1_000_000
    console.error = (msg: string) => logged.push(msg)
    Date.now = () => now
    // A heading above 2π does not fit the field.
    const sendBad = () =>
      app.emit('nmea2000JsonOut', {
        pgn: 127250,
        dst: 255,
        fields: { heading: 7, reference: 'True' }
      })
    try {
      expect(sendBad).to.not.throw()
      sendBad()
      sendBad()
      now += 60_000
      sendBad()
    } finally {
      console.error = origError
      Date.now = origNow
    }

    expect(logged).to.have.length(2)
    expect(logged[0]).to.match(
      /^test-exec: error sending outbound PGN 127250: .*Heading/
    )
    expect(logged[1]).to.match(/\(2 more not logged\)$/)
    expect(app.providerErrors).to.deep.equal([])

    app.emit('nmea2000JsonOut', {
      pgn: 127250,
      dst: 255,
      fields: { heading: 1, reference: 'True' }
    })
    writable.on('chunk', () => {
      if (writable.chunks.join('').includes(',127250,')) {
        exec.end()
        done()
      }
    })
  })
})
