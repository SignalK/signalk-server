import { randomBytes } from 'crypto'
import fs from 'fs'

const OWNER_ONLY_MODE = 0o600
const TMP_SUFFIX_BYTES = 6

// Each write gets its own temp file, so a concurrent or failed write can
// never corrupt another writer's data or unlink its temp file mid-flight.
let tmpCounter = 0

function uniqueTmpPath(filePath: string): string {
  return `${filePath}.${process.pid}.${tmpCounter++}.tmp`
}

function randomTmpPath(filePath: string): string {
  return `${filePath}.${randomBytes(TMP_SUFFIX_BYTES).toString('hex')}.tmp`
}

/**
 * Synchronous variant, used at boot and by runtime handlers alike. It
 * cannot join the async write queue, so callers must never let it overlap
 * an in-flight atomicWriteFile to the same path — the pending async write
 * would rename its older content over the sync result.
 */
export function atomicWriteFileSync(filePath: string, data: string): void {
  const tmp = uniqueTmpPath(filePath)
  try {
    fs.writeFileSync(tmp, data)
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {}
    throw err
  }
}

// The temporary file is created exclusively with owner-only permissions, so
// the data is never readable by others, not even briefly, and a stale or
// concurrent temporary file is never reused.
export function atomicWriteOwnerOnlyFileSync(
  filePath: string,
  data: string
): void {
  const tmp = randomTmpPath(filePath)
  try {
    fs.writeFileSync(tmp, data, { mode: OWNER_ONLY_MODE, flag: 'wx' })
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {}
    throw err
  }
}

async function writeViaTmp(
  tmp: string,
  filePath: string,
  data: string,
  options?: fs.WriteFileOptions
): Promise<void> {
  try {
    await fs.promises.writeFile(tmp, data, options)
    await fs.promises.rename(tmp, filePath)
  } catch (err) {
    try {
      await fs.promises.unlink(tmp)
    } catch {}
    throw err
  }
}

// Writes to the same path are chained in call order, so a slow earlier
// write can never rename stale content over a newer write. The stored
// promise never rejects; each caller observes only its own failure.
const writeQueues = new Map<string, Promise<void>>()

function enqueueWrite(
  filePath: string,
  writeNow: () => Promise<void>
): Promise<void> {
  const previous = writeQueues.get(filePath) ?? Promise.resolve()
  const write = previous.then(writeNow)
  const settled: Promise<void> = write
    .catch(() => undefined)
    .then(() => {
      if (writeQueues.get(filePath) === settled) {
        writeQueues.delete(filePath)
      }
    })
  writeQueues.set(filePath, settled)
  return write
}

export function atomicWriteFile(filePath: string, data: string): Promise<void> {
  return enqueueWrite(filePath, () =>
    writeViaTmp(uniqueTmpPath(filePath), filePath, data)
  )
}

/** Asynchronous variant of atomicWriteOwnerOnlyFileSync. */
export function atomicWriteOwnerOnlyFile(
  filePath: string,
  data: string
): Promise<void> {
  return enqueueWrite(filePath, () =>
    writeViaTmp(randomTmpPath(filePath), filePath, data, {
      mode: OWNER_ONLY_MODE,
      flag: 'wx'
    })
  )
}
