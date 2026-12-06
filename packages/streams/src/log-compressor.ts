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

import { createReadStream, createWriteStream } from 'fs'
import { link, unlink } from 'fs/promises'
import { pipeline } from 'stream/promises'
import { createGzip } from 'zlib'

/**
 * Gzips a finished log file to `<name>.gz` and removes the original.
 *
 * zlib runs on the libuv thread pool, so a large file does not block delta
 * ingestion. The archive is written under a temporary name and hard-linked
 * into place: an interrupted run leaves the source untouched, and an existing
 * archive is never truncated or replaced. On any error the source is kept.
 */
export async function compressLogFile(filename: string): Promise<string> {
  const archive = `${filename}.gz`
  const temp = `${archive}.tmp`

  try {
    await pipeline(
      createReadStream(filename),
      createGzip(),
      createWriteStream(temp, { flags: 'wx' })
    )
    await link(temp, archive)
    await unlink(temp)
    await unlink(filename)
  } catch (e) {
    await unlink(temp).catch(() => undefined)
    throw e
  }

  return archive
}
