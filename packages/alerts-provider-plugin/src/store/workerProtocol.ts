/**
 * Messages between the main thread's store client and the worker that owns
 * the SQLite connection.
 */

import type { AlertHistoryQuery, AlertsErrorCode } from '@signalk/server-api'
import type { AlertTransition } from '../types'

/** What the worker is started with. */
export interface StoreWorkerData {
  dbPath: string
}

export type StoreRequestBody =
  | { kind: 'open' }
  | { kind: 'getAll' }
  | { kind: 'commit'; transition: AlertTransition }
  | { kind: 'queryHistory'; query: AlertHistoryQuery }
  | { kind: 'pruneHistory'; olderThanDays: number }
  | { kind: 'close' }

/**
 * A request, numbered in the order the client sent it. The worker answers in
 * the same order, so the number also says which writes have landed.
 */
export type StoreRequest = StoreRequestBody & { id: number }

export type StoreResponse =
  | { id: number; ok: true; value: unknown }
  | {
      id: number
      ok: false
      message: string
      /** Set for an alerts error, whose code decides the REST status. */
      code: AlertsErrorCode | undefined
    }
