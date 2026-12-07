/**
 * Types internal to the provider. The alert shapes themselves come from
 * `@signalk/server-api`.
 */

import type {
  Alert,
  AlertHistoryEntry,
  AlertHistoryPage,
  AlertHistoryQuery,
  AlertPriority
} from '@signalk/server-api'

/**
 * How urgent each priority is, as a number that sorts.
 *
 * Displacement at the active-set cap and the order an operator reads the list
 * in must agree about which alert matters more, so both read this.
 */
export const PRIORITY_RANK: Readonly<Record<AlertPriority, number>> =
  Object.freeze({
    emergency: 3,
    alarm: 2,
    warning: 1,
    caution: 0
  })

/**
 * One lifecycle transition, as the store receives it.
 *
 * The active-set write and the audit appends belong to the same transition, so
 * they are handed over together and commit together. A crash can therefore
 * lose a transition whole, but never apply half of one. The audit trail
 * outlives the alerts it describes by design: a clear removes the active alert
 * and keeps its history.
 */
export interface AlertTransition {
  /** The alert this transition applies to */
  alertId: string

  /** The alert's new value, or null when it leaves the active set */
  alert: Alert | null

  /** Audit entries this transition appends, in order */
  history: Omit<AlertHistoryEntry, 'id'>[]
}

/**
 * Persistence for the alerts subsystem.
 *
 * The AlertManager runs in memory without one, or with one so that alerts
 * survive a restart.
 *
 * Implementations must apply `commit` atomically, and must settle the promises
 * they return without yielding to other manager operations. The manager
 * applies each change to its registry before awaiting the write, and holds no
 * per-alert lock, so an implementation that genuinely suspends would let two
 * operations on one alert interleave. The `node:sqlite` implementation does
 * its work synchronously and satisfies this.
 */
export interface IAlertStore {
  /**
   * Open the database and bring the schema up to date.
   *
   * Rejects when the database cannot be opened or migrated. That is a startup
   * failure: a safety subsystem must not run on a store nobody can read.
   */
  initialize(): Promise<void>

  /**
   * Close the database and release resources.
   */
  close(): Promise<void>

  /**
   * Retrieve every active alert.
   *
   * The registry is the only reader, and it restores the whole set. Filtering
   * belongs to AlertManager.list, which serves it from memory.
   */
  getAll(): Promise<Alert[]>

  /**
   * Apply one lifecycle transition.
   */
  commit(transition: AlertTransition): Promise<void>

  /**
   * Query the audit trail.
   */
  queryHistory(query: AlertHistoryQuery): Promise<AlertHistoryPage>

  /**
   * Delete audit entries older than the retention window.
   *
   * @returns how many entries were deleted
   */
  pruneHistory(olderThanDays: number): Promise<number>
}
