import { randomBytes } from 'crypto'
import { chmod, rename, stat, unlink, writeFile } from 'fs/promises'
import path from 'path'

const TMP_NAME_BYTES = 6
const PERMISSION_BITS = 0o777

export interface AtomicWriteOptions {
  /**
   * Directory for the temporary file, which must be on the same file system
   * as the file written. Defaults to that file's directory.
   */
  tmpDir?: string
}

// Writes to one file run in call order, so a slower earlier write can never
// rename older contents over a newer one. The stored promise never rejects;
// each caller sees only its own failure.
const writeQueues = new Map<string, Promise<void>>()

/**
 * Writes `data` to `file` so that readers see the old or the new contents,
 * never a part of them, and a process stopped mid-write leaves the file as it
 * was: the data goes to a temporary file that is then renamed over `file`.
 * Writes to one file run in the order they were called, and the file keeps
 * the permissions it had.
 *
 * @param file - The file to write
 * @param data - Its new contents
 * @param options - Where to put the temporary file
 */
export function atomicWriteFile(
  file: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const key = path.resolve(file)
  const write = (writeQueues.get(key) ?? Promise.resolve()).then(() =>
    replaceFile(key, data, options.tmpDir ?? path.dirname(key))
  )
  const settled: Promise<void> = write
    .catch(() => undefined)
    .then(() => {
      if (writeQueues.get(key) === settled) {
        writeQueues.delete(key)
      }
    })
  writeQueues.set(key, settled)
  return write
}

async function replaceFile(
  file: string,
  data: string | Uint8Array,
  tmpDir: string
): Promise<void> {
  // Not named after the file, whose name may already be as long as the file
  // system allows
  const tmp = path.join(
    tmpDir,
    `.${randomBytes(TMP_NAME_BYTES).toString('hex')}.tmp`
  )
  try {
    // The temporary file is created anew with the stored file's permissions,
    // which may have been restricted on purpose, so the new contents are
    // never more readable than the old. They are set again because the umask
    // may have narrowed them.
    const stored = await stat(file).catch(() => undefined)
    const mode = stored && stored.mode & PERMISSION_BITS
    await writeFile(tmp, data, { mode, flag: 'wx' })
    if (mode !== undefined) {
      await chmod(tmp, mode)
    }
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}
