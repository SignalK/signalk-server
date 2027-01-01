---
title: Stale Data Detection
---

# Stale Data Detection

When a sensor or bus stops sending data, the last received value would otherwise be displayed forever — and zone-based alerting plugins stay silent because no new delta ever arrives. Signal K Server therefore enforces `meta.timeout` on the self vessel: when a path stops updating beyond its effective timeout, the server marks the value as timed out so displays and plugins can react.

Enforcement applies to `vessels.self` paths only. A new installation that names no settings file starts with it enabled. Otherwise the settings file decides: enforcement is on where it sets `enforceDataTimeouts` to `true` and off where it does not set the key (see Configuration below).

## How It Works

On a short, configurable interval the server checks every monitored path+source pair against its effective timeout. Staleness is tracked per source: if two GPS units provide `navigation.position` and one goes silent, only the value from that source times out. The value from the still updating GPS unit works normally.

When a value from a source for a certain path is not getting updated for period that exceeds its timeout, the server emits a single delta with `value: null` and a `state` container describing what happened:

```json
{
  "path": "navigation.speedOverGround",
  "value": null,
  "state": {
    "timedOut": true,
    "lastValue": {
      "timestamp": "2026-03-28T10:00:00Z",
      "value": 5.5
    }
  }
}
```

The delta carries the original `$source`. It is emitted once per timeout; when a fresh value arrives the normal delta flow replaces the `null` and the path recovers automatically.

Clients that do not understand `state` simply see `null` — the safe interpretation of missing data. Clients that do can render "stale since" indicators from `state.lastValue`.

A sensor that legitimately reports `value: null` itself (for example an echo sounder with no bottom fix) is a regular update and is never flagged with `state.timedOut`.

## Update Contracts

Not all paths update periodically. Each path has an update contract, declared with `meta.updateContract`:

| Contract             | Meaning                                               | Enforcement                    |
| -------------------- | ----------------------------------------------------- | ------------------------------ |
| `periodic` (default) | Regular updates expected; silence indicates a failure | Timed out when silent too long |
| `event`              | Emits only on change; silence means unchanged         | Never timed out                |

Well-known event-driven paths are pre-classified by the server: notifications, resource announcements (`resources.*`), navigation intents such as the anchor position and the active course, autopilot settings and targets, the day/night mode (`environment.mode`), the navigational state (`navigation.state`), static design and identity data, and sensor antenna offsets (`fromBow`, `fromCenter`). The classification is part of the server's path metadata, so a pre-classified path's `meta.updateContract` shows `event`. A path with no declared contract, such as `navigation.speedOverGround`, has no `meta.updateContract` and is treated as `periodic`. A path inside an event-driven subtree that has no entry of its own in the path metadata, such as an anchor path a plugin invents, is still treated as `event`, but its metadata may not show it. Notification lifecycles in particular are managed by plugins and people, never by timeout: an unacknowledged alarm is active, not stale.

To classify a custom path, set `updateContract` in the path's metadata (Data Browser meta editor or the meta API). An explicit `updateContract` always wins over the shipped classification.

A plugin can declare the contract for paths it publishes by calling `setDefaultMetadata()` once at start-up; see [Setting Default Metadata](../develop/plugins/deltas.md#setting-default-metadata). A value set by the user always takes precedence over the plugin's suggestion.

## Timeout Resolution

For a `periodic` path, the effective timeout is resolved in this order:

1. **Explicit `meta.timeout`** (seconds) set for the path. `0` means the path is never considered stale.
2. **`meta.timeout: "auto"`** — the server derives the timeout from the observed update rate of each path+source, applying a safety margin above the typical interval between updates, bounded so chatty sources stay responsive and slow ones are not flagged prematurely. Until enough updates have been observed, the global default acts as the ceiling; sampling depth and warm-up are tunable via the settings under Configuration below. A GPS updating every second ends up with a far tighter timeout than a tank level updating twice a minute.
3. **Signal K specification defaults** for the path, where the specification defines a timeout.
4. **Global default timeout** (`defaultTimeout`) when _Use default timeouts_ is enabled. Its default sits above a minute on purpose: many sources send once a minute, and a one-minute timeout would flag them stale whenever an update arrives a moment late.

If none of these produce a timeout, the path is not monitored.

A plugin that publishes a path updating more slowly than the global default should declare its own `timeout` the same way, rather than relying on the user to adjust it.

When [Source Priority](./source-priority.md) is active for a path, the effective timeout never undercuts the configured failover window, so staleness does not fire while a lower-priority source is still legitimately waiting to take over. Once another source has taken over, the silent source's timeout does not replace the value that source is delivering.

## Working With Notification Plugins

Timeout enforcement and notifications complement each other: when a sensor path times out, the emitted `null` delta flows to zone-based notification plugins like any other value, allowing them to raise a "sensor lost" alarm. That alarm then follows the normal notification lifecycle and is itself never timed out.

## Configuration

A new installation starts with `enforceDataTimeouts` enabled in one of two ways: the server enables it when it finds no settings file at its default location and none is named with `-s` or `SIGNALK_NODE_SETTINGS`, unless it plays back recorded data (`--data`, `--sample-nmea0183-data`, `--sample-n2k-data`) without `--override-timestamps`, and `signalk-server-setup` writes it into the settings file it creates. In every other case the settings file decides, and enforcement is off where it does not set the key. That includes a settings file named with `-s` or `SIGNALK_NODE_SETTINGS`, even one that does not exist yet. The master switch is exposed in the Admin UI under **Server → Settings → Enforce Data Timeouts** — turn it off there if a source's data is being marked stale unexpectedly while troubleshooting, or on to have sources' data marked stale when they fall silent. A change takes effect when the server restarts. The following settings keys control it:

| Setting                    | Default                                                                | Purpose                                                              |
| -------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `enforceDataTimeouts`      | `true` on new installations (see above), otherwise `false` when absent | Master switch for the enforcer                                       |
| `useDefaultTimeouts`       | `true`                                                                 | Apply the global default to periodic paths without their own timeout |
| `defaultTimeout`           | `75`                                                                   | Global fallback timeout in seconds                                   |
| `staleCheckIntervalMs`     | `1000`                                                                 | How often the enforcer checks, in milliseconds                       |
| `autoTimeoutSamples`       | `10`                                                                   | Update intervals sampled for `timeout: "auto"`                       |
| `autoTimeoutWarmupSeconds` | `30`                                                                   | Warm-up before a learned `auto` timeout takes effect                 |

Per-path control is available to every user via the path's metadata: a numeric `timeout` to tighten or relax detection, `0` to exempt the path, `"auto"` to let the server learn, or `updateContract: "event"` to declare the path event-driven.
