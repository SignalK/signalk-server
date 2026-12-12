---
title: Alerts Providers
---

# Alerts Provider plugins

The [Alerts API](../rest-api/alerts_api.md) is split between the server and a provider plugin. The server owns the contract: the REST endpoints, the `app.alerts` interface, the `alerts.*` deltas, validation, authorization and publishing alert state into the data model. The provider runs the lifecycle: it holds the active set, applies the state transitions, runs the escalation, silence and liveness timers, and keeps the active set and the audit trail across restarts.

Signal K Server ships with `@signalk/alerts-provider` (plugin id `alerts-provider`), enabled by default. A different provider replaces it; it does not run beside it.

## One provider at a time

The server holds at most one alerts provider.

- A second plugin's registration fails with `AlertsProviderAlreadyRegisteredError`, which names the plugin holding the slot, and the server shows that error as the second plugin's status.
- The same plugin registering again replaces its provider.
- The server unregisters the provider when its plugin stops, and the slot is free for another.
- `GET /signalk/v2/api/alerts/status` names the plugin holding the slot, or `null`.

Enable only one alerts provider plugin. To use another provider, disable `@signalk/alerts-provider` first. Plugins start in no fixed order, so with two enabled, which one gets the slot is a matter of timing.

Switching providers does not migrate the active set. Each provider keeps its own state, and the new one starts from whatever it has stored. Alerts held by the old provider are neither handed over nor resolved.

## Registering

A provider plugin implements the {@link @signalk/server-api!AlertsProvider | `AlertsProvider`} interface and registers it with {@link @signalk/server-api!ServerAPI.registerAlertsProvider | `registerAlertsProvider`}.

A provider applies calls in the order they arrive. The server hands alert deltas over as they come, without waiting for earlier calls to settle, so a slow store does not hold back the next value on a path; a clear that follows a raise must find the alert the raise created, even while the raise is still being written.

Register only once the active set is restored. Until a provider registers, the server refuses alert operations and holds the last alert delta value of each path, for a bounded number of paths. On registration it first hands the held values to the provider as `raise` and `clearCondition` calls, then reads the active set with `list()` and publishes it, so restored alerts reach clients without the provider announcing them. Only then does it emit the `ALERTSPROVIDER` server event naming the provider, always after `registerAlertsProvider` has returned, so a plugin that raises or reconciles on that event reaches a provider that can publish and reads the set the handover left.

The server does not wait for `start()` to finish, and stopping a plugin unregisters its provider before calling `stop()`. A provider that registers after an asynchronous restore must therefore check that no stop came while it was restoring, or it registers for a plugin that has already stopped and holds the slot until the server restarts.

```typescript
import type { Plugin, ServerAPI } from '@signalk/server-api'

module.exports = function (app: ServerAPI): Plugin {
  // Moved on by every start and stop, so a start still restoring can tell
  // that the plugin stopped meanwhile.
  let generation = 0
  let registered: MyAlertsProvider | undefined

  return {
    id: 'my-alerts-provider',
    name: 'My alerts provider',
    schema: () => ({}),
    start: async () => {
      const startedAs = ++generation
      const provider = new MyAlertsProvider(app)
      await provider.restore()
      if (startedAs !== generation) {
        await provider.close()
        return
      }
      try {
        app.registerAlertsProvider(provider)
        registered = provider
      } catch {
        // Another plugin holds the slot; the server shows its error as this
        // plugin's status.
        await provider.close()
      }
    },
    stop: async () => {
      // The server unregisters the provider itself.
      generation++
      await registered?.close()
      registered = undefined
    }
  }
}
```

## Publishing alert state

The provider tells the server about every change with {@link @signalk/server-api!ServerAPI.alertsUpdate | `app.alertsUpdate(alert)`}: a new alert, every transition, a repeat that changed what the alert says, a timer firing. The server publishes the value as a delta at `alerts.<alert path>`. When an alert leaves the active set, the provider publishes its terminal value: `state: normal` with its `clearReason`. The server delivers that to the clients connected at the time and then removes the alert from the data model.

Only the plugin holding the slot can call `alertsUpdate`; from any other plugin, or before registering, it throws.

## The provider interface

Each method is the {@link @signalk/server-api!AlertsApi | `AlertsApi`} method of the same name, plus the actor the server resolved for the call:

| Method                                     | Purpose                                               |
| ------------------------------------------ | ----------------------------------------------------- |
| `raise(request, actor)`                    | Create the alert on the path, or update the one there |
| `acknowledge(alertId, options, actor)`     | Acknowledge, refusing a stale `options.occurrence`    |
| `silence(alertId, durationSeconds, actor)` | Silence for the duration, or the provider's maximum   |
| `silenceAll(actor)`                        | Silence every alert waiting for acknowledgment        |
| `escalate(alertId, priority, actor)`       | Raise to a higher priority                            |
| `clearCondition(alertId, actor)`           | The condition ended                                   |
| `list(filter?)`                            | The active alerts matching the filter                 |
| `get(alertId)`                             | One active alert, or `null`                           |
| `getByPath(path, context?)`                | The active alert on a path, or `null`                 |
| `history(query)`                           | A page of the audit trail, newest first               |
| `status()`                                 | Optional: whether the store is degraded               |

`list`, `get` and `getByPath` are synchronous because the server reads the active set while handling deltas, so a provider keeps the active set in memory. The server orders the list for display itself; a provider applies the filter and need not sort. What `status()` returns is reported as `store` by `GET /alerts/status`.

The lifecycle a provider implements is the one described in the [Alerts guide](../../guides/alerts.md) and, in API terms, in [The model in API terms](../rest-api/alerts_api.md#the-model-in-api-terms). Clients depend on it: on the occurrence counter for safe acknowledgment, on `clearReason` to tell a recovery from a displacement, and on a repeat not re-alerting an acknowledged alert.

### Actors

The {@link @signalk/server-api!AlertActor | `AlertActor`} says who performs the operation. The server resolves it from the caller, so the caller cannot choose it:

| Surface | `$source`                         | `userId`                |
| ------- | --------------------------------- | ----------------------- |
| REST    | `alertsApi`                       | the authenticated user  |
| Plugin  | the calling plugin's id           | the calling plugin's id |
| Delta   | the `$source` of the delta update | absent                  |

A raised alert's `$source` is `actor.$source`. A provider records the actor of each operation in its audit trail, and an acknowledgment's `userId` as the alert's `acknowledgedBy`.

### Input

The server validates every request against the alert schemas in `@signalk/server-api` before calling the provider, including the checks a schema cannot express: path segments that would reach an object prototype and the size of `data`. It also normalizes the context: an absent context, `vessels.self` and the vessel's own full context all arrive as the full context, so the same vessel always arrives under the same key. History query times arrive as canonical UTC instants. The provider can trust its input.

Alert deltas reach the provider as calls too. A value at `alerts.<path>` arrives as `raise`, a report that the condition ended as `getByPath` followed by `clearCondition`, in arrival order for each path. A source repeats its alert while the condition lasts, so most raises a provider sees are repeats; telling a repeat from news is the provider's job.

## Errors

Throw the alerts errors exported by `@signalk/server-api`, such as `AlertNotFoundError` or `AlertOccurrenceMismatchError`. Each carries a stable `code`, and the server answers REST requests with a status chosen by the code:

| Code                                                                                                                                                                             | Status |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| `INVALID_ALERT_REQUEST`, `INVALID_ALERT_PATH`, `INVALID_ALERT_PRIORITY`, `INVALID_ALERT_DESCRIPTION`, `INVALID_ESCALATION`, `INVALID_SILENCE_DURATION`, `INVALID_HISTORY_CURSOR` | 400    |
| `ALERT_NOT_FOUND`                                                                                                                                                                | 404    |
| `ALERT_OCCURRENCE_MISMATCH`, `ALERT_LIMIT_REACHED`                                                                                                                               | 409    |
| `ALERTS_PROVIDER_UNAVAILABLE`                                                                                                                                                    | 503    |

Any other error is answered with 500.

Recognise an alerts error with {@link @signalk/server-api!isAlertsError | `isAlertsError(error, code?)`}, never with `instanceof`. A plugin that resolves its own copy of `@signalk/server-api` has its own copies of the error classes, so `instanceof` against another copy fails; the code survives that.
