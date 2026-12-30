/**
 * The bound on an alert's `data` that its schema cannot express.
 *
 * An alert is held in memory, persisted and republished to every subscriber,
 * so an unbounded payload is an unbounded cost three times over. The other
 * descriptive fields are bounded in the alert schemas.
 */

import { InvalidAlertDescriptionError } from '@signalk/server-api'
import { MAX_ALERT_DATA_BYTES } from '@signalk/server-api/typebox'

/**
 * @throws {InvalidAlertDescriptionError} when `data` serializes to more than
 * {@link MAX_ALERT_DATA_BYTES} bytes.
 */
export function checkAlertDataSize(
  data: Record<string, unknown> | undefined
): void {
  if (
    data !== undefined &&
    Buffer.byteLength(JSON.stringify(data), 'utf8') > MAX_ALERT_DATA_BYTES
  ) {
    throw new InvalidAlertDescriptionError(
      `the data must serialize to at most ${String(MAX_ALERT_DATA_BYTES)} bytes`
    )
  }
}
