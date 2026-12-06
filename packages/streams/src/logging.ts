/*
 * Copyright 2017 Scott Bender (scott@scottbender.net)
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import fs, { createWriteStream, mkdirSync, type WriteStream } from 'fs'
import path from 'path'
import { Writable } from 'stream'
import { compressLogFile } from './log-compressor'
import type { CreateDebug } from './types'

export interface LoggingApp {
  config: {
    configPath: string
    settings: {
      loggingDirectory?: string
      keepMostRecentLogsOnly?: boolean
      logCountToKeep?: number
      compressOldLogs?: boolean
    }
  }
}

let debug: (...args: unknown[]) => void = require('debug')(
  'signalk:streams:logging'
)

const LOG_BASE_NAME = 'skserver-raw_'
const filenamePattern = /skserver-raw_\d\d\d\d-\d\d-\d\dT\d\d\.log(\.gz)?$/
const loggers: Record<string, HourlyLogger> = {}

const pad = (n: number) => String(n).padStart(2, '0')

// Same shape strftime produced for the old %Y-%m-%dT%H pattern, in local time
// so the hour shown in the admin UI is the hour the boat's clock showed.
export const hourOf = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours()
  )}`

/**
 * Writes records to `skserver-raw_<hour>.log`, opens the next hour's file when
 * the hour changes and hands each finished file to `compressLogFile`.
 *
 * The file being written is never read, copied or renamed: rotation closes the
 * only descriptor that can append to it before compression starts, so records
 * cannot arrive after a copy has been taken. Compressing the finished file in
 * place (rather than into a staging copy) keeps that guarantee without any of
 * the late-write handling it used to need.
 */
export class HourlyLogger extends Writable {
  private readonly fullLogDir: string
  private readonly filesToKeep: number | undefined
  private readonly compressOldLogs: boolean
  private readonly now: () => Date
  private stream: WriteStream | undefined
  private currentHour: string | undefined
  private readonly rotationTimer: NodeJS.Timeout
  private readonly compressionRuns = new Set<Promise<void>>()

  constructor(options: {
    fullLogDir: string
    filesToKeep?: number
    compress?: boolean
    /** Test seam: the clock this logger believes in. */
    now?: () => Date
    createDebug?: CreateDebug
  }) {
    super()
    this.fullLogDir = options.fullLogDir
    this.filesToKeep = options.filesToKeep
    this.compressOldLogs = options.compress !== false
    this.now = options.now ?? (() => new Date())
    if (options.createDebug) {
      debug = options.createDebug('signalk:streams:logging')
    }
    mkdirSync(this.fullLogDir, { recursive: true })
    // With no output at all a write never happens, so the last hour of a quiet
    // log would stay open and uncompressed. Closing an idle file needs no
    // opening of the next one; the next write does that.
    this.rotationTimer = setInterval(() => this.rotateIfHourChanged(), 60_000)
    this.rotationTimer.unref()
    void this.recoverLeftovers()
  }

  _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    try {
      this.open(this.now())
    } catch (e) {
      callback(e as Error)
      return
    }
    this.stream!.write(chunk, encoding, callback)
  }

  _final(callback: (error?: Error | null) => void): void {
    clearInterval(this.rotationTimer)
    const stream = this.stream
    this.stream = undefined
    if (!stream) {
      callback()
      return
    }
    stream.end(() => {
      callback()
      this.archive(String(stream.path))
    })
  }

  _destroy(error: Error | null, callback: (error?: Error | null) => void) {
    clearInterval(this.rotationTimer)
    this.stream?.destroy()
    this.stream = undefined
    callback(error)
  }

  /**
   * Closes the current file if the clock has moved to another hour. Exposed so
   * tests do not have to wait for the interval.
   */
  rotateIfHourChanged(): void {
    if (this.stream && hourOf(this.now()) !== this.currentHour) {
      this.closeStream()
    }
  }

  /** Resolves once every compression this logger started has finished. */
  async settled(): Promise<void> {
    while (this.compressionRuns.size > 0) {
      await Promise.all([...this.compressionRuns])
    }
  }

  private open(date: Date): void {
    const hour = hourOf(date)
    if (this.stream && hour === this.currentHour) {
      return
    }
    this.closeStream()
    this.currentHour = hour
    const filename = path.join(this.fullLogDir, `${LOG_BASE_NAME}${hour}.log`)
    const stream = createWriteStream(filename, { flags: 'a' })
    // Without a listener an emitted 'error' would become an uncaught
    // exception and take the server down.
    stream.on('error', (err: Error) => this.emit('error', err))
    this.stream = stream
  }

  private closeStream(): void {
    const stream = this.stream
    if (!stream) {
      return
    }
    this.stream = undefined
    stream.end(() => this.archive(String(stream.path)))
  }

  private archive(filename: string): void {
    if (!this.compressOldLogs) {
      this.deleteOldFiles()
      return
    }
    const run = compressLogFile(filename)
      .catch((e: Error) => {
        debug(`Could not compress ${filename}: ${e.message}`)
      })
      .then(() => this.deleteOldFiles())
    this.compressionRuns.add(run)
    void run.then(() => this.compressionRuns.delete(run))
  }

  /**
   * A run that was killed leaves a half-written `<name>.gz.tmp` (its source is
   * untouched) or a finished `.log` whose compression never started. Both are
   * settled here, oldest first so a restarted server does not compete with
   * itself for CPU.
   */
  private async recoverLeftovers(): Promise<void> {
    let names: string[]
    try {
      names = await fs.promises.readdir(this.fullLogDir)
    } catch (e) {
      console.error(e)
      return
    }
    const currentHour = hourOf(this.now())
    for (const name of names.sort()) {
      const filename = path.join(this.fullLogDir, name)
      if (name.endsWith('.gz.tmp')) {
        fs.promises.unlink(filename).catch((e: Error) => console.error(e))
        continue
      }
      if (!this.compressOldLogs || !name.endsWith('.log')) {
        continue
      }
      if (
        !filenamePattern.test(name) ||
        name === `${LOG_BASE_NAME}${currentHour}.log`
      ) {
        continue
      }
      try {
        await compressLogFile(filename)
        debug(`Compressed leftover ${filename}`)
      } catch (e) {
        debug(
          `Could not compress leftover ${filename}: ${(e as Error).message}`
        )
      }
    }
    this.deleteOldFiles()
  }

  private deleteOldFiles(): void {
    if (this.filesToKeep === undefined) {
      return
    }
    fs.readdir(this.fullLogDir, (err, names) => {
      if (err) {
        console.error(err)
        return
      }
      const files = names.filter((name) => filenamePattern.test(name)).sort()
      const numToDelete = files.length - this.filesToKeep!
      for (let i = 0; i < numToDelete; i++) {
        const fileName = path.join(this.fullLogDir, files[i]!)
        debug(`Deleting ${fileName}`)
        fs.unlink(fileName, (unlinkErr) => {
          if (unlinkErr) {
            console.error(unlinkErr)
          } else {
            debug(`${fileName} was deleted`)
          }
        })
      }
    })
  }
}

export function getLogger(
  app: LoggingApp,
  discriminator = '',
  logdir?: string
): (msg: unknown) => void {
  const fullLogdir = getFullLogDir(app, logdir)

  if (!loggers[fullLogdir]) {
    debug(`logging to ${fullLogdir}`)
    const keepOnlyRecent =
      app.config.settings.keepMostRecentLogsOnly === undefined ||
      app.config.settings.keepMostRecentLogsOnly
    const logger = new HourlyLogger({
      fullLogDir: fullLogdir,
      filesToKeep: keepOnlyRecent
        ? app.config.settings.logCountToKeep
        : undefined,
      compress: app.config.settings.compressOldLogs !== false
    })
    logger.on('error', (err: Error) => {
      console.error(`Error opening data logging file: ${err.message}`)
    })
    loggers[fullLogdir] = logger
  }

  const logger = loggers[fullLogdir]!

  return (msg: unknown) => {
    try {
      logger.write(
        Date.now() +
          ';' +
          discriminator +
          ';' +
          (typeof msg === 'object' && msg !== null && !Buffer.isBuffer(msg)
            ? JSON.stringify(msg)
            : String(msg)) +
          '\n'
      )
    } catch (e) {
      console.error(e)
    }
  }
}

export function getFullLogDir(app: LoggingApp, logdir?: string): string {
  const dir =
    logdir || app.config.settings.loggingDirectory || app.config.configPath
  return path.isAbsolute(dir) ? dir : path.join(app.config.configPath, dir)
}

export function listLogFiles(
  app: LoggingApp,
  cb: (err: NodeJS.ErrnoException | undefined, files?: string[]) => void
): void {
  fs.readdir(getFullLogDir(app), (err, files) => {
    if (!err) {
      cb(
        undefined,
        files.filter((filename) => filenamePattern.test(filename))
      )
    } else {
      cb(err)
    }
  })
}
