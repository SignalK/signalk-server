/**
 * The part of alert path validation its schema pattern cannot express.
 *
 * The path is an alert's identity and becomes keys in the data model, so a
 * segment that would reach an object prototype is refused on every surface.
 */

import { InvalidAlertPathError } from '@signalk/server-api'

const PROTOTYPE_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype'
])

/**
 * @throws {InvalidAlertPathError} when a segment of `path` is a prototype
 * key.
 */
export function checkAlertPathSegments(path: string): void {
  for (const segment of path.split('.')) {
    if (PROTOTYPE_KEYS.has(segment)) {
      throw new InvalidAlertPathError(`"${segment}" is not allowed in a path`)
    }
  }
}
