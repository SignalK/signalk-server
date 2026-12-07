/**
 * The order an operator reads the active alert list in.
 *
 * IMO MSC.302(87) 9.16 and IEC 62682 6.4.2.1: emergencies first, then whatever
 * still needs an operator, most urgent and most recent first. Silencing is
 * orthogonal to all of it and never moves an alert, which is why nothing here
 * reads the silenced flag.
 */

import {
  ALERT_PRIORITIES,
  type Alert,
  type AlertPriority,
  type AlertState
} from '@signalk/server-api'

const STATE_TIER: Record<AlertState, number> = {
  unacknowledged: 0,
  'rtn-unacknowledged': 1,
  acknowledged: 2,
  normal: 3
}

/** Position in `ALERT_PRIORITIES`, which runs from the most urgent down. */
const URGENCY_ORDER = new Map<AlertPriority, number>(
  ALERT_PRIORITIES.map((priority, index) => [priority, index])
)

function urgencyOrder(priority: AlertPriority): number {
  return URGENCY_ORDER.get(priority) ?? ALERT_PRIORITIES.length
}

function compareForDisplay(a: Alert, b: Alert): number {
  const emergency =
    Number(b.priority === 'emergency') - Number(a.priority === 'emergency')
  if (emergency !== 0) {
    return emergency
  }

  const tier = STATE_TIER[a.state] - STATE_TIER[b.state]
  if (tier !== 0) {
    return tier
  }

  const priority = urgencyOrder(a.priority) - urgencyOrder(b.priority)
  if (priority !== 0) {
    return priority
  }

  // Both are canonical UTC instants, so byte order is chronological order.
  if (b.stateChangedAt === a.stateChangedAt) {
    return 0
  }
  return b.stateChangedAt > a.stateChangedAt ? 1 : -1
}

export function sortForDisplay(alerts: readonly Alert[]): Alert[] {
  return [...alerts].sort(compareForDisplay)
}
