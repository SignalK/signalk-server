/**
 * Archives and records in <configPath>/sideloaded/. A record counts only
 * while package.json depends on its archive.
 */
import { randomBytes } from 'crypto'
import fs from 'fs'
import path from 'path'
import { atomicWriteFileSync } from '../atomicWrite'
import { safeName } from '../appstore/safe-name'
import { SourceRef } from './sources'

export const SIDELOAD_DIR = 'sideloaded'
const RECORDS_FILE = 'sideloaded.json'
const SUFFIX_BYTES = 4

export interface SideloadRecord {
  source: SourceRef
  version: string
  /** Archive file name within the side-load directory */
  file: string
  assetId: string
  /** The newest release seen, when it is not the installed one */
  latest?: { assetId: string; version: string }
}

// Per package: the installed record and any install not yet finished
type Records = Record<string, SideloadRecord[]>

function readJson(file: string) {
  return fs.existsSync(file)
    ? JSON.parse(fs.readFileSync(file, 'utf8'))
    : undefined
}

export function createSideloadStore(configPath: string) {
  const directory = path.join(configPath, SIDELOAD_DIR)
  const recordsFile = path.join(directory, RECORDS_FILE)

  const readRecords = (): Records => {
    try {
      return readJson(recordsFile) ?? {}
    } catch (err) {
      // The App Store has to keep working without it
      console.error(`Unable to read ${recordsFile}: ${(err as Error).message}`)
      return {}
    }
  }

  const writeRecords = (records: Records) => {
    fs.mkdirSync(directory, { recursive: true })
    atomicWriteFileSync(recordsFile, JSON.stringify(records, null, 2))
  }

  const dependencies = (): Record<string, string> => {
    const file = path.join(configPath, 'package.json')
    try {
      return readJson(file)?.dependencies ?? {}
    } catch (err) {
      console.error(`Unable to read ${file}: ${(err as Error).message}`)
      return {}
    }
  }

  const archivePath = (file: string) => path.join(directory, file)

  const deleteArchive = (file: string) =>
    fs.rmSync(archivePath(file), { force: true })

  const matches = (spec: string | undefined, record: SideloadRecord) =>
    !!spec?.startsWith('file:') && path.basename(spec) === record.file

  return {
    dependencies,

    /** Whether npm has put the package of this archive in place */
    isInstalledFrom(name: string, file: string): boolean {
      const spec = dependencies()[name]
      return !!spec?.startsWith('file:') && path.basename(spec) === file
    },

    /** Records whose package is installed from their archive */
    installed(): Map<string, SideloadRecord> {
      const installed = new Map<string, SideloadRecord>()
      const records = Object.entries(readRecords())
      if (records.length === 0) return installed
      const specs = dependencies()
      for (const [name, candidates] of records) {
        const record = candidates.find((c) => matches(specs[name], c))
        if (record) installed.set(name, record)
      }
      return installed
    },

    /** Writes an archive under a new name chosen here, never by its publisher */
    async saveArchive(
      name: string,
      version: string,
      data: Buffer
    ): Promise<string> {
      const unique = randomBytes(SUFFIX_BYTES).toString('hex')
      const file = `${safeName(name).replace('@', '')}-${version}-${unique}.tgz`
      await fs.promises.mkdir(directory, { recursive: true })
      try {
        await fs.promises.writeFile(archivePath(file), data)
      } catch (err) {
        deleteArchive(file)
        throw err
      }
      return file
    },

    /** Records an install that npm is about to run */
    begin(name: string, record: SideloadRecord) {
      const records = readRecords()
      writeRecords({ ...records, [name]: [...(records[name] ?? []), record] })
    },

    /** Keeps the record of a successful install and drops all others */
    commit(name: string, record: SideloadRecord) {
      const records = readRecords()
      for (const other of records[name] ?? []) {
        if (other.file !== record.file) deleteArchive(other.file)
      }
      writeRecords({ ...records, [name]: [record] })
    },

    /** Drops a failed or refused install and its archive */
    discard(name: string, file: string) {
      const { [name]: candidates = [], ...records } = readRecords()
      // A failed install that npm nevertheless wrote into package.json
      if (
        candidates.some(
          (c) => c.file === file && matches(dependencies()[name], c)
        )
      ) {
        return
      }
      const remaining = candidates.filter((c) => c.file !== file)
      if (remaining.length !== candidates.length) {
        writeRecords(
          remaining.length ? { ...records, [name]: remaining } : records
        )
      }
      deleteArchive(file)
    },

    setLatest(name: string, latest: SideloadRecord['latest']) {
      const records = readRecords()
      const record = records[name]?.find((c) =>
        matches(dependencies()[name], c)
      )
      if (record) {
        record.latest = latest
        writeRecords(records)
      }
    },

    remove(name: string) {
      const { [name]: candidates, ...rest } = readRecords()
      if (candidates) {
        writeRecords(rest)
        candidates.forEach((c) => deleteArchive(c.file))
      }
    }
  }
}

export type SideloadStore = ReturnType<typeof createSideloadStore>
