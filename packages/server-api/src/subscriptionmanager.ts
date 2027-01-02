import { RelativePositionOrigin } from '.'
import { Context, Delta, Path, SourceRef } from './deltas'

/** @category Server API  */
export interface SubscriptionManager {
  /**
   * Subscribe to deltas. The subscription's teardown is also added to
   * `unsubscribes`, so running all of `unsubscribes` ends every
   * subscription made with that array.
   *
   * @returns a function that ends this subscription only
   */
  subscribe(
    command: SubscribeMessage,
    unsubscribes: Unsubscribes,
    errorCallback: (err: unknown) => void,
    callback: SubscribeCallback,
    user?: string
  ): () => void

  unsubscribe(msg: UnsubscribeMessage, unsubscribes: Unsubscribes): void
}

/** @category Server API  */
export type SubscribeCallback = (delta: Delta) => void

/** @category Server API  */
export type Unsubscribes = Array<() => void>

/**
 * A message to allow a client to subscribe for data updates from a signalk server
 *
 * @see [SignalK Specification: Subscription Protocol](https://signalk.org/specification/1.7.0/doc/subscription_protocol.html?highlight=subscribe#introduction)
 * @category Server API
 */
export interface SubscribeMessage {
  /**
   * The context path for all subsequent paths, usually a vessel's path.
   */
  context: Context | RelativePositionOrigin

  /**
   * An array of paths to subscribe to, with optional criteria
   */
  subscribe: SubscriptionOptions[]

  /**
   * A name a WebSocket or TCP client gives this subscription, unique on its
   * connection. An unsubscribe listing it ends this subscription and leaves
   * the others running. A subscribe with a name already in use on the
   * connection is refused. Plugins end a single subscription with the
   * function `subscribe()` returns instead.
   */
  subscriptionId?: string

  /**
   * When true, the server will send cached values for ALL paths matching the context
   * filter once (for discovery), plus announce any new paths that appear later.
   * This allows clients using granular subscriptions to discover available paths
   * without subscribing to everything continuously.
   */
  announceNewPaths?: boolean

  /**
   * Controls which sources are included in deltas.
   * - `preferred` (default): only the preferred source per path (based on source priorities)
   * - `all`: all sources for every path, useful for source comparison and diagnostics
   */
  sourcePolicy?: 'preferred' | 'all'

  /**
   * Drop the listed source refs from the candidate set used by the
   * priority cascade. The subscription still receives the
   * priority-resolved single winner per path, just computed over the
   * remaining sources. Use this to let a derived-data plugin subscribe
   * to upstream sources with the user's priority ranking applied,
   * without seeing its own output in the cascade.
   *
   * Effective only when `sourcePolicy` is `'preferred'` (the default).
   * Ignored under `sourcePolicy: 'all'`, which already bypasses
   * priority resolution.
   *
   * When combined with `excludeSelf`, the union of both sets is
   * excluded.
   */
  excludeSources?: SourceRef[]

  /**
   * Plugin-API shorthand for `excludeSources: [<this plugin's id>]`.
   * Resolved on the server side, so plugins don't need to know their
   * own id. Useful for plugins that publish on the same path they
   * consume — without the exclude their own output would dominate the
   * priority cascade and they'd never see any other source.
   *
   * Only meaningful for subscriptions made through
   * `app.subscriptionmanager.subscribe()` from inside a plugin. On
   * WebSocket subscriptions there is no plugin identity to resolve
   * against, and `excludeSelf` is ignored — WebSocket clients should
   * use the explicit `excludeSources` form.
   *
   * Effective only when `sourcePolicy` is `'preferred'` (the default).
   */
  excludeSelf?: boolean
}

/** @inline
 */
type FixedPolicyOptions = {
  /**
   * - `fixed` - Collect changes for `period` milliseconds, counted from the first change, then send the latest value of each path and source among them, in the order they came in.
   * - `instant` - Send changes as they are received, limited by `minPeriod` for each path of each context on its own. A change arriving within `minPeriod` of the last message sent for its path and context is held, the latest of each source. The next change arriving after `minPeriod` is sent at once, together with the values held from other sources, in the order they came in; it replaces the held value of its own source. If no new change arrives within `2 × minPeriod` of the last message sent, the held values are sent then, so the client ends on the latest state. With one source, messages for a path and context are at least `minPeriod` apart, while different paths can arrive back to back; with several, the held values of the other sources can arrive together with a new one. When `minPeriod` is omitted or `0`, every change is sent at once.
   *
   * Neither policy limits the cached values sent when a subscription starts, nor values of the vessel's root such as `name`.
   */
  policy?: 'fixed'

  /**
   * With policy `fixed`, how long changes are collected before they are sent, in milliseconds (1000 if omitted, at most 2147483647).
   */
  period?: number

  /**
   * With policy `instant`, in milliseconds: how long after a message for a path and context further changes of it are held, see `instant` above. At most 1073741823.
   */
  minPeriod?: never
}

/** @inline docs inherited from above
 */
type InstantPolicyOptions = {
  policy?: 'instant'
  minPeriod?: number
  period?: never
}

/**
 * A path object with optional criteria to control output
 * @inline
 * @category Server API
 */
export type SubscriptionOptions = (
  FixedPolicyOptions | InstantPolicyOptions
) & {
  /**
   * The path to subscribe to.
   */
  path?: Path

  /**
   * The signal K format to use for the message. Only `delta` is currently supported. See [Signal K Data Model](https://signalk.org/specification/1.7.0/doc/data_model.html)
   */
  format?: 'delta'
}

/**
 * A message to allow a client to unsubscribe from data updates from a signalk server.
 *
 * Either ends every subscription (`{"context": "*", "unsubscribe": [{"path": "*"}]}`)
 * or the subscriptions named by their `subscriptionId`
 * (`{"unsubscribe": ["depth", "wind"]}`). An id that names no subscription
 * is refused with an error; the other ids listed still end theirs.
 * @category Server API
 */
export type UnsubscribeMessage =
  | {
      /**
       * Only `*` is supported for the context.
       */
      context: '*'
      unsubscribe: [{ path: '*' }]
    }
  | {
      unsubscribe: string[]
    }
