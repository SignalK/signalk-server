---
title: Alerts API
---

# Alerts API

The Alerts API manages alerts: announcements of an abnormal condition that an operator has to notice and respond to. The server tracks each alert from the moment it is raised until it is resolved, records who did what to it, and publishes its state to every client.

The [Alerts guide](../../guides/alerts.md) explains the alerts model: priorities, the lifecycle, acknowledging and silencing, latching events, occurrences, escalation and stale alerts. Read it first; this page describes the model in API terms and then the API.

## The model in API terms

### Identity

An alert is identified by its path and context. The path names the condition, `propulsion.port.oilPressureLow` rather than the sensor path that measured it, and there is one active alert per path and context. Data paths the condition concerns go in the optional `references` list, which is informational and never part of the identity. An alert without a context belongs to the vessel itself.

Each alert also carries an `id`, which the REST operations address it by, a `message` for the operator, an optional `group` such as `engine` for display, and optional `data` with further detail. `$source` records which source raised it. `priority` is one of `emergency`, `alarm`, `warning` and `caution`.

### States and transitions

| From                 | To                   | When                                                      |
| -------------------- | -------------------- | --------------------------------------------------------- |
| _(none)_             | `unacknowledged`     | The alert is raised                                       |
| `unacknowledged`     | `acknowledged`       | Acknowledged while the condition is present               |
| `unacknowledged`     | `rtn-unacknowledged` | The condition ends; the priority needs acknowledgment     |
| `unacknowledged`     | `normal`             | The condition of a `caution` ends                         |
| `unacknowledged`     | `normal`             | A latching alert is acknowledged                          |
| `acknowledged`       | `normal`             | The condition ends                                        |
| `acknowledged`       | `unacknowledged`     | Escalated, or a latching raise reports a new occurrence   |
| `rtn-unacknowledged` | `normal`             | Acknowledged                                              |
| `rtn-unacknowledged` | `unacknowledged`     | The condition comes back, or a new occurrence is reported |

`condition` says whether the condition is still present. `silenced` and `silencedUntil` are orthogonal to the state: silencing never changes state, never reorders the list and never resolves anything.

### Latching

Latching is a property of each raise, not of the path. A raise with `latching: true` reports a momentary event: the alert starts with `condition: false` and is held until acknowledged, whatever its priority. Its source sends each occurrence once, and neither repeats nor clears it. A raise that omits `latching` reports an ongoing condition, even on a path where an earlier raise latched.

### Occurrences

An alert keeps its `id` while it is active, but the condition it reports can happen more than once in that time. The `occurrence` counter, starting at 1, says which occurrence the alert currently reports. It increases when a latching raise arrives for an alert still waiting for acknowledgment, and when the condition of an alert comes back after it ended.

An acknowledgment can name the `occurrence` the operator saw. When the alert has moved on to a newer occurrence, that acknowledgment is refused with 409 instead of dismissing something the operator has not seen. A client that displays alerts should send the occurrence it showed.

### Resolution

A resolved alert is published once more with `state: normal` and a `clearReason`:

| `clearReason`  | Meaning                                                                         |
| -------------- | ------------------------------------------------------------------------------- |
| `condition`    | The condition ended with no acknowledgment pending                              |
| `acknowledged` | An operator acknowledged the alert after its condition ended                    |
| `displaced`    | A more urgent alert took its place in a full active set (see [Limits](#limits)) |

A displaced alert's condition may still be present, so a consumer must not report it as recovered.

### Escalation

The provider escalates an unacknowledged `warning` whose condition is present to `alarm` after its configured window. An operator or a source can escalate an alert to any higher priority. Escalation counts as a state change, updating `stateChangedAt`, and resets an acknowledgment. There is no de-escalation: a raise never lowers the priority of an active alert. A source whose condition improves clears the alert, and its next raise starts a new alert at the lower priority only once the cleared one has resolved (see [Resolution](#resolution)). An alert whose priority needs acknowledgment stays active until an operator acknowledges it, and a raise in the meantime brings its condition back at the priority it already has.

### Sources and liveness

A source repeats its alert while the condition is present, well within the provider's source timeout, whatever surface it raises through. The repeat is the source's heartbeat. An alert whose source has not repeated it within the provider's source timeout is marked `stale`, and the next repeat makes it live again.

A repeat at the alert's priority or below keeps it live without alerting again, so an acknowledged or silenced alert stays acknowledged or silenced, even after escalation has raised it above what the source sends. The repeat may change the message, for example to carry the latest reading. A higher priority escalates the alert, and a raise after the condition ended reports that the condition is back.

Once the source reports that the condition ended, an alert held for acknowledgment is no longer timed and does not go stale. Neither does a latching alert.

### Who runs the lifecycle

The server owns the contract: the REST endpoints, the `app.alerts` interface for plugins, the `alerts.*` deltas, validation and authorization. The lifecycle itself, with its timers, its persistence and its audit trail, runs in an alerts provider plugin. The server holds one provider at a time and hands every operation to it.

Signal K Server ships with [`@signalk/alerts-provider`](https://www.npmjs.com/package/@signalk/alerts-provider), enabled by default. See [Alerts Provider Plugins](../plugins/alerts_provider_plugins.md) for writing a different one.

When no provider is registered:

- every REST endpoint except `GET /status` answers 503;
- every `app.alerts` call whose arguments are valid throws or rejects with `AlertsProviderUnavailableError`, so a plugin can tell "no provider" from "no alerts"; invalid arguments still fail validation first, while REST answers 503 before validating;
- the server emits the `ALERTSPROVIDER` server event, `{ provider: id | null }`, on every unregistration, and on a registration once it has published the new provider's active set;
- the last alert value arriving in deltas on each path is held, for a bounded number of paths, and handed to the next provider before it publishes its active set, so a clear sent once during a provider restart still ends its alert; a value for a path beyond that bound is dropped and counted;
- after a short grace period the server raises the notification `notifications.server.alerts.provider`, and returns it to `normal` once a provider registers.

## REST endpoints

Under `/signalk/v2/api/alerts`:

| Method | Path                | Purpose                                                          |
| ------ | ------------------- | ---------------------------------------------------------------- |
| GET    | `/`                 | The active set, ordered as an operator reads it                  |
| POST   | `/`                 | Raise an alert, or update the one already on that path           |
| GET    | `/{id}`             | One active alert                                                 |
| POST   | `/{id}/acknowledge` | Acknowledge, optionally naming the `occurrence` the operator saw |
| POST   | `/{id}/silence`     | Silence, optionally for a given number of seconds                |
| POST   | `/{id}/escalate`    | Raise to a higher priority                                       |
| PUT    | `/{id}/condition`   | Report whether the condition is still present                    |
| POST   | `/silence-all`      | Silence every alert waiting for acknowledgment                   |
| GET    | `/history`          | The audit trail, newest first, filterable and paged              |
| GET    | `/status`           | Which plugin provides alerts, and the health of its store        |

`GET /` filters by `state`, `priority`, `group` and `stale`. The list is ordered per IMO MSC.302(87) 9.16 and IEC 62923-1: emergencies first, then unacknowledged above returned-to-normal above acknowledged, higher priority first within each, and most recent state change first within a priority.

`PUT /{id}/condition` with `active: false` reports that the condition ended. With `active: true` it changes nothing and returns a transition result with the current alert, `cleared: false` and `previousState` equal to its current state; a source reports a condition that is back by raising the alert again.

`GET /status` names the plugin providing alerts, or `null` when none is registered, and counts the alert values dropped because none was and no more paths could be held. When the provider reports on its store, `store.degraded` is true while alert state may not survive a restart.

Reading requires read access and every other call requires write access, as for the rest of the v2 API. REST operations are recorded in the audit trail under the authenticated user.

A failed request answers with a status from the error:

| Status | When                                                                                                                                       |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| 400    | The request does not match its schema, asks for a priority that is not an escalation, or carries a history cursor the server did not issue |
| 404    | No active alert has that id                                                                                                                |
| 409    | The acknowledgment names an earlier occurrence, or the active set is full                                                                  |
| 503    | No alerts provider is registered                                                                                                           |

## Alerts in the data model

Every change to an alert is published as a delta at `alerts.<alert path>` in the alert's context, with the whole alert as the value. Any Signal K client can follow alerts with an ordinary subscription to `alerts.*`. When a provider registers, the server publishes its active set, so a client sees alerts restored after a restart without waiting for something to happen to them.

The terminal `normal` value reaches the subscribers connected at the time and is then removed from the data model, so later subscribers and REST reads of the model see only active alerts. A context holding an active alert is not pruned from the model.

The `alerts` branch belongs to the alerts API. Nothing else writes to it: values sent to `alerts.*` are taken as alert input, described below, and an `alerts` key in a delta value at the root path is dropped.

## Raising alerts from a delta

A device that already sends deltas can raise an alert on the same connection, without an HTTP request of its own. It sends a value at the alert's path:

```json
{
  "context": "vessels.self",
  "updates": [
    {
      "$source": "n2k-1",
      "values": [
        {
          "path": "alerts.propulsion.port.oilPressureLow",
          "value": { "priority": "alarm", "message": "Oil pressure low" }
        }
      ]
    }
  ]
}
```

Only the descriptive fields are read: `priority`, `message`, `group`, `latching`, `references` and `data`. Lifecycle fields in an incoming value are ignored, so a device cannot declare its own alert acknowledged; a value that carries all three that a provider assigns is not a raise at all, as described below. A `group`, `latching`, `references` or `data` of the wrong type is dropped and the alert is raised without it; a value with no usable `priority` or `message` is ignored with a log line. Re-sending the value is the repeat described in [Sources and liveness](#sources-and-liveness).

Sending `null` at the path reports that the condition ended. Any source may report the end of a condition, not only the one that raised the alert; the audit trail records who did.

A value carrying `id`, `state` and a numeric `occurrence` is an alert as another server publishes it, which a Signal K connection to that server forwards, since the connection subscribes to all of its data. Such values are ignored with one log line per source: alerts are not shared between servers.

## The plugin API

`app.alerts` gives a plugin the same operations as the REST API:

```javascript
const alert = await app.alerts.raise({
  path: 'propulsion.port.oilPressureLow',
  priority: 'alarm',
  message: 'Oil pressure low'
})

await app.alerts.acknowledge(alert.id, { occurrence: alert.occurrence })
await app.alerts.silence(alert.id, 30) // seconds, as over REST
await app.alerts.clearCondition(alert.id)

app.alerts.list({ state: 'unacknowledged' })
```

Alerts raised this way are attributed to the plugin, and the audit trail records the plugin as the actor of every operation it performs. `list`, `get` and `getByPath` read the same active set the REST API and the deltas carry.

Plugins start in no fixed order, so a raise from a plugin's `start()` can reject with `AlertsProviderUnavailableError` before the provider has registered. Listen for the `ALERTSPROVIDER` server event with `app.on('serverevent', …)` and raise again once it names a provider; the regular repeat also does this for a condition that persists. The event's data is an {@link @signalk/server-api!AlertsProviderEventData | `AlertsProviderEventData`}; `ServerAPI` does not declare `on`, so cast the data to that type. A plugin that reconciles its own state against `list()` should do so again on that event, since a provider that restarts may hold a different set. Recognise alerts errors with `isAlertsError` from `@signalk/server-api`, which checks the error's `code`, not with `instanceof`. See {@link @signalk/server-api!AlertsApi | `AlertsApi`} for the full interface.

## Limits

An alert is held in memory, persisted and published to every subscriber, so its path, message, group, `references` and `data` are bounded on every surface. The bounds are in the alert schemas in `@signalk/server-api`. The REST API and `app.alerts` reject an oversized field; a delta carrying one is ignored with a log line. The exception is `references` in a delta: a list holding a reference that is not a usable path, an oversized one included, is dropped and the alert is raised without it, as for a `references` of the wrong type.

The active set is capped. When it is full, a more urgent alert displaces the least urgent one: the lowest priority and, among equals, the one whose state changed longest ago. The displaced alert is resolved with `clearReason: displaced` and recorded in the audit trail as a displacement. A new alert no more urgent than everything active is refused with 409. Alerts already active keep taking updates at the cap.
