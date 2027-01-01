import { randomBytes } from 'crypto'
import { renameSync, unlinkSync, writeFileSync } from 'fs'
import { chmod, rename, stat, unlink, writeFile } from 'fs/promises'
import path from 'path'

const TMP_NAME_BYTES = 6
const TMP_NAME = new RegExp(`^\\.[0-9a-f]{${TMP_NAME_BYTES * 2}}\\.tmp$`)
const PERMISSION_BITS = 0o777
const OWNER_ONLY_MODE = 0o600

// Changes to one file run in call order, so a slower earlier write can never
// rename older contents over a newer write or a delete. The stored promise
// never rejects; each caller sees only its own failure.
const fileChanges = new Map<string, Promise<void>>()

function inCallOrder(
  file: string,
  change: (file: string) => Promise<void>
): Promise<void> {
  const key = path.resolve(file)
  const run = (fileChanges.get(key) ?? Promise.resolve()).then(() =>
    change(key)
  )
  const settled: Promise<void> = run
    .catch(() => undefined)
    .then(() => {
      if (fileChanges.get(key) === settled) {
        fileChanges.delete(key)
      }
    })
  fileChanges.set(key, settled)
  return run
}

// Not named after the file, whose name may already be as long as the file
// system allows
function tmpPath(file: string): string {
  return path.join(
    path.dirname(file),
    `.${randomBytes(TMP_NAME_BYTES).toString('hex')}.tmp`
  )
}

/**
 * Whether `name` is the name of a temporary file these functions write next
 * to the file they replace. Code that lists a directory written this way
 * skips such names.
 */
export function isTemporaryFile(name: string): boolean {
  return TMP_NAME.test(name)
}

/**
 * Writes `data` to `file` so that readers see the old or the new contents,
 * never a part of them, and a process stopped mid-write leaves the file as it
 * was: the data goes to a temporary file in the same directory that is then
 * renamed over `file`. The file keeps the permissions it had. Writes and
 * deletes of one file run in the order they were called.
 *
 * @param file - The file to write
 * @param data - Its new contents
 */
export function atomicWriteFile(
  file: string,
  data: string | Uint8Array
): Promise<void> {
  return inCallOrder(file, (key) => replaceFile(key, data))
}

/**
 * Like {@link atomicWriteFile}, for secrets: the temporary file is created
 * with owner-only permissions, so the data is never readable by others, not
 * even briefly, and the file is owner-only afterwards.
 *
 * @param file - The file to write
 * @param data - Its new contents
 */
export function atomicWriteOwnerOnlyFile(
  file: string,
  data: string | Uint8Array
): Promise<void> {
  return inCallOrder(file, (key) => replaceFile(key, data, OWNER_ONLY_MODE))
}

/**
 * Deletes `file` after the writes and deletes of it called before, so an
 * earlier write can never bring it back. Rejects like `fs.promises.unlink`,
 * for example when the file does not exist.
 *
 * @param file - The file to delete
 */
export function atomicDeleteFile(file: string): Promise<void> {
  return inCallOrder(file, (key) => unlink(key))
}

/**
 * Synchronous variant of {@link atomicWriteFile}, for code that cannot wait.
 * It runs at once, outside the order of the asynchronous calls, so it must
 * never overlap them on the same file: a pending asynchronous write would
 * rename its older contents over the result.
 *
 * @param file - The file to write
 * @param data - Its new contents
 */
export function atomicWriteFileSync(
  file: string,
  data: string | Uint8Array
): void {
  writeViaTmpSync(file, data)
}

/**
 * Like {@link atomicWriteFileSync}, for secrets: the temporary file is
 * created with owner-only permissions, so the data is never readable by
 * others, not even briefly, and the file is owner-only afterwards.
 *
 * @param file - The file to write
 * @param data - Its new contents
 */
export function atomicWriteOwnerOnlyFileSync(
  file: string,
  data: string | Uint8Array
): void {
  writeViaTmpSync(file, data, OWNER_ONLY_MODE)
}

function writeViaTmpSync(
  file: string,
  data: string | Uint8Array,
  mode?: number
): void {
  const tmp = tmpPath(file)
  try {
    writeFileSync(tmp, data, { mode, flag: 'wx' })
    renameSync(tmp, file)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // the temporary file was never created
    }
    throw error
  }
}

async function replaceFile(
  file: string,
  data: string | Uint8Array,
  ownMode?: number
): Promise<void> {
  const tmp = tmpPath(file)
  try {
    // Without a mode of its own, the file keeps the stored file's
    // permissions, which may have been restricted on purpose. The temporary
    // file is owner-only until it has them, so the new contents are never
    // more readable than the old, and they are set again because the umask
    // may have narrowed them.
    const stored = await stat(file).catch(() => undefined)
    const mode = ownMode ?? (stored && stored.mode & PERMISSION_BITS)
    await writeFile(tmp, data, {
      mode: mode === undefined ? undefined : OWNER_ONLY_MODE,
      flag: 'wx'
    })
    if (mode !== undefined) {
      await chmod(tmp, mode)
    }
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}
