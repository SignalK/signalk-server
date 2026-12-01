/*
 * Copyright 2026 Signal K and contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { constants as fsConstants, promises as fsp } from 'fs'
import type { FileHandle } from 'fs/promises'
import path from 'path'
import { Transform } from 'stream'
import { pipeline } from 'stream/promises'
import { createGzip } from 'zlib'

/**
 * Prefix of the per-run directories that hold a source while it is compressed.
 * A directory that survives a crash is cleaned up by the logger once it is old.
 */
export const STAGING_DIR_PREFIX = '.compress-'

/**
 * How many times the compressor may drain records that arrived on an already
 * open descriptor. Each round covers what the previous check could not see, so
 * a write that lands during a round is caught by the next. The bound keeps a
 * writer that never stops from holding the compression run open; anything that
 * still arrives after the last round is reported, not silently dropped.
 */
const LATE_RECORD_ROUNDS = 5

/**
 * Gzips `filePath` into `<filePath>.gz` and removes the original once the
 * compressed copy is complete. Resolves with the path of the compressed file.
 *
 * The source is renamed out of the way before it is read, into a directory
 * created for this run alone: nothing can reach it by name while the copy runs,
 * and a staging copy left behind by an interrupted run is never replaced. The
 * source is read through a descriptor this call holds itself, and it stays open
 * until the staged name is gone: whatever a writer that opened the file before
 * the rename appended is put back under the log name rather than dropped. The
 * check runs again after each recovery, a bounded number of times, so a write
 * that lands between the check and the placement is still picked up by the next
 * round; a writer that keeps appending without pause is reported on stderr
 * after the last round instead of being waited on forever. If the copy itself
 * went wrong the source is put back without ever overwriting a file that
 * appeared in the meantime, and the archive is dropped, so a failed compression
 * never costs a record. An existing archive is never overwritten either: an
 * hourly name can come round again after a clock correction, and that earlier
 * archive is the only copy of its hour.
 */
export async function compressLogFile(filePath: string): Promise<string> {
  const compressedPath = `${filePath}.gz`
  const stagingDir = await fsp.mkdtemp(
    path.join(path.dirname(filePath), STAGING_DIR_PREFIX)
  )
  const stagingPath = path.join(stagingDir, path.basename(filePath))
  try {
    await fsp.rename(filePath, stagingPath)
  } catch (e) {
    await fsp.rmdir(stagingDir).catch(() => undefined)
    throw e
  }
  let claim: FileHandle
  try {
    // Claim the archive name exclusively before reading anything: if the open
    // fails, no byte has been read and the existing archive is untouched.
    claim = await fsp.open(compressedPath, 'wx')
  } catch (e) {
    await restoreSource(stagingPath, filePath, stagingDir)
    throw e
  }
  // The copy and the size checks read through this handle instead of the path,
  // so a writer that reaches the inode keeps being visible to the checks even
  // after the staged name is removed.
  let source: FileHandle
  try {
    source = await fsp.open(stagingPath, 'r')
  } catch (e) {
    // Nothing has been read, so the archive this call created is empty and can
    // go; the source is untouched and goes back under its own name.
    await claim.close().catch(() => undefined)
    await fsp.unlink(compressedPath).catch(() => undefined)
    await restoreSource(stagingPath, filePath, stagingDir)
    throw e
  }
  let sourceBytes = 0
  const countBytes = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      sourceBytes += chunk.length
      callback(null, chunk)
    }
  })
  let failure: unknown
  try {
    // The handle owns the archive descriptor: the stream closes it when it
    // finishes or is destroyed, and the handle records that, so nothing closes
    // it twice.
    await pipeline(
      source.createReadStream({ autoClose: false }),
      countBytes,
      createGzip(),
      claim.createWriteStream()
    )
    const afterCopy = await fsp.stat(stagingPath)
    if (afterCopy.size !== sourceBytes) {
      failure = new Error(
        `${stagingPath} grew while it was being compressed, keeping the source`
      )
    }
  } catch (e) {
    failure = e
  }
  if (failure !== undefined) {
    // Closed before the source goes back: some filesystems refuse to link or
    // rename a file that is still open.
    await source.close().catch(() => undefined)
    // The archive was created by this call, so removing the partial copy
    // cannot touch an earlier one.
    await fsp.unlink(compressedPath).catch(() => undefined)
    await restoreSource(stagingPath, filePath, stagingDir)
    throw failure
  }
  try {
    await fsp.unlink(stagingPath)
    // Without its name the inode is unreachable by anyone else, but appends
    // that arrived through an already open descriptor — a clock correction
    // makes the logger reopen an hourly name — are still readable from here.
    // Each round drains what the previous check could not have seen, so a write
    // that lands while the last one is being placed is picked up by the next.
    let recovered = sourceBytes
    for (let round = 0; round < LATE_RECORD_ROUNDS; round++) {
      const size = (await source.stat()).size
      if (size <= recovered) {
        break
      }
      recovered = await keepLateRecords(source, recovered, size, filePath)
    }
  } finally {
    await source.close().catch(() => undefined)
  }
  await fsp.rmdir(stagingDir).catch(() => undefined)
  return compressedPath
}

/**
 * Writes back the records that reached the staged inode after the copy stopped
 * reading. They are not in the archive and the inode no longer has a name; the
 * descriptor held by the compression run is the only place they can be read
 * from, so they are appended under the log name instead of being dropped. The
 * bytes are the only copy left once the descriptor closes, so a placement that
 * fails falls back to a file of its own rather than to nothing. Resolves with
 * the offset up to which the staged inode has been recovered.
 */
async function keepLateRecords(
  source: FileHandle,
  from: number,
  to: number,
  filePath: string
): Promise<number> {
  const late = Buffer.alloc(to - from)
  let filled = 0
  while (filled < late.length) {
    const { bytesRead } = await source.read(
      late,
      filled,
      late.length - filled,
      from + filled
    )
    if (bytesRead === 0) {
      break
    }
    filled += bytesRead
  }
  if (filled === 0) {
    return from
  }
  const bytes = late.subarray(0, filled)
  try {
    await fsp.appendFile(filePath, bytes)
    console.error(
      `Kept ${filled} bytes appended to ${filePath} after it was archived`
    )
  } catch (e) {
    // The hour is being written through a path this call cannot append to.
    const sidecar = `${filePath}.late-${Date.now()}`
    try {
      await fsp.writeFile(sidecar, bytes, { flag: 'wx' })
      console.error(
        `Kept ${filled} bytes from ${filePath} in ${sidecar}: ${(e as Error).message}`
      )
    } catch (sidecarError) {
      console.error(
        `Lost ${filled} bytes appended to ${filePath} after it was archived: ` +
          `${(e as Error).message}; ${(sidecarError as Error).message}`
      )
    }
  }
  return from + filled
}

/**
 * Puts the staged source back under its own name, or leaves it staged if a
 * file has appeared there in the meantime. The placement is a single
 * non-overwriting operation, so a file created between a check and a rename
 * cannot be clobbered.
 */
async function restoreSource(
  stagingPath: string,
  filePath: string,
  stagingDir: string
): Promise<void> {
  try {
    try {
      // Fails with EEXIST rather than replacing an existing file.
      await fsp.link(stagingPath, filePath)
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        throw e
      }
      // Filesystems without hard links (exFAT user data partitions, some
      // network shares): exclusive copy has the same non-overwriting
      // guarantee.
      await fsp.copyFile(stagingPath, filePath, fsConstants.COPYFILE_EXCL)
    }
    await fsp.unlink(stagingPath).catch(() => undefined)
    await fsp.rmdir(stagingDir).catch(() => undefined)
  } catch (e) {
    // The name is being written again; overwriting it would drop the new
    // records, so the staged copy stays where it is.
    console.error(
      `Kept ${stagingPath}: ${filePath} is in use again (${(e as Error).message})`
    )
  }
}

if (require.main === module) {
  const filePath = process.argv[2]
  if (!filePath) {
    console.error('usage: log-compressor <file>')
    process.exit(1)
  }
  compressLogFile(filePath).catch((e: Error) => {
    console.error(`Failed to compress ${filePath}: ${e.message}`)
    process.exit(1)
  })
}
