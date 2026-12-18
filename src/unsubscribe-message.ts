// Loose on purpose: stream messages are untrusted JSON until checked here
interface UnsubscribeShape {
  context?: unknown
  unsubscribe?: unknown
}

export function isUnsubscribeAll(msg: UnsubscribeShape): boolean {
  return (
    msg.context === '*' &&
    Array.isArray(msg.unsubscribe) &&
    msg.unsubscribe.length === 1 &&
    msg.unsubscribe[0]?.path === '*'
  )
}

export function isUnsubscribeById(
  msg: UnsubscribeShape
): msg is { unsubscribe: string[] } {
  return (
    Array.isArray(msg.unsubscribe) &&
    msg.unsubscribe.every((id) => typeof id === 'string')
  )
}

export class UnknownSubscriptionIdError extends Error {
  constructor(ids: string[]) {
    super(
      `No subscription with subscriptionId ${ids.map((id) => `'${id}'`).join(', ')}`
    )
    this.name = 'UnknownSubscriptionIdError'
  }
}
