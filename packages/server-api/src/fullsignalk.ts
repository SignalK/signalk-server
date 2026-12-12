/*
 * Copyright 2016, Teppo Kurki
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

import { EventEmitter } from 'events'
import { getSourceId, fillIdentity, fillIdentityField } from './sourceutil'
import {
  FORBIDDEN_PATH_KEYS,
  hasUnsafeSourceKey,
  PathValueState
} from './deltas'
import { metadataRegistry } from '@signalk/path-metadata'

/** @hidden */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>

/** What addValue writes onto a path's node; any other key is a nested path. */
const LEAF_VALUE_KEYS = [
  'value',
  'values',
  '$source',
  'timestamp',
  'pgn',
  'sentence',
  'state',
  'meta'
] as const

export interface SourceMetaEntry {
  lastSeen: number
  pgnInstances?: Record<string, number[]>
}

function handleNmea2000Source(
  labelSource: AnyObject,
  source: AnyObject,
  timestamp: string,
  meta: SourceMetaEntry
): void {
  let existing = labelSource[source.src]
  if (!existing) {
    existing = labelSource[source.src] = { n2k: { pgns: {} } }
  } else if (!existing.n2k) {
    // The same key may already have been created as a bare {} by
    // updateDollarSource, which splits a "label.src" $source string into
    // nested keys without the n2k sub-object. Deltas for one source can
    // arrive in both shapes, so adopt the existing node rather than
    // assuming our own initializer created it.
    existing.n2k = { pgns: {} }
  } else if (!existing.n2k.pgns) {
    existing.n2k.pgns = {}
  }

  Object.assign(existing.n2k, source)
  delete existing.n2k.pgn
  delete existing.n2k.label
  delete existing.n2k.instance
  delete existing.n2k.type

  if (
    source.instance !== undefined &&
    source.instance !== null &&
    !labelSource[source.src][source.instance]
  ) {
    labelSource[source.src][source.instance] = {}
  }
  existing.n2k.pgns[source.pgn] = timestamp
  meta.lastSeen = Date.now()

  if (source.instance !== undefined && source.instance !== null) {
    const instanceNum = Number(source.instance)
    if (!Number.isNaN(instanceNum)) {
      if (!meta.pgnInstances) meta.pgnInstances = {}
      const list = meta.pgnInstances[source.pgn]
      if (!list) {
        meta.pgnInstances[source.pgn] = [instanceNum]
      } else if (!list.includes(instanceNum)) {
        list.push(instanceNum)
      }
    }
  }
}

function handleNmea0183Source(
  labelSource: AnyObject,
  source: AnyObject,
  timestamp: string,
  meta: SourceMetaEntry
): void {
  const talker = source.talker || 'XX'
  const existing = labelSource[talker]
  if (!existing) {
    labelSource[talker] = { talker, sentences: {} }
  } else {
    // As with the N2K node, updateDollarSource may already have created
    // this key as a bare {} from a "label.talker" $source string, so the
    // sentences sub-object cannot be assumed to exist.
    if (!existing.talker) existing.talker = talker
    if (!existing.sentences) existing.sentences = {}
  }
  labelSource[talker].sentences[source.sentence] = timestamp
  meta.lastSeen = Date.now()
}

function handleOtherSource(
  sourceLeaf: AnyObject,
  _source: AnyObject,
  timestamp: string,
  meta: SourceMetaEntry
): void {
  sourceLeaf.timestamp = timestamp
  meta.lastSeen = Date.now()
}

function setMessage(leaf: AnyObject, source: AnyObject | string): void {
  if (!source || typeof source === 'string') return
  if (source.pgn) {
    leaf.pgn = source.pgn
    delete leaf.sentence
  }
  if (source.sentence) {
    leaf.sentence = source.sentence
    delete leaf.pgn
  }
}

function assignValueToLeaf(value: unknown, leaf: AnyObject): void {
  leaf.value = value
}

function copyLeafValueToLeaf(fromLeaf: AnyObject, toLeaf: AnyObject): void {
  for (const key of Object.keys(fromLeaf)) {
    if (key !== '$source' && key !== 'timestamp' && key !== 'meta') {
      toLeaf[key] = fromLeaf[key]
    }
  }
}

// Staleness is tracked per path+source, so the state container must land
// on the per-source entry as well as the top-level leaf — otherwise a
// fresh update from one source erases the only record that another
// source timed out. A fresh delta (no `state`) clears any prior marker.
function applyStateToLeaf(
  state: PathValueState | undefined,
  leaf: AnyObject
): void {
  if (state !== undefined) {
    leaf.state = state
  } else if ('state' in leaf) {
    delete leaf.state
  }
}

// Own properties only: an inherited key such as `__proto__` or `toString`
// would hand back a shared builtin that the delta then writes onto.
function getNestedValue(obj: AnyObject, dotPath: string): unknown {
  const parts = dotPath.split('.')
  let cursor: unknown = obj
  for (const part of parts) {
    if (
      cursor === null ||
      typeof cursor !== 'object' ||
      !Object.hasOwn(cursor, part)
    )
      return undefined
    cursor = (cursor as AnyObject)[part]
  }
  return cursor
}

function setNestedValue(obj: AnyObject, dotPath: string, value: unknown): void {
  const parts = dotPath.split('.')
  let cursor: AnyObject = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const part = parts[i]!
    if (
      !Object.hasOwn(cursor, part) ||
      cursor[part] === null ||
      typeof cursor[part] !== 'object'
    ) {
      cursor[part] = {}
    }
    cursor = cursor[part]
  }
  cursor[parts[parts.length - 1]!] = value
}

function findContext(
  root: AnyObject,
  contextPath: string
): AnyObject | undefined {
  // Reject contexts without an identity segment up front. Otherwise
  // the setNestedValue below would seed an empty entry like
  // root.vessels = {} that no caller can ever reach via a normal
  // identity-prefixed lookup, leaving an orphan key in the tree.
  const contextParts = contextPath.split('.')
  const identity = contextParts[1]
  if (!identity || contextParts.some((part) => FORBIDDEN_PATH_KEYS.has(part))) {
    return undefined
  }
  let context = getNestedValue(root, contextPath) as AnyObject | undefined
  if (!context) {
    context = {}
    setNestedValue(root, contextPath, context)
  }
  fillIdentityField(context, identity)
  return context
}

function addValue(
  context: AnyObject,
  contextPath: string,
  source: AnyObject | string,
  timestamp: string,
  pathValue: AnyObject
): void {
  let errMessage = ''
  if (pathValue.path === undefined) {
    errMessage += 'path'
  }
  if (pathValue.value === undefined) {
    errMessage += errMessage.length > 0 ? ' and value' : 'value'
  }
  if (errMessage.length > 0) {
    errMessage =
      'Delta is missing ' +
      errMessage +
      ' in ' +
      JSON.stringify(pathValue) +
      ' from source ' +
      JSON.stringify(source)
    console.error(errMessage)
    return
  }

  let valueLeaf: AnyObject
  if (pathValue.path.length === 0) {
    const value = Object(pathValue.value)
    for (const key of Object.keys(value)) {
      if (!FORBIDDEN_PATH_KEYS.has(key)) {
        context[key] = value[key]
      }
    }
    return
  } else {
    const splitPath: string[] = pathValue.path.split('.')
    for (const pathPart of splitPath) {
      if (FORBIDDEN_PATH_KEYS.has(pathPart)) {
        console.error(
          'Delta path contains forbidden segment "' +
            pathPart +
            '" in ' +
            JSON.stringify(pathValue)
        )
        return
      }
    }
    valueLeaf = splitPath.reduce(
      (previous: AnyObject, pathPart: string, i: number) => {
        if (!Object.hasOwn(previous, pathPart) || !previous[pathPart]) {
          previous[pathPart] = {}
        }
        if (
          i === splitPath.length - 1 &&
          previous[pathPart].value === undefined
        ) {
          const meta = metadataRegistry.internalGetMetadata(
            contextPath + '.' + pathValue.path
          )
          if (meta) {
            // Non-mutating merge: spec metadata as the base, leaf's
            // existing meta wins on conflicts. Mutating `meta` in place
            // would leak the leaf's runtime meta back into the shared
            // registry entry, polluting every other path that resolves
            // through the same wildcard.
            previous[pathPart].meta = {
              ...meta,
              ...previous[pathPart].meta
            }
          }
        }
        return previous[pathPart]
      },
      context
    )
  }

  const sourceId = getSourceId(source)

  if (valueLeaf.values) {
    // multiple values already
    if (!valueLeaf.values[sourceId]) {
      valueLeaf.values[sourceId] = {}
    }
    assignValueToLeaf(pathValue.value, valueLeaf.values[sourceId])
    valueLeaf.values[sourceId].timestamp = timestamp
    setMessage(valueLeaf.values[sourceId], source)
    applyStateToLeaf(pathValue.state, valueLeaf.values[sourceId])
  } else if (
    valueLeaf.value !== undefined &&
    valueLeaf['$source'] !== sourceId
  ) {
    // first multiple value
    const existingSourceId = valueLeaf['$source']
    const tmp: AnyObject = {}
    copyLeafValueToLeaf(valueLeaf, tmp)
    valueLeaf.values = {}
    valueLeaf.values[existingSourceId] = tmp
    valueLeaf.values[existingSourceId].timestamp = valueLeaf.timestamp

    valueLeaf.values[sourceId] = {}
    assignValueToLeaf(pathValue.value, valueLeaf.values[sourceId])
    valueLeaf.values[sourceId].timestamp = timestamp
    setMessage(valueLeaf.values[sourceId], source)
    applyStateToLeaf(pathValue.state, valueLeaf.values[sourceId])
  }

  assignValueToLeaf(pathValue.value, valueLeaf)
  if (pathValue.path.length !== 0) {
    valueLeaf['$source'] = sourceId
    valueLeaf.timestamp = timestamp
    setMessage(valueLeaf, source)
  }
  // Persist or clear the staleness state container so the HTTP API and
  // the admin UI's initial snapshot reflect the same picture the
  // streaming delta carried.
  applyStateToLeaf(pathValue.state, valueLeaf)
}

function addValues(
  context: AnyObject,
  contextPath: string,
  source: AnyObject | string,
  timestamp: string,
  pathValues: AnyObject[]
): void {
  for (const pv of pathValues) {
    addValue(context, contextPath, source, timestamp, pv)
  }
}

function addMeta(
  context: AnyObject,
  contextPath: string,
  _source: AnyObject | string,
  _timestamp: string,
  pathValue: AnyObject,
  applyToTree: boolean
): void {
  if (pathValue.path === undefined || pathValue.value === undefined) {
    console.error('Illegal value in delta:' + JSON.stringify(pathValue))
    return
  }
  metadataRegistry.addMetaData(contextPath, pathValue.path, pathValue.value)
  if (applyToTree) {
    mergeLeafMeta(context, pathValue.path, pathValue.value)
  }
}

// Merge metadata onto an existing value-bearing leaf so a meta delta that
// arrives after the value (e.g. an N2K device echoes a path a plugin also
// owns and the plugin registers supportsPut afterwards) still reaches the
// leaf. Only existing value leaves are updated: a meta-only path is left to
// the registry alone, so no phantom tree node is created that DELETE-meta
// could not later clear. The new fields win, mirroring last-writer-wins.
function mergeLeafMeta(
  context: AnyObject,
  path: string,
  meta: AnyObject
): void {
  if (path.length === 0) {
    return
  }
  let node = context
  for (const part of path.split('.')) {
    node = node[part]
    if (!node) {
      return
    }
  }
  if (node.value !== undefined) {
    node.meta = { ...node.meta, ...meta }
  }
}

function addMetas(
  context: AnyObject,
  contextPath: string,
  source: AnyObject | string,
  timestamp: string,
  metas: AnyObject[],
  applyToTree: boolean
): void {
  for (const meta of metas) {
    addMeta(context, contextPath, source, timestamp, meta, applyToTree)
  }
}

export class FullSignalK extends EventEmitter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  root: Record<string, any>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  self: Record<string, any> | undefined
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sources: Record<string, any>
  lastModifieds: Record<string, number>
  /**
   * Per-source freshness data. Kept off the `sources` tree so that
   * `retrieve()` continues to satisfy the Signal K spec schema
   * (which bans unknown properties under `sources.*.*.n2k`).
   *
   * Key format: `${source.label}.${source.src}` for N2K,
   * `${source.label}.${source.talker || 'XX'}` for NMEA 0183, and
   * `${source.label}` for other sources.
   */
  sourceMeta: Record<string, SourceMetaEntry>

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  constructor(id?: string, _type?: string, defaults?: any) {
    super()
    this.root = {
      vessels: {},
      self: id,
      version: '0.1.0'
    }
    if (id) {
      this.root.vessels[id] = defaults?.vessels?.self
        ? defaults.vessels.self
        : {}
      this.self = this.root.vessels[id]
      fillIdentity(this.root)
      this.root.self = 'vessels.' + id
    }
    this.sources = {}
    this.root.sources = this.sources
    this.lastModifieds = {}
    this.sourceMeta = {}
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  retrieve(): Record<string, any> {
    return this.root
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addDelta(delta: Record<string, any>): void {
    this.emit('delta', delta)
    const context = findContext(this.root, delta.context)
    if (context) {
      this.addUpdates(context, delta.context, delta.updates)
      this.updateLastModified(delta.context)
    } else if (delta.context && delta.updates) {
      // A context without an identity segment (e.g. the bare `meteo`
      // context some plugins use to register metadata) is rejected by
      // findContext to avoid seeding an orphan tree entry. Meta updates
      // only populate the global metadataRegistry — keyed by contextPath,
      // never written onto the tree — so they carry no orphan risk and
      // must still be applied; otherwise that metadata is silently lost.
      // Value updates are intentionally not applied here: they would seed
      // the orphan tree entry findContext exists to prevent.
      for (const update of delta.updates) {
        if (update.meta) {
          addMetas(
            this.root,
            delta.context,
            update.source || update['$source'],
            update.timestamp,
            update.meta,
            false
          )
        }
      }
    }
  }

  updateLastModified(contextKey: string): void {
    this.lastModifieds[contextKey] = Date.now()
  }

  /**
   * Delete every context not modified in `seconds`, except those `keep`
   * holds: a context can outlive its updates, such as one whose only data
   * is an active alert.
   */
  pruneContexts(
    seconds: number,
    keep: (contextKey: string) => boolean = () => false
  ): void {
    const threshold = Date.now() - seconds * 1000
    for (const contextKey of Object.keys(this.lastModifieds)) {
      if (
        (this.lastModifieds[contextKey] ?? 0) < threshold &&
        !keep(contextKey)
      ) {
        this.deleteContext(contextKey)
        delete this.lastModifieds[contextKey]
      }
    }
  }

  deleteContext(contextKey: string): void {
    const pathParts = contextKey.split('.')
    if (pathParts.length === 2) {
      const container = this.root[pathParts[0]!]
      if (container && typeof container === 'object') {
        delete container[pathParts[1]!]
      }
    }
  }

  /**
   * Remove the value at `path` in a context, and every branch above it that
   * the removal leaves empty, so a value that has ended stops being served.
   * Paths nested under `path` share its node and stay.
   */
  deletePath(contextKey: string, path: string): void {
    const parts = [...contextKey.split('.'), ...path.split('.')]
    const contextDepth = contextKey.split('.').length
    const chain: AnyObject[] = [this.root]
    for (const part of parts) {
      const node = chain[chain.length - 1]!
      if (
        typeof node !== 'object' ||
        node === null ||
        FORBIDDEN_PATH_KEYS.has(part) ||
        !Object.hasOwn(node, part)
      ) {
        return
      }
      chain.push(node[part])
    }
    const node = chain[parts.length]
    if (typeof node !== 'object' || node === null) {
      return
    }
    let heldValue = false
    for (const key of LEAF_VALUE_KEYS) {
      if (Object.hasOwn(node, key)) {
        heldValue = true
        delete node[key]
      }
    }
    if (!heldValue || Object.keys(node).length > 0) {
      return
    }
    for (let depth = parts.length; depth > contextDepth; depth--) {
      const parent = chain[depth - 1]!
      delete parent[parts[depth - 1]!]
      if (Object.keys(parent).length > 0) {
        return
      }
    }
  }

  private addUpdates(
    context: AnyObject,
    contextPath: string,
    updates: AnyObject[]
  ): void {
    for (const update of updates) {
      this.addUpdate(context, contextPath, update)
    }
  }

  private addUpdate(
    context: AnyObject,
    contextPath: string,
    update: AnyObject
  ): void {
    if (hasUnsafeSourceKey(update)) {
      console.error(
        'Ignoring update with a prototype key in its source: ' +
          JSON.stringify({ $source: update.$source, source: update.source })
      )
      return
    }
    if (update.source !== undefined) {
      this.updateSource(update.source, update.timestamp)
    }
    if (update['$source'] !== undefined) {
      // Stamp the $source-keyed meta even when a structured `source`
      // object is also present. Remote upstream Signal K servers can
      // alternate between the two shapes on reconnect, leaving a
      // sourceRef-keyed entry stale forever while a label-keyed twin
      // ages out — sources end up stuck Offline in priority lists.
      // Both keys point to independent freshness records so either
      // lookup hits.
      if (update.source === undefined) {
        this.updateDollarSource(update['$source'])
      }
      const metaKey = update['$source'] as string
      let meta = this.sourceMeta[metaKey]
      if (!meta) {
        meta = this.sourceMeta[metaKey] = { lastSeen: 0 }
      }
      meta.lastSeen = Date.now()
    } else if (update.source === undefined) {
      console.error('No source in delta update:' + JSON.stringify(update))
    }
    if (update.values) {
      addValues(
        context,
        contextPath,
        update.source || update['$source'],
        update.timestamp,
        update.values
      )
    }
    if (update.meta) {
      addMetas(
        context,
        contextPath,
        update.source || update['$source'],
        update.timestamp,
        update.meta,
        true
      )
    }
  }

  private updateDollarSource(dollarSource: string): void {
    // Dollar-source strings usually split cleanly on dots into a small
    // nested tree (e.g. "N2000-01.37" → sources["N2000-01"]["37"],
    // "i2c-0.0x48.volts" → sources["i2c-0"]["0x48"]["volts"]). That
    // works as long as every segment is schema-conformant.
    //
    // Providers whose id itself contains dots — a bad habit but users
    // do it, e.g. "ws-pi4.local:3000 (192.168.0.125)" — break the naive
    // split: a suffix "local:3000 (192.168.0.125).pi4.local:3000" would
    // be carved into phantom keys like sources["ws-pi4"]["local:3000 (192"].
    // Detect an illegal first segment and keep everything after the
    // first dot as one opaque suffix key.
    const SCHEMA_OK = /^[A-Za-z0-9\-_]+$/
    const firstDot = dollarSource.indexOf('.')
    if (firstDot === -1) {
      if (this.sources[dollarSource] === undefined) {
        this.sources[dollarSource] = {}
      }
      return
    }
    const label = dollarSource.slice(0, firstDot)
    const suffix = dollarSource.slice(firstDot + 1)
    if (this.sources[label] === undefined) {
      this.sources[label] = {}
    }
    if (SCHEMA_OK.test(label) && SCHEMA_OK.test(suffix.split('.')[0]!)) {
      // Legacy nested-tree behaviour, safe when all segments are plain.
      const rest = suffix.split('.')
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      rest.reduce((cursor: any, part: string) => {
        if (cursor[part] === undefined) {
          cursor[part] = {}
        }
        return cursor[part]
      }, this.sources[label])
      return
    }
    if (this.sources[label][suffix] === undefined) {
      this.sources[label][suffix] = {}
    }
  }

  private updateSource(source: AnyObject, timestamp: string): void {
    if (!this.sources[source.label]) {
      this.sources[source.label] = {}
      this.sources[source.label].label = source.label
      this.sources[source.label].type = source.type
    }

    // Key meta by the canonical $source form so that downstream
    // consumers (SOURCESTATUS, multiSourcePaths) can look it up by the
    // same string they see in `$source`. Without this, an N2K provider
    // with useCanName: true emits deltas with $source = "label.canName"
    // but meta would be keyed by "label.src" (numeric address), so
    // sourceStatus lookups would always miss and badge every source
    // Offline.
    const metaKey = getSourceId(source) as string

    if (
      source.type === 'NMEA2000' ||
      (source.src !== undefined && source.src !== null)
    ) {
      let meta = this.sourceMeta[metaKey]
      if (!meta) {
        meta = this.sourceMeta[metaKey] = { lastSeen: 0 }
      }
      handleNmea2000Source(this.sources[source.label], source, timestamp, meta)
      return
    }

    if (source.type === 'NMEA0183' || source.sentence) {
      let meta = this.sourceMeta[metaKey]
      if (!meta) {
        meta = this.sourceMeta[metaKey] = { lastSeen: 0 }
      }
      handleNmea0183Source(this.sources[source.label], source, timestamp, meta)
      return
    }

    let otherMeta = this.sourceMeta[metaKey]
    if (!otherMeta) {
      otherMeta = this.sourceMeta[metaKey] = { lastSeen: 0 }
    }
    handleOtherSource(this.sources[source.label], source, timestamp, otherMeta)
  }
}
