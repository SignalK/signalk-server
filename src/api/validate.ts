import type { Static, TSchema } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { Temporal } from '@js-temporal/polyfill'

export type CheckResult<T> =
  { ok: true; value: T } | { ok: false; error: string }

/**
 * Validate an untrusted value against a TypeBox schema. Only the first error
 * is reported: one actionable message is more useful to a client than the
 * cascade a single wrong field can produce.
 */
export function check<S extends TSchema>(
  schema: S,
  value: unknown,
  name: string
): CheckResult<Static<S>> {
  if (Value.Check(schema, value)) {
    return { ok: true, value }
  }
  const first = Value.Errors(schema, value).First()
  return {
    ok: false,
    error: first
      ? `Invalid ${name} at ${first.path || '/'}: ${first.message}`
      : `Invalid ${name}`
  }
}

/**
 * Parse an ISO 8601 timestamp that carries an offset and return it as a
 * canonical UTC string, so equal instants written with different offsets
 * compare and sort equal.
 */
export function parseInstant(
  value: unknown,
  name: string
): CheckResult<string> {
  if (typeof value !== 'string') {
    return { ok: false, error: `${name} must be an ISO 8601 timestamp string` }
  }
  try {
    return { ok: true, value: Temporal.Instant.from(value).toString() }
  } catch {
    return {
      ok: false,
      error: `${name} must be a valid ISO 8601 timestamp with an offset`
    }
  }
}
