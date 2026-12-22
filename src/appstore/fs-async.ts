/*
 * Copyright 2026 Signal K contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 */

import fs from 'fs'
import path from 'path'

export function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT'
}

/** Parsed JSON of a file, or undefined when the file does not exist. */
export async function readJsonFile<T>(file: string): Promise<T | undefined> {
  let raw: string
  try {
    raw = await fs.promises.readFile(file, 'utf8')
  } catch (err) {
    if (isNotFound(err)) return undefined
    throw err
  }
  return JSON.parse(raw) as T
}

/**
 * Writes under a temporary name and renames into place, so a reader never
 * sees a file half written. The temporary name is short because the final
 * one can already be near the filesystem's 255-byte limit.
 */
export async function writeFileAtomic(
  file: string,
  data: string | Uint8Array
): Promise<void> {
  const dir = path.dirname(file)
  await fs.promises.mkdir(dir, { recursive: true })
  const tmp = path.join(
    dir,
    `.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  )
  try {
    await fs.promises.writeFile(tmp, data)
    await fs.promises.rename(tmp, file)
  } catch (err) {
    await fs.promises.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}

/** Lets timers and sockets run between chunks of synchronous work. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}
