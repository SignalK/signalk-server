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
import { createDebug } from '../debug'
import { fetchFromCdn } from './cdn'
import { isNotFound, writeFileAtomic } from './fs-async'
import { safeName } from './safe-name'

const debug = createDebug('signalk-server:appstore:icon-bytes')

const FETCH_TIMEOUT_MS = 15_000
const MAX_BYTES = 1024 * 1024 // 1 MB hard cap per icon (typical icons are 5-100 KB)

// Only content types with an "image/" prefix are written to disk — this
// protects against a malicious plugin pointing signalk.appIcon at an HTML
// page or executable. SVG is accepted, but an SVG file is a document that
// can carry scripts and is only inert inside <img>, so responses serving
// these bytes carry ICON_CONTENT_SECURITY_POLICY.
const ALLOWED_CONTENT_TYPES = /^image\//i

/**
 * Content-Security-Policy for serving cached icon bytes. Any npm author
 * controls them, and an admin who opens an icon URL directly would
 * otherwise run the SVG's scripts on this origin with their session.
 * `sandbox` gives the document an opaque origin with scripts off, and
 * `default-src 'none'` blocks scripts and every fetch on its own. Neither
 * affects rendering through <img>; inline styles and data: images are
 * allowed so that icons opened directly still look right.
 */
export const ICON_CONTENT_SECURITY_POLICY =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox"

const EXTENSION_FOR_CT: Record<string, string> = {
  'image/svg+xml': 'svg',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico'
}

export interface StoredIcon {
  path: string
  contentType: string
  size: number
  writtenAt: number
  /** Version this icon was downloaded for, taken from the filename. */
  version: string
}

/**
 * The icons on disk at one moment, for a request or background pass that
 * looks up many packages. Not kept beyond it: disk stays the only record.
 */
export interface IconSnapshot {
  /** Version of the stored icon for the package, if any. */
  version(pkgName: string): string | undefined
  /** Note an icon this pass downloaded, without reading the directory. */
  record(pkgName: string, version: string): void
}

export interface IconBytesCache {
  storeRoot(): string
  /** Resolve a stored icon for the given plugin (latest version wins). */
  read(pkgName: string): Promise<StoredIcon | undefined>
  /** Read the icon directory once for many lookups. */
  snapshot(): Promise<IconSnapshot>
  /**
   * Download and persist the icon bytes from the package CDN. Returns the
   * stored record, or null on failure or when cdnUrl is not a CDN URL.
   */
  download(
    pkgName: string,
    version: string,
    cdnUrl: string
  ): Promise<StoredIcon | null>
  /** Remove every cached icon byte. Used by /appstore/refresh. */
  invalidate(): Promise<void>
}

function extForContentType(ct: string): string | undefined {
  const base = ct.split(';')[0].trim().toLowerCase()
  return EXTENSION_FOR_CT[base]
}

interface IconFile {
  entry: string
  /** safeName of the package */
  pkg: string
  version: string
  ext: string
}

// Filenames are `${safeName(pkg)}@${version}.${ext}`. A scoped name keeps
// its leading `@`, so the version starts after the last one.
function parseIconFile(entry: string): IconFile | undefined {
  if (entry.startsWith('.')) return undefined
  const at = entry.lastIndexOf('@')
  const dot = entry.lastIndexOf('.')
  if (at <= 0 || dot <= at + 1) return undefined
  return {
    entry,
    pkg: entry.slice(0, at),
    version: entry.slice(at + 1, dot),
    ext: entry.slice(dot + 1)
  }
}

export function createIconBytesCache(cacheDir: string): IconBytesCache {
  const root = path.join(cacheDir, 'icon-bytes')

  async function listIconFiles(): Promise<IconFile[]> {
    let entries: string[]
    try {
      entries = await fs.promises.readdir(root)
    } catch (err) {
      if (!isNotFound(err)) {
        debug.enabled && debug('readdir %s failed: %O', root, err)
      }
      return []
    }
    const files: IconFile[] = []
    for (const entry of entries) {
      const file = parseIconFile(entry)
      if (file) files.push(file)
    }
    return files
  }

  async function newest(
    files: IconFile[]
  ): Promise<{ file: IconFile; stat: fs.Stats } | undefined> {
    let best: { file: IconFile; stat: fs.Stats } | undefined
    for (const file of files) {
      try {
        const stat = await fs.promises.stat(path.join(root, file.entry))
        if (!best || stat.mtimeMs > best.stat.mtimeMs) best = { file, stat }
      } catch (err) {
        // Removed by a purge or a refresh since the listing.
        if (!isNotFound(err)) {
          debug.enabled && debug('stat %s failed: %O', file.entry, err)
        }
      }
    }
    return best
  }

  async function purgeOldVersions(pkgName: string, keepVersion: string) {
    const pkg = safeName(pkgName)
    for (const file of await listIconFiles()) {
      if (file.pkg !== pkg || file.version === keepVersion) continue
      try {
        await fs.promises.unlink(path.join(root, file.entry))
        debug.enabled && debug('purged stale icon %s', file.entry)
      } catch (err) {
        if (!isNotFound(err)) {
          debug.enabled && debug('purge %s failed: %O', file.entry, err)
        }
      }
    }
  }

  async function findStored(pkgName: string): Promise<StoredIcon | undefined> {
    const pkg = safeName(pkgName)
    const ofPkg = async () =>
      (await listIconFiles()).filter((f) => f.pkg === pkg)
    const listed = await ofPkg()
    if (listed.length === 0) return undefined
    // Every listed file gone means a download replaced it meanwhile; its
    // replacement is in a fresh listing.
    const found = (await newest(listed)) ?? (await newest(await ofPkg()))
    if (!found) return undefined
    return {
      path: path.join(root, found.file.entry),
      contentType: guessContentTypeFromExt(found.file.ext),
      size: found.stat.size,
      writtenAt: found.stat.mtimeMs,
      version: found.file.version
    }
  }

  async function snapshot(): Promise<IconSnapshot> {
    const byPkg = new Map<string, IconFile[]>()
    for (const file of await listIconFiles()) {
      const list = byPkg.get(file.pkg)
      if (list) list.push(file)
      else byPkg.set(file.pkg, [file])
    }
    const versions = new Map<string, string>()
    for (const [pkg, files] of byPkg) {
      // Only an interrupted purge leaves two versions; stat just those.
      const version =
        files.length === 1
          ? files[0].version
          : (await newest(files))?.file.version
      if (version !== undefined) versions.set(pkg, version)
    }
    return {
      version(pkgName) {
        return versions.get(safeName(pkgName))
      },
      record(pkgName, version) {
        versions.set(safeName(pkgName), version)
      }
    }
  }

  async function downloadBytes(
    pkgName: string,
    version: string,
    cdnUrl: string
  ): Promise<StoredIcon | null> {
    let contentType: string
    let bytes: Uint8Array
    try {
      const res = await fetchFromCdn(cdnUrl, {
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
      })
      if (!res.ok) {
        debug.enabled && debug('GET %s returned %d', cdnUrl, res.status)
        return null
      }
      contentType = res.headers.get('content-type') || ''
      if (!ALLOWED_CONTENT_TYPES.test(contentType)) {
        debug.enabled &&
          debug('rejected %s: content-type %s not image/*', cdnUrl, contentType)
        return null
      }
      // Reject by Content-Length up front when the server sets it,
      // so a misconfigured or malicious URL advertising a 500 MB
      // payload doesn't tie up the download buffer at all.
      const declaredLength = Number(res.headers.get('content-length') || '0')
      if (declaredLength > MAX_BYTES) {
        debug.enabled &&
          debug(
            'rejected %s: declared size %d exceeds %d',
            cdnUrl,
            declaredLength,
            MAX_BYTES
          )
        return null
      }
      const ab = await res.arrayBuffer()
      if (ab.byteLength > MAX_BYTES) {
        debug.enabled &&
          debug(
            'rejected %s: size %d exceeds %d',
            cdnUrl,
            ab.byteLength,
            MAX_BYTES
          )
        return null
      }
      bytes = new Uint8Array(ab)
    } catch (err) {
      debug.enabled && debug('GET %s failed: %O', cdnUrl, err)
      return null
    }
    const ext = extForContentType(contentType)
    if (!ext) {
      debug.enabled &&
        debug('no extension mapping for content-type %s', contentType)
      return null
    }
    const filename = `${safeName(pkgName)}@${version}.${ext}`
    const full = path.join(root, filename)
    try {
      await writeFileAtomic(full, bytes)
    } catch (err) {
      debug.enabled && debug('write %s failed: %O', full, err)
      return null
    }
    await purgeOldVersions(pkgName, version)
    return {
      path: full,
      contentType: contentType.split(';')[0].trim(),
      size: bytes.byteLength,
      writtenAt: Date.now(),
      version
    }
  }

  return {
    storeRoot() {
      return root
    },
    read(pkgName) {
      return findStored(pkgName)
    },
    snapshot,
    download(pkgName, version, cdnUrl) {
      return downloadBytes(pkgName, version, cdnUrl)
    },
    async invalidate() {
      try {
        await fs.promises.rm(root, { recursive: true, force: true })
      } catch (err) {
        debug.enabled && debug('invalidate failed: %O', err)
      }
    }
  }
}

function guessContentTypeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'svg':
      return 'image/svg+xml'
    case 'png':
      return 'image/png'
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg'
    case 'webp':
      return 'image/webp'
    case 'gif':
      return 'image/gif'
    case 'ico':
      return 'image/x-icon'
    default:
      return 'application/octet-stream'
  }
}
