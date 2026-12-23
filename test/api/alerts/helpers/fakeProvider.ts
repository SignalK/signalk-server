import type {
  Alert,
  AlertsProvider,
  AlertsProviderStatus
} from '@signalk/server-api'

export type ProviderMethod = keyof AlertsProvider

/** One call the provider received, with its arguments as passed. */
export interface ProviderCall {
  method: ProviderMethod
  args: unknown[]
}

const TIMESTAMP = '2026-01-01T00:00:00.000Z'

/** A complete alert, for the fake to return; override what a test reads. */
export function alertFixture(overrides: Partial<Alert> = {}): Alert {
  return {
    id: 'alert-1',
    path: 'propulsion.port.oilPressureLow',
    $source: 'plugin-a',
    priority: 'alarm',
    state: 'unacknowledged',
    occurrence: 1,
    condition: true,
    latching: false,
    silenced: false,
    message: 'Oil pressure low',
    raisedAt: TIMESTAMP,
    stateChangedAt: TIMESTAMP,
    sourceOnline: true,
    lastSourceUpdate: TIMESTAMP,
    stale: false,
    ...overrides
  }
}

export interface FakeProvider extends AlertsProvider {
  calls: ProviderCall[]
  /** Calls to one method, in order. */
  callsTo(method: ProviderMethod): ProviderCall[]
}

/**
 * An alerts provider that records every call and answers with fixed values,
 * so a test asserts on what the server handed it.
 */
export function fakeProvider(storeStatus?: AlertsProviderStatus): FakeProvider {
  const calls: ProviderCall[] = []
  const record = (method: ProviderMethod, args: unknown[]) => {
    calls.push({ method, args })
  }
  const alert = alertFixture()
  const transition = {
    alert,
    cleared: false,
    previousState: 'unacknowledged' as const
  }

  const provider: FakeProvider = {
    calls,
    callsTo: (method) => calls.filter((call) => call.method === method),
    raise: async (...args) => {
      record('raise', args)
      return alert
    },
    acknowledge: async (...args) => {
      record('acknowledge', args)
      return transition
    },
    silence: async (...args) => {
      record('silence', args)
      return alert
    },
    silenceAll: async (...args) => {
      record('silenceAll', args)
    },
    escalate: async (...args) => {
      record('escalate', args)
      return alert
    },
    clearCondition: async (...args) => {
      record('clearCondition', args)
      return transition
    },
    list: (...args) => {
      record('list', args)
      return [alert]
    },
    get: (...args) => {
      record('get', args)
      return alert
    },
    getByPath: (...args) => {
      record('getByPath', args)
      return alert
    },
    history: async (...args) => {
      record('history', args)
      return { entries: [] }
    }
  }
  if (storeStatus) {
    provider.status = () => storeStatus
  }
  return provider
}
