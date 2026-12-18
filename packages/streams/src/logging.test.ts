import { expect } from 'chai'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { setTimeout as delay } from 'timers/promises'
import CanboatJs from './canboatjs'
import {
  createMockApp,
  collectStreamOutput,
  createDebugStub
} from './test-helpers'
import { getFullLogDir, listLogFiles, getLogger, HourlyLogger } from './logging'
import type { LoggingApp } from './logging'
import { compressLogFile } from './log-compressor'
import { gunzipSync } from 'zlib'

function createLoggingApp(
  overrides: Partial<LoggingApp['config']> = {}
): LoggingApp {
  return {
    config: {
      configPath: overrides.configPath ?? '/tmp/test-signalk',
      settings: {
        loggingDirectory: overrides.settings?.loggingDirectory,
        keepMostRecentLogsOnly: overrides.settings?.keepMostRecentLogsOnly,
        logCountToKeep: overrides.settings?.logCountToKeep,
        compressOldLogs: overrides.settings?.compressOldLogs
      }
    }
  }
}

describe('logging', () => {
  describe('getFullLogDir', () => {
    it('uses configPath when no loggingDirectory is set', () => {
      const app = createLoggingApp({ configPath: '/tmp/my-config' })
      expect(getFullLogDir(app)).to.equal('/tmp/my-config')
    })

    it('uses loggingDirectory from settings when set (absolute)', () => {
      const app = createLoggingApp({
        configPath: '/tmp/my-config',
        settings: { loggingDirectory: '/var/log/signalk' }
      })
      expect(getFullLogDir(app)).to.equal('/var/log/signalk')
    })

    it('resolves relative loggingDirectory against configPath', () => {
      const app = createLoggingApp({
        configPath: '/tmp/my-config',
        settings: { loggingDirectory: 'logs' }
      })
      expect(getFullLogDir(app)).to.equal('/tmp/my-config/logs')
    })

    it('uses explicit logdir parameter when provided', () => {
      const app = createLoggingApp({ configPath: '/tmp/my-config' })
      expect(getFullLogDir(app, '/custom/dir')).to.equal('/custom/dir')
    })

    it('resolves relative logdir parameter against configPath', () => {
      const app = createLoggingApp({ configPath: '/tmp/my-config' })
      expect(getFullLogDir(app, 'relative-dir')).to.equal(
        '/tmp/my-config/relative-dir'
      )
    })
  })

  describe('listLogFiles', () => {
    let tmpDir: string

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-test-'))
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('lists only matching log files', (done) => {
      fs.writeFileSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log'), '')
      fs.writeFileSync(path.join(tmpDir, 'skserver-raw_2024-01-16T13.log'), '')
      fs.writeFileSync(path.join(tmpDir, 'other-file.txt'), '')
      fs.writeFileSync(path.join(tmpDir, 'README.md'), '')

      const app = createLoggingApp({ configPath: tmpDir })
      listLogFiles(app, (err, files) => {
        expect(err).to.equal(undefined)
        expect(files).to.have.length(2)
        expect(files).to.include('skserver-raw_2024-01-15T12.log')
        expect(files).to.include('skserver-raw_2024-01-16T13.log')
        done()
      })
    })

    it('returns error for non-existent directory', (done) => {
      const app = createLoggingApp({ configPath: '/nonexistent/path' })
      listLogFiles(app, (err) => {
        expect(err).to.not.equal(undefined)
        done()
      })
    })

    it('returns empty array for directory with no log files', (done) => {
      const app = createLoggingApp({ configPath: tmpDir })
      listLogFiles(app, (err, files) => {
        expect(err).to.equal(undefined)
        expect(files).to.have.length(0)
        done()
      })
    })
  })

  describe('getLogger', () => {
    let tmpDir: string

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-test-'))
    })

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    const readLogPayload = async () => {
      const deadline = Date.now() + 1500
      while (Date.now() < deadline) {
        const file = fs
          .readdirSync(tmpDir)
          .find((name) => name.endsWith('.log'))
        if (file) {
          const content = fs.readFileSync(path.join(tmpDir, file), 'utf8')
          if (content.endsWith('\n')) {
            return content.trimEnd().split(';').slice(2).join(';')
          }
        }
        await delay(10)
      }
      throw new Error('Timed out waiting for a complete log record')
    }

    it('retains a parsed NMEA 2000 message without updates', async () => {
      const stream = new CanboatJs({
        app: createMockApp(),
        providerId: 'test-provider',
        createDebug: createDebugStub()
      })
      const output = collectStreamOutput(stream)
      stream.end(
        '2024-01-01T00:00:00.000Z,2,127250,204,255,8,00,10,6e,01,00,ff,7f,fd'
      )
      const messages = await output
      expect(messages).to.have.length(1)
      expect(messages[0]).to.have.property('pgn', 127250)
      expect(messages[0]).not.to.have.property('updates')
      getLogger(
        createLoggingApp({
          configPath: tmpDir,
          settings: { keepMostRecentLogsOnly: false }
        }),
        'A'
      )(messages[0])
      expect(JSON.parse(await readLogPayload())).to.deep.equal(messages[0])
    })

    it('retains object fields and embedded binary bytes', async () => {
      const message = {
        source: 'sensor',
        data: Buffer.from([0, 128, 255]),
        label: 'a;b'
      }
      getLogger(
        createLoggingApp({
          configPath: tmpDir,
          settings: { keepMostRecentLogsOnly: false }
        }),
        'test'
      )(message)
      expect(JSON.parse(await readLogPayload())).to.deep.equal({
        source: 'sensor',
        data: { type: 'Buffer', data: [0, 128, 255] },
        label: 'a;b'
      })
    })

    it('keeps text buffers in the same format as text input', async () => {
      const sentence = '$GPGLL,4916.45,N,12311.12,W,225444,A,*1D'
      getLogger(
        createLoggingApp({
          configPath: tmpDir,
          settings: { keepMostRecentLogsOnly: false }
        }),
        'N'
      )(Buffer.from(sentence))
      expect(await readLogPayload()).to.equal(sentence)
    })

    it('returns a function that writes log messages', function (done) {
      this.timeout(2000)
      const app = createLoggingApp({
        configPath: tmpDir,
        settings: { keepMostRecentLogsOnly: false }
      })
      const logger = getLogger(app, 'test')

      logger('hello log message')

      const check = setInterval(() => {
        const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.log'))
        if (files.length > 0) {
          const content = fs.readFileSync(path.join(tmpDir, files[0]!), 'utf8')
          if (content.includes('hello log message')) {
            clearInterval(check)
            expect(content).to.include('test')
            done()
          }
        }
      }, 10)
    })

    it('writes JSON for messages with updates property', function (done) {
      this.timeout(2000)
      const app = createLoggingApp({
        configPath: tmpDir,
        settings: { keepMostRecentLogsOnly: false }
      })
      const logger = getLogger(app, 'delta')

      const delta = { updates: [{ values: [{ path: 'a', value: 1 }] }] }
      logger(delta)

      const check = setInterval(() => {
        const files = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.log'))
        if (files.length > 0) {
          const content = fs.readFileSync(path.join(tmpDir, files[0]!), 'utf8')
          if (content.includes('"updates"')) {
            clearInterval(check)
            expect(content).to.include('delta')
            done()
          }
        }
      }, 10)
    })
  })

  describe('HourlyLogger', () => {
    let tmpDir: string
    const loggers: HourlyLogger[] = []

    function createLogger(
      options: {
        filesToKeep?: number
        compress?: boolean
        now?: () => Date
      } = {}
    ): HourlyLogger {
      const logger = new HourlyLogger({ fullLogDir: tmpDir, ...options })
      logger.on('error', () => undefined)
      loggers.push(logger)
      return logger
    }

    async function closeAll(): Promise<void> {
      await Promise.all(
        loggers.splice(0, loggers.length).map(async (logger) => {
          logger.destroy()
          await logger.settled()
        })
      )
    }

    async function waitUntil(
      predicate: () => boolean,
      timeoutMs = 5000
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs
      while (!predicate()) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out, directory holds: ${fs.readdirSync(tmpDir).join(', ')}`
          )
        }
        await delay(20)
      }
    }

    function read(file: string): string {
      return fs.readFileSync(path.join(tmpDir, file), 'utf8')
    }

    const at = (isoLocal: string) => () => new Date(isoLocal)

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-log-test-'))
    })

    afterEach(async () => {
      await closeAll()
      await delay(50)
      fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('compresses a log file and removes the original', async () => {
      const file = path.join(tmpDir, 'skserver-raw_2024-01-15T12.log')
      const content = '1700000000000;N;$GPGLL,4916.45,N\n'
      fs.writeFileSync(file, content)

      const compressed = await compressLogFile(file)

      expect(compressed).to.equal(`${file}.gz`)
      expect(fs.existsSync(file)).to.equal(false)
      expect(gunzipSync(fs.readFileSync(compressed)).toString()).to.equal(
        content
      )
    })

    it('leaves no archive behind when the source cannot be read', async () => {
      let error: Error | undefined
      try {
        await compressLogFile(path.join(tmpDir, 'missing.log'))
      } catch (e) {
        error = e as Error
      }
      expect(error).to.not.equal(undefined)
      expect(fs.readdirSync(tmpDir)).to.have.length(0)
    })

    it('keeps an existing archive when the source cannot be read', async function () {
      if (process.getuid?.() === 0) {
        this.skip()
      }
      const file = path.join(tmpDir, 'skserver-raw_2024-01-15T12.log')
      const archive = `${file}.gz`
      fs.writeFileSync(file, 'unreadable hour\n')
      fs.writeFileSync(archive, 'earlier hour')
      fs.chmodSync(file, 0o000)

      try {
        let error: Error | undefined
        try {
          await compressLogFile(file)
        } catch (e) {
          error = e as Error
        }
        expect(error).to.not.equal(undefined)
        expect(fs.readFileSync(archive, 'utf8')).to.equal('earlier hour')
        expect(fs.existsSync(file)).to.equal(true)
      } finally {
        fs.chmodSync(file, 0o644)
      }
    })

    it('writes to an hour-named file', async () => {
      const logger = createLogger({ now: at('2024-01-15T12:30:00') })
      logger.write('first record\n')
      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log'))
      )
      expect(read('skserver-raw_2024-01-15T12.log')).to.equal('first record\n')
    })

    it('rotates to the next hour and archives the closed file', async () => {
      let now = new Date('2024-01-15T12:30:00')
      const logger = createLogger({ now: () => now })
      logger.write('first record\n')
      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log'))
      )

      now = new Date('2024-01-15T13:05:00')
      logger.write('second record\n')

      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log.gz'))
      )
      expect(
        gunzipSync(
          fs.readFileSync(
            path.join(tmpDir, 'skserver-raw_2024-01-15T12.log.gz')
          )
        ).toString()
      ).to.equal('first record\n')
      await waitUntil(
        () =>
          fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T13.log')) &&
          read('skserver-raw_2024-01-15T13.log') === 'second record\n'
      )
    })

    it('closes an idle file when its hour passes, without starting a new one', async () => {
      let now = new Date('2024-01-15T12:30:00')
      const logger = createLogger({ now: () => now })
      logger.write('only record\n')
      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log'))
      )

      now = new Date('2024-01-15T13:01:00')
      logger.rotateIfHourChanged()

      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log.gz'))
      )
      expect(
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T13.log'))
      ).to.equal(false)
    })

    it('keeps the record of a write that lands during rotation', async () => {
      let now = new Date('2024-01-15T12:59:59')
      const logger = createLogger({ now: () => now })
      logger.write('last of the hour\n')
      now = new Date('2024-01-15T13:00:00')
      logger.write('first of the next hour\n')

      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log.gz'))
      )
      await waitUntil(
        () =>
          fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T13.log')) &&
          read('skserver-raw_2024-01-15T13.log') === 'first of the next hour\n'
      )
      expect(
        gunzipSync(
          fs.readFileSync(
            path.join(tmpDir, 'skserver-raw_2024-01-15T12.log.gz')
          )
        ).toString()
      ).to.equal('last of the hour\n')
    })

    it('compresses files left over from an earlier run', async () => {
      fs.writeFileSync(
        path.join(tmpDir, 'skserver-raw_2020-01-01T00.log'),
        'records from before the restart\n'
      )
      createLogger({ now: at('2024-01-15T12:30:00') })

      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2020-01-01T00.log.gz'))
      )
      expect(
        gunzipSync(
          fs.readFileSync(
            path.join(tmpDir, 'skserver-raw_2020-01-01T00.log.gz')
          )
        ).toString()
      ).to.equal('records from before the restart\n')
      expect(
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2020-01-01T00.log'))
      ).to.equal(false)
    })

    it('appends to the current hour file left over from an earlier run', async () => {
      fs.writeFileSync(
        path.join(tmpDir, 'skserver-raw_2024-01-15T12.log'),
        'before the restart\n'
      )
      const logger = createLogger({ now: at('2024-01-15T12:40:00') })
      logger.write('after the restart\n')

      await waitUntil(
        () =>
          read('skserver-raw_2024-01-15T12.log') ===
          'before the restart\nafter the restart\n'
      )
      expect(
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log.gz'))
      ).to.equal(false)
    })

    it('removes a temporary archive left by an interrupted run', async () => {
      const temp = path.join(tmpDir, 'skserver-raw_2024-01-15T11.log.gz.tmp')
      fs.writeFileSync(temp, 'half an archive')
      createLogger({ now: at('2024-01-15T12:30:00') })

      await waitUntil(() => !fs.existsSync(temp))
    })

    it('leaves rotated files uncompressed when compression is disabled', async () => {
      let now = new Date('2024-01-15T12:30:00')
      const logger = createLogger({ compress: false, now: () => now })
      logger.write('first record\n')
      await waitUntil(() =>
        fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log'))
      )

      now = new Date('2024-01-15T13:05:00')
      logger.write('second record\n')
      await waitUntil(
        () =>
          fs.existsSync(path.join(tmpDir, 'skserver-raw_2024-01-15T13.log')) &&
          read('skserver-raw_2024-01-15T13.log') === 'second record\n'
      )

      expect(read('skserver-raw_2024-01-15T12.log')).to.equal('first record\n')
      expect(
        fs.readdirSync(tmpDir).filter((n) => n.endsWith('.gz'))
      ).to.have.length(0)
      await logger.settled()
    })

    it('deletes files beyond the retention limit', async () => {
      for (const hour of ['08', '09', '10']) {
        fs.writeFileSync(
          path.join(tmpDir, `skserver-raw_2024-01-15T${hour}.log.gz`),
          ''
        )
      }
      createLogger({
        filesToKeep: 2,
        compress: false,
        now: at('2024-01-15T12:30:00')
      })

      await waitUntil(() => fs.readdirSync(tmpDir).length === 2)
      expect(fs.readdirSync(tmpDir).sort()).to.deep.equal([
        'skserver-raw_2024-01-15T09.log.gz',
        'skserver-raw_2024-01-15T10.log.gz'
      ])
    })

    it('lists compressed log files alongside uncompressed ones', (done) => {
      fs.writeFileSync(path.join(tmpDir, 'skserver-raw_2024-01-15T12.log'), '')
      fs.writeFileSync(
        path.join(tmpDir, 'skserver-raw_2024-01-15T13.log.gz'),
        ''
      )

      listLogFiles(createLoggingApp({ configPath: tmpDir }), (err, files) => {
        expect(err).to.equal(undefined)
        expect(files).to.have.length(2)
        expect(files).to.include('skserver-raw_2024-01-15T13.log.gz')
        done()
      })
    })
  })
})
