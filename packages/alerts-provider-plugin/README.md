# Alerts Provider Plugin

**Signal K server alerts provider plugin.**

This plugin is included with Signal K Server and enabled by default. It implements the alerts API: the server owns the REST routes, the `app.alerts` plugin interface and the `alerts.*` deltas, and hands every operation to this provider, which runs the alert lifecycle, escalates unacknowledged warnings, expires silences, marks alerts whose source went quiet as stale, and keeps the active set and its audit trail in a SQLite database.

The server holds one alerts provider at a time. Enable only one alerts provider plugin.

## Requirements

The plugin stores alerts with the `node:sqlite` module, which Node provides without a flag from 22.13.0 and from 23.4.0. On an older Node the plugin reports the requirement as its error and does not register, and the alerts API answers that no provider is available.

## Configuration

- **Escalation:** whether an unacknowledged warning escalates to an alarm, and after how many seconds.
- **Silencing:** the longest an alert may be silenced, and a shorter maximum for an emergency.
- **History retention:** days to keep the audit trail.
- **Active alert limit:** most alerts active at once. At the limit a more urgent alert displaces the least urgent one; anything else is refused.
- **Source timeout:** seconds a source may go without repeating an active alert before the alert is marked stale.

## Storage

The database is `alerts.db` in the plugin's data directory.
