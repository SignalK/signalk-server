import { expect } from 'chai'
import { Writable } from 'stream'
import { execFileSync } from 'child_process'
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
  it('rejects an unknown outbound PGN instead of writing it', function (done) {
    this.timeout(5000)
    // The native JSON path only engages when the canboat binary is on
    // PATH; without it the canboatjs encoder runs and this check does
    // not apply.
    let haveCanboat = true
    try {
      execFileSync(process.platform === 'win32' ? 'where' : 'which', [
        'canboat'
      ])
    } catch {
      haveCanboat = false
    }
    if (!haveCanboat) {
      this.skip()
      return
    }

    const app = createMockApp()
    const origSetStatus = app.setProviderStatus.bind(app)
    app.setProviderStatus = (id: string, msg: string) => {
      origSetStatus(id, msg)
      if (msg === 'Started') {
        setImmediate(() => {
          // 999999 is not in the schema, so nothing may reach the child.
          app.emit('nmea2000JsonOut', { pgn: 999999, fields: {} })
        })
      }
    }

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
    setTimeout(() => {
      const rejected = app.providerErrors.some((e) =>
        e.msg.includes('unknown PGN 999999')
      )
      exec.end()
      expect(rejected).to.equal(true)
      expect(writable.chunks.join('')).to.not.include('999999')
      done()
    }, 500)
  })

  it('survives writes to a child whose stdin is closed', function (done) {
    this.timeout(5000)
    // A write to a closed pipe fails asynchronously with EPIPE, which
    // arrives as an 'error' event rather than a throw at the write
    // site — unhandled, that terminates the process. (Verified: this
    // condition does fire the event; a child that has merely exited
    // does not reliably do so.)
    const app = createMockApp()
    const exec = new Execute({
      // Closes stdin, then lingers so the writes land on a dead pipe.
      command: 'exec 0<&-; sleep 0.5',
      app,
      providerId: 'test-exec',
      toChildProcess: 'testInput',
      restartOnClose: false,
      createDebug: createDebugStub()
    })

    const writable = createCollectingWritable()
    exec.pipe(writable)

    setTimeout(() => {
      for (let i = 0; i < 200; i++) {
        app.emit('testInput', 'x'.repeat(9000))
      }
    }, 100)

    setTimeout(() => {
      const reported = app.providerErrors.some((e) => e.msg.includes('failed:'))
      exec.end()
      // The point is that we got here at all: an unhandled stdin error
      // would have taken the process down before this ran.
      expect(reported).to.equal(true)
      done()
    }, 900)
  })
})
