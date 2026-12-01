/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomBytes } from 'crypto'
import { constants } from 'fs'
import {
  access,
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile
} from 'fs/promises'
import path from 'path'
import { IResourceStore, StoreRequestParams } from './types'
import { passFilter, processParameters } from './utils'
import { Resource } from '@signalk/server-api'

export const getUuid = (skIdentifier: string) =>
  skIdentifier.split(':').slice(-1)[0]

// A collection name becomes a directory under the storage root, so it must
// be a single path segment.
export const isSafeCollectionName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length > 0 &&
  name !== '.' &&
  name !== '..' &&
  !/[/\\\0]/.test(name)

// A resource is written in full to its own file in TMP_DIR and renamed over
// the stored file, so readers see the old or the new contents, never a part
// of them, and a process stopped mid-write leaves the stored file as it was.
// TMP_DIR sits inside the collection's directory, so the rename stays on one
// file system and the directory's permissions cover the written data.
// Listings read only files, so they pass over it, and no resource may take
// its name.
const TMP_DIR = '.tmp'
const TMP_NAME_BYTES = 6
const PERMISSION_BITS = 0o777

async function replaceFile(file: string, data: string): Promise<void> {
  const tmpDir = path.join(path.dirname(file), TMP_DIR)
  // Not recursive: a collection directory that has gone, such as an
  // unmounted drive, fails the write instead of being created anew.
  await mkdir(tmpDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error
  })
  const tmp = path.join(tmpDir, randomBytes(TMP_NAME_BYTES).toString('hex'))
  try {
    // The replacement takes the stored file's permissions, which may have
    // been restricted on purpose. It is always created anew with them, so
    // the new contents are never more readable than the old, and they are
    // set again because the umask may have narrowed them.
    const stored = await stat(file).catch(() => undefined)
    const mode = stored && stored.mode & PERMISSION_BITS
    await writeFile(tmp, data, { mode, flag: 'wx' })
    if (mode !== undefined) {
      await chmod(tmp, mode)
    }
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    // A file in place of TMP_DIR, a resource stored under that name before
    // it was refused, leaves no room for temporary files, so its collection
    // is written in place.
    const tmpIsFile = await stat(tmpDir).then(
      (stats) => stats.isFile(),
      () => false
    )
    if (tmpIsFile) {
      await writeFile(file, data)
      return
    }
    throw error
  }
}

// Writes and deletes of one file run in call order, so a slower earlier
// write can never rename older contents over a newer write or a delete.
// The stored promise never rejects; each caller sees only its own failure.
const fileChanges = new Map<string, Promise<void>>()

function inCallOrder(file: string, change: () => Promise<void>): Promise<void> {
  const run = (fileChanges.get(file) ?? Promise.resolve()).then(change)
  const settled: Promise<void> = run
    .catch(() => undefined)
    .then(() => {
      if (fileChanges.get(file) === settled) {
        fileChanges.delete(file)
      }
    })
  fileChanges.set(file, settled)
  return run
}

// File Resource Store Class
export class FileStore implements IResourceStore {
  savePath: string
  resources: any
  pkg: { id: string }
  private initPromise: Promise<{ error: boolean; message: string }> | null =
    null

  constructor(
    pluginId: string,
    private debug: (s: any) => void
  ) {
    this.savePath = ''
    this.resources = {}
    this.pkg = { id: pluginId }
  }

  // Wait for initialization to complete before performing operations
  private async waitForInit(): Promise<void> {
    if (this.initPromise) {
      await this.initPromise
    }
  }

  // check / create path to persist resources
  init(config: any): Promise<{ error: boolean; message: string }> {
    // Store the init promise so operations can wait for it
    this.initPromise = this.doInit(config)
    return this.initPromise
  }

  private async doInit(
    config: any
  ): Promise<{ error: boolean; message: string }> {
    if (typeof config.settings.path === 'undefined') {
      this.savePath = config.basePath + '/resources'
    } else if (config.settings.path[0] === '/') {
      this.savePath = config.settings.path
    } else {
      this.savePath = path.join(config.basePath, config.settings.path)
    }
    // std resources
    if (config.settings.standard) {
      Object.keys(config.settings.standard).forEach((i: any) => {
        this.resources[i] = { path: path.join(this.savePath, `/${i}`) }
      })
    }
    // other resources
    const enabledResTypes: any = {}
    Object.assign(enabledResTypes, config.settings.standard)
    if (config.settings.custom && Array.isArray(config.settings.custom)) {
      config.settings.custom.forEach((i: any) => {
        this.resources[i.name] = {
          path: path.join(this.savePath, `/${i.name}`)
        }
        enabledResTypes[i.name] = true
      })
    }

    try {
      await this.checkPath(this.savePath)
    } catch (_error) {
      throw new Error(`Unable to create ${this.savePath}!`)
    }
    return await this.createSavePaths(enabledResTypes)
  }

  // create save paths for resource types
  async createSavePaths(
    resTypes: any
  ): Promise<{ error: boolean; message: string }> {
    this.debug('** Initialising resource storage **')
    const result = { error: false, message: `` }
    for (const t of Object.keys(this.resources)) {
      if (resTypes[t]) {
        try {
          await access(this.resources[t].path, constants.W_OK | constants.R_OK)
          this.debug(`${this.resources[t].path} - OK....`)
        } catch (_error) {
          this.debug(`${this.resources[t].path} NOT available...`)
          this.debug(`Creating ${this.resources[t].path} ...`)
          try {
            await mkdir(this.resources[t].path, { recursive: true })
            this.debug(`Created ${this.resources[t].path} - OK....`)
          } catch (_error) {
            result.error = true
            result.message += `ERROR creating ${this.resources[t].path} folder\r\n `
          }
        }
      }
    }
    return result
  }

  // resolve the file for a resource id, refusing ids that would escape the
  // resource type's directory or name its TMP_DIR, in any case, as file
  // systems may ignore case
  private resourceFile(type: string, id: string): string {
    const dir = path.resolve(this.resources[type].path)
    const file = path.resolve(dir, id)
    if (
      path.dirname(file) !== dir ||
      path.basename(file).toLowerCase() === TMP_DIR
    ) {
      throw new Error(`Invalid resource id ${type} ${id}`)
    }
    return file
  }

  // return resource or property value of supplied resource id
  async getResource(
    type: string,
    itemUuid: string,
    property?: string
  ): Promise<Resource<object>> {
    await this.waitForInit()
    const file = this.resourceFile(type, itemUuid)
    try {
      let result = JSON.parse(await readFile(file, 'utf8'))
      if (property) {
        const value = property.split('.').reduce((acc, val) => {
          return acc[val]
        }, result)
        if (value) {
          result = { value: value }
        } else {
          throw new Error(`${type}/${itemUuid}.${property} not found!`)
        }
      }
      const stats = await stat(file)
      return {
        ...result,
        timestamp: stats.mtime,
        $source: this.pkg.id
      }
    } catch (e: any) {
      if (e.code === 'ENOENT') {
        throw Object.assign(new Error(`No such resource ${type} ${itemUuid}`), {
          code: 'ENOENT'
        })
      }
      console.error(e)
      throw new Error(`Error retrieving resource ${type} ${itemUuid}`)
    }
  }

  // return persisted resources from storage
  async getResources(
    type: string,
    params: any
  ): Promise<{ [key: string]: Resource<any> }> {
    await this.waitForInit()
    const result: any = {}
    // ** parse supplied params
    params = processParameters(params)
    try {
      // return matching resources
      const rt = this.resources[type]
      const files = await readdir(rt.path, { withFileTypes: true })
      // Enumerate in a stable order so `limit` returns a deterministic subset.
      files.sort((a, b) => a.name.localeCompare(b.name))
      // check resource count
      const fcount =
        params.limit && files.length > params.limit
          ? params.limit
          : files.length
      let count = 0
      for (const f in files) {
        if (!files[f].isFile()) {
          this.debug(`${files[f].name} is not a File => ignore.`)
          continue
        }
        // A file named TMP_DIR cannot be read or deleted as a resource, so it
        // is not offered as one.
        if (files[f].name.toLowerCase() === TMP_DIR) {
          continue
        }
        if (count >= fcount) {
          break
        }
        let res
        try {
          res = JSON.parse(
            await readFile(path.join(rt.path, files[f].name), 'utf8')
          )
        } catch (err) {
          // A single unparseable file (e.g. truncated by an interrupted
          // write) must not hide the rest of the collection. Log which file
          // is bad and skip it rather than failing the whole listing. Only
          // read/parse failures are caught here so genuine filter/metadata
          // bugs still surface instead of being silently swallowed.
          console.warn(
            `Skipping resource file with invalid contents: ${path.join(
              rt.path,
              files[f].name
            )}`,
            err
          )
          continue
        }
        if (passFilter(res, type, params)) {
          const uuid = files[f].name
          const stats = await stat(path.join(rt.path, files[f].name))
          result[uuid] = {
            ...res,
            timestamp: stats.mtime,
            $source: this.pkg.id
          }
          // Count only resources actually returned, so neither a skipped
          // corrupt file nor a filtered-out entry consumes a `limit` slot.
          count++
        }
      }
      return result
    } catch (error) {
      console.error(error)
      throw new Error(
        `Error retrieving resources from ${this.savePath}. Ensure plugin is active or restart plugin!`
      )
    }
  }

  // save / delete (r.value==null) resource file
  async setResource(r: StoreRequestParams): Promise<void> {
    await this.waitForInit()
    const fname = getUuid(r.id)
    const p = this.resourceFile(r.type, fname)

    if (r.value === null) {
      // delete file
      try {
        await inCallOrder(p, () => unlink(p))
        this.debug(`** DELETED: ${r.type} entry ${fname} **`)
        return
      } catch (error) {
        console.error('Error deleting resource!')
        ;(error as Error).message = 'Error deleting resource!'
        throw error
      }
    } else {
      // add / update file
      try {
        const data = JSON.stringify(r.value)
        await inCallOrder(p, () => replaceFile(p, data))
        this.debug(`** ${r.type} written to ${fname} **`)
        return
      } catch (error) {
        console.error('Error updating resource!')
        throw error
      }
    }
  }

  // check path exists / create it if it doesn't
  async checkPath(path: string = this.savePath): Promise<boolean | Error> {
    if (!path) {
      throw new Error(`Path not supplied!`)
    }
    try {
      await access(
        // check path exists
        path,
        constants.W_OK | constants.R_OK
      )
      this.debug(`${path} - OK...`)
      return true
    } catch (_error) {
      // if not then create it
      this.debug(`${path} does NOT exist...`)
      this.debug(`Creating ${path} ...`)
      try {
        await mkdir(path, { recursive: true })
        this.debug(`Created ${path} - OK...`)
        return true
      } catch (_error) {
        throw new Error(`Unable to create ${path}!`)
      }
    }
  }
}
