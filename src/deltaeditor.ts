/* eslint-disable @typescript-eslint/no-explicit-any */
/*
 * Copyright 2020 Scott Bender <scott@scottbender.net>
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

import fs from 'fs'
import path from 'path'
import _ from 'lodash'
import { atomicWriteFileSync, atomicWriteFile } from '@signalk/server-api/files'

const VALUES = 'values'
const META = 'meta'
const SELF_VESSEL = 'vessels.self'

// atomicWriteFile stages every write to a file in the same temporary file,
// so overlapping saves to one destination, from any editor, would rename it
// away from under each other. Saves are queued per destination instead.
const pendingSaves = new Map<string, Promise<void>>()

function queueSave(filename: string, data: string): Promise<void> {
  const destination = path.resolve(filename)
  const previous = pendingSaves.get(destination) ?? Promise.resolve()
  const saved = previous.then(() => atomicWriteFile(destination, data))
  const settled = saved.catch(() => undefined)
  pendingSaves.set(destination, settled)
  void settled.then(() => {
    if (pendingSaves.get(destination) === settled) {
      pendingSaves.delete(destination)
    }
  })
  return saved
}

class DeltaEditor {
  deltas: any[]

  constructor() {
    this.deltas = []
  }

  load(filename: string) {
    const data = fs.readFileSync(filename, 'utf8')
    const deltas = JSON.parse(data)

    if (!_.isArray(deltas)) {
      throw new Error(`${filename} should contain an array of deltas`)
    }
    this.deltas = deltas
  }

  saveSync(filename: string) {
    const data = JSON.stringify(this.deltas, null, 2)
    atomicWriteFileSync(filename, data)
  }

  // The deltas are captured now, not when the queued write runs, so a later
  // change that is rolled back in memory is never persisted by this save.
  save(filename: string): Promise<void> {
    return queueSave(filename, JSON.stringify(this.deltas, null, 2))
  }

  setValue(context: string, path: string, value: any) {
    if (_.isUndefined(value)) {
      return this.removeValue(context, path)
    }

    if (path.indexOf('.') === -1) {
      const deltaInfo = getDelta(this.deltas, context, '', VALUES)
      const newVal = deltaInfo && deltaInfo.kp ? deltaInfo.kp.value : {}
      newVal[path] = value
      return setDelta(this.deltas, context, '', newVal, VALUES)
    } else {
      return setDelta(this.deltas, context, path, value, VALUES)
    }
  }

  setSelfValue(path: string, value: any) {
    return this.setValue(SELF_VESSEL, path, value)
  }

  setMeta(context: string, path: string, value: any) {
    return setDelta(this.deltas, context, path, value, META)
  }

  getValue(context: string, path: string) {
    if (path.indexOf('.') === -1) {
      const deltaInfo = getDelta(this.deltas, context, '', VALUES)
      return deltaInfo && deltaInfo.kp && deltaInfo.kp.value[path]
    } else {
      const deltaInfo = getDelta(this.deltas, context, path, VALUES)
      return deltaInfo && deltaInfo.kp && deltaInfo.kp.value
    }
  }

  getSelfValue(path: string) {
    return this.getValue(SELF_VESSEL, path)
  }

  getMeta(context: string, path: string) {
    const deltaInfo = getDelta(this.deltas, context, path, META)
    return deltaInfo && deltaInfo.kp && deltaInfo.kp.value
  }

  removeValue(context: string, path: string) {
    if (path.indexOf('.') === -1) {
      const deltaInfo = getDelta(this.deltas, context, '', VALUES)
      if (deltaInfo && deltaInfo.kp) {
        delete deltaInfo.kp.value[path]

        if (_.keys(deltaInfo.kp.value).length === 0) {
          removeEntry(this.deltas, deltaInfo, VALUES)
        }
      }
    } else {
      const deltaInfo = getDelta(this.deltas, context, path, VALUES)
      if (deltaInfo && deltaInfo.kp) {
        removeEntry(this.deltas, deltaInfo, VALUES)
      }
    }
  }

  removeSelfValue(path: string) {
    return this.removeValue(SELF_VESSEL, path)
  }

  removeMeta(context: string, path: string) {
    const deltaInfo = getDelta(this.deltas, context, path, META)
    if (deltaInfo && deltaInfo.kp) {
      removeEntry(this.deltas, deltaInfo, META)
    }
  }

  static computeDefaultFields(
    existing: Record<string, unknown> | undefined | null,
    value: Record<string, unknown>
  ): {
    hasNewFields: boolean
    fieldsToSet: Record<string, unknown>
    merged: Record<string, unknown>
  } {
    const fieldsToSet: Record<string, unknown> = {}
    let hasNewFields = false
    for (const key of Object.keys(value)) {
      if (!existing || !(key in existing)) {
        fieldsToSet[key] = value[key]
        hasNewFields = true
      }
    }
    return {
      hasNewFields,
      fieldsToSet,
      merged: { ...existing, ...fieldsToSet }
    }
  }
}

function setDelta(
  deltas: any[],
  context: string,
  path: string,
  value: any,
  type: string
) {
  const deltaInfo = getDelta(deltas, context, path, type)
  if (deltaInfo && deltaInfo.kp) {
    deltaInfo.kp.value = value
    return deltaInfo.delta
  } else if (deltaInfo) {
    deltaInfo.update[type].push({ path, value })
    return deltaInfo.delta
  } else {
    const delta = {
      context,
      updates: [
        {
          [type]: [
            {
              path,
              value
            }
          ]
        }
      ]
    }
    deltas.push(delta)
    return delta
  }
}

// The delta and update holding the path's entry of the given type, searching
// every update, or, when none holds one, the first update that carries the
// type at all, which a new entry goes into. null when no update carries it.
function getDelta(
  deltas: any[],
  context: string,
  path: string,
  type: string
): any {
  let first = null
  for (const delta of deltas) {
    if (!delta.updates || delta.context !== context) continue
    for (const update of delta.updates) {
      if (!update[type]) continue
      const kp = update[type].find((kp: any) => kp.path === path)
      if (kp) return { delta, update, kp }
      if (!first) first = { delta, update, kp: undefined }
    }
  }
  return first
}

// Removes an entry from the update that holds it. An update left with no
// values or metadata goes, and a delta left with no updates goes, so the
// other updates of the delta are kept.
function removeEntry(
  deltas: any[],
  deltaInfo: { delta: any; update: any; kp: any },
  type: string
) {
  const { delta, update, kp } = deltaInfo
  _.pull(update[type], kp)
  if (update[type].length > 0) return
  delete update[type]
  if (!update[VALUES] && !update[META]) _.pull(delta.updates, update)
  if (delta.updates.length === 0) _.pull(deltas, delta)
}

export = DeltaEditor
