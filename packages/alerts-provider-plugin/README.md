# Alerts Provider Plugin

**Signal K server alerts provider plugin.**

This plugin runs the alert lifecycle behind the Signal K [Alerts API](https://github.com/SignalK/signalk-server/blob/master/docs/develop/rest-api/alerts_api.md). The server owns the REST endpoints, the `app.alerts` plugin interface and the `alerts.*` deltas, and hands every operation to this provider. The provider applies the state transitions, escalates unacknowledged warnings, ends silences when they expire, marks alerts whose source has gone quiet as stale, and keeps the active set and its audit trail in a SQLite database.

The plugin is included with Signal K Server and enabled by default. Its plugin id is `alerts-provider`.

The server holds one alerts provider at a time, so enable only one alerts provider plugin. Switching to another provider does not carry the active set over. See [Alerts Provider Plugins](https://github.com/SignalK/signalk-server/blob/master/docs/develop/plugins/alerts_provider_plugins.md).

## Requirements

The plugin stores alerts with the `node:sqlite` module, which Node provides without a flag from 22.13.0 on Node 22, and from 23.4.0 on later versions. On an older Node the plugin reports the requirement as its error and does not register, and the alerts API answers that no provider is available.

## Configuration

| Setting                                           | Default | Meaning                                                                                                |
| ------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------ |
| Escalate unacknowledged warnings to alarms        | on      | Whether an unacknowledged warning whose condition is present escalates to an alarm                     |
| Seconds before a warning escalates                | 300     | How long a warning may stay unacknowledged before it escalates                                         |
| Longest silence, in seconds                       | 120     | The longest an alert may be silenced; a longer request is cut to this                                  |
| Longest silence of an emergency, in seconds       | 30      | The same for an emergency                                                                              |
| Days to keep the alert history                    | 90      | The audit trail is pruned to this window at start and daily                                            |
| Most alerts active at once                        | 1000    | At the limit a more urgent alert displaces the least urgent one; a new alert no more urgent is refused |
| Seconds without a repeat before an alert is stale | 60      | How long a source may go without repeating an active alert before the alert is marked stale            |

A configuration that does not fit the schema stops the plugin with an error naming the first setting at fault.

## Storage

The database is `alerts.db` in the plugin's data directory, `plugin-config-data/alerts-provider/` under the server's configuration directory. It runs in WAL mode, so recent writes may sit in the `alerts.db-wal` file beside it, and copying the files while the server runs can capture an active set and audit trail that disagree. Copy them while the server is stopped, or take a consistent snapshot while it runs through SQLite's backup mechanism, for example `sqlite3 alerts.db ".backup alerts-backup.db"`.

The plugin restores the active set from the database before it registers with the server. A database that cannot be opened or read stops the plugin with an error, rather than presenting an empty active set.

A failed write does not hold up an alert: alerts are raised and announced first and written after. While the database disagrees with the active set, `GET /signalk/v2/api/alerts/status` reports `store.degraded: true`, and the audit entries of the failed writes are held in memory. The next write that succeeds, or a periodic retry, writes them with their original timestamps and clears the flag. Held entries do not survive a restart.
