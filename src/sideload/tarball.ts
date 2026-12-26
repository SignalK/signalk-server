/** Validates an `npm pack` archive before npm gets to see it. */
import semver from 'semver'
import { list } from 'tar'
import { PACKAGE_NAME_PATTERN } from '../modules'

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024

const SIGNALK_KEYWORDS = [
  'signalk-node-server-plugin',
  'signalk-wasm-plugin',
  'signalk-webapp',
  'signalk-embeddable-webapp'
]

export interface SideloadManifest {
  name: string
  version: string
  keywords: string[]
  description?: string
  author?: string | { name?: string }
  signalk?: { displayName?: string; appIcon?: string }
}

// npm turns "package//package.json" and "package/C:/package.json" into
// package.json too, so only paths with nothing to tidy are accepted
function isPlainPath(entryPath: string) {
  return (
    !/[\\:]/.test(entryPath) &&
    entryPath
      .replace(/\/$/, '')
      .split('/')
      .every((s) => s !== '' && s !== '.' && s !== '..')
  )
}

export async function readManifest(archive: Buffer): Promise<SideloadManifest> {
  const found: Buffer[][] = []
  let irregular: string | undefined
  let unreadable = false
  const parser = list({
    strict: true,
    onReadEntry: (entry) => {
      const [, ...rest] = entry.path.replace(/\/$/, '').split('/')
      const atRoot = rest.length === 0 && entry.type !== 'Directory'
      if (!isPlainPath(entry.path) || atRoot) {
        irregular = entry.path
        return
      }
      if (rest.join('/').toLowerCase() !== 'package.json') {
        return
      }
      const chunks: Buffer[] = []
      found.push(chunks)
      if (entry.type !== 'File' || entry.size > MAX_PACKAGE_JSON_BYTES) {
        unreadable = true
      } else {
        entry.on('data', (chunk: Buffer) => chunks.push(chunk))
      }
    }
  })
  await new Promise<void>((resolve, reject) => {
    parser.on('end', resolve)
    parser.on('error', reject)
    parser.end(archive)
  })
  if (irregular !== undefined) {
    throw new Error(`The archive has an irregular path: ${irregular}`)
  }
  // With several, the one npm ends up with might not be the one checked here
  if (found.length !== 1 || unreadable) {
    throw new Error('The archive must contain exactly one package.json')
  }
  return validateManifest(JSON.parse(Buffer.concat(found[0]).toString('utf8')))
}

function validateManifest(manifest: Partial<SideloadManifest>) {
  const { name, version, keywords } = manifest
  if (typeof name !== 'string' || !PACKAGE_NAME_PATTERN.test(name)) {
    throw new Error(`Invalid package name: ${name}`)
  }
  // The exact form is required because the version goes into a file name
  if (typeof version !== 'string' || semver.valid(version) !== version) {
    throw new Error(`Invalid package version: ${version}`)
  }
  if (
    !Array.isArray(keywords) ||
    !keywords.some((keyword) => SIGNALK_KEYWORDS.includes(keyword))
  ) {
    throw new Error(
      `${name} has none of the keywords ${SIGNALK_KEYWORDS.join(', ')}`
    )
  }
  return manifest as SideloadManifest
}
