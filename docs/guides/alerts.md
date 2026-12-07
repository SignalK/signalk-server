---
title: Alerts
---

# Alerts

This guide describes how alerts work in Signal K Server: what an alert is, how urgent it can be, what acknowledging and silencing it do, and how the server keeps track of it until it is over.

Alerts come from many places: a plugin watching engine temperatures, a sensor on the network, an anchor alarm. Whatever raised it, every alert follows the same rules, and every app that shows alerts shows the same set in the same state.

## What an alert is

An alert announces that something is wrong, or is about to be, and that someone has to respond. The server keeps signalling until someone does, and keeps a record of what you were told and when.

That is the difference from an informational notification, which needs no response and has nothing to track. Because an alert has to be answered, the server:

- tracks whether it has been acknowledged;
- keeps it across a restart;
- makes an ignored warning more urgent over time;
- keeps an audit trail of everything that happened to it.

The model follows the marine alert management standards, IMO MSC.302(87) and IEC 62923, and the alert lifecycle of IEC 62682. If you know alarm panels on commercial vessels, the terms will be familiar.

Each alert concerns one condition, such as _port engine oil pressure low_. There is one alert per condition: if the condition is reported again while its alert is active, the existing alert is updated rather than a second one added.

## Priorities

| Priority      | Meaning                                            | Needs acknowledgment |
| ------------- | -------------------------------------------------- | -------------------- |
| **Emergency** | Immediate danger to life or vessel; act now        | Yes                  |
| **Alarm**     | Needs immediate attention to keep operating safely | Yes                  |
| **Warning**   | Needs attention for precautionary reasons          | Yes                  |
| **Caution**   | Needs attention, not immediately hazardous         | No                   |

A caution is still a warning, only the mildest one. Apps list alerts with emergencies at the top, then alerts nobody has acknowledged yet, then those whose condition has ended but are still waiting for acknowledgment, then acknowledged ones. Within each, the more urgent and the more recently changed come first.

## The life of an alert

| State                                  | What it means                                                  |
| -------------------------------------- | -------------------------------------------------------------- |
| **Unacknowledged**                     | The condition is present and nobody has acknowledged the alert |
| **Acknowledged**                       | Someone has acknowledged it; the condition is still present    |
| **Returned to normal, unacknowledged** | The condition ended before anyone acknowledged the alert       |
| **Normal**                             | The alert is over and leaves the list                          |

A typical alarm goes like this. It is raised as unacknowledged. You acknowledge it, and it stays in the list as acknowledged while the condition lasts. When the condition ends, the alert is over.

If the condition ends before anyone acknowledges the alert, it does not simply vanish: it stays in the list as returned to normal until someone acknowledges it, because an alarm that goes away on its own is an alarm nobody saw. A caution is the exception: it disappears as soon as its condition ends.

An alert you have acknowledged comes back as unacknowledged when it becomes more urgent, or when it reports a new occurrence (see below). Your earlier acknowledgment was a response to a situation that has since changed.

## Acknowledging and silencing

**Acknowledging** says that you have seen this alert and are dealing with it. It stops the alert from demanding attention, but the alert stays in the list until its condition ends.

There is no "acknowledge all". Acknowledging asserts that you attended to that particular alert, and asserting it for many at once would make it meaningless.

**Silencing** quiets the sound for a while without acknowledging anything. The alert keeps its place in the list, and a warning keeps counting towards escalation. Silence is time-limited: it ends when its time runs out, when you acknowledge the alert, or when the alert demands attention again. The longest silence is a setting of the alerts provider, with a shorter limit for an emergency. You can silence every alert waiting for acknowledgment at once.

## Ongoing conditions and momentary events

Most alerts report an **ongoing condition**, such as low oil pressure. The alert lasts as long as the condition does, and the source that raised it reports when the condition ends.

Some events are **momentary**: a waypoint arrival, anchor drag detected, a man overboard. They are over by the time anyone hears of them, so their alerts are _latching_: they stay in the list until acknowledged, whatever their priority, and acknowledging one ends it.

## Occurrences

A condition can happen again while its alert is still in the list: the anchor drags a second time before anyone acknowledged the first, or a condition that ended comes back. The alert then reports a new **occurrence** and demands attention again.

Apps can tell the server which occurrence you saw when you acknowledge. If a newer one has arrived in the meantime, the acknowledgment is refused, so you never acknowledge something you have not seen.

## Escalation

A warning that nobody acknowledges becomes an alarm after a while, as long as its condition is present. Whether this happens, and after how long, are settings of the alerts provider. An app can also raise an alert to a higher priority on request. Escalation makes the alert demand attention again, and it never goes the other way: an alert is never made less urgent.

## Stale alerts

While a condition lasts, its source keeps repeating the alert, which tells the server the source is still there. When a source goes quiet, its alerts are marked **stale**. A stale alert stays in the list and can be acknowledged as usual, because a source going quiet does not mean the condition has ended. If the source comes back, the alert is live again.

## When alerts end

An alert leaves the list when it is over:

- its condition ended and nobody needs to acknowledge it any more;
- someone acknowledged it after its condition ended;
- the list was full and a more urgent alert took its place.

The last case only happens when an unusually large number of alerts is active at once, typically because a faulty source raises a new alert for every message. The alert that gives way is the least urgent one, and its condition may still be present.

## The alerts provider

The server defines how alerts behave and how apps reach them. The part that runs the alerts, with their timers, their storage and their history, is a plugin: the **alerts provider**. Signal K Server comes with one, **Alerts provider (built-in)**, enabled by default. It keeps the active alerts and their history in a database, so alerts survive a restart.

To see or change its settings, open the **Server Admin** interface and go to **Apps & Plugins > Configuration**, then select **Alerts provider (built-in)**. The settings cover escalation, the longest silence, how long to keep the history, the most alerts active at once, and how long a source may stay quiet before its alerts are stale.

The server works with one alerts provider at a time. If you install a different one, disable the built-in provider. Alerts held by one provider are not carried over to another.

### Without a provider

If no alerts provider is running, because it is disabled, has failed to start or needs a newer Node.js than the server runs on, alerts cannot be raised, acknowledged or silenced. Apps cannot show alerts. The server keeps the last alert value sent on each path, whichever device sent it, for a limited number of paths, and hands it to the provider once one runs again, so an alert that ended in the meantime still clears. If two devices report the same path, only the later value is kept. After a short wait the server raises a notification saying that no alerts provider is registered, and clears it once one is. The alerts provider's entry under **Apps & Plugins > Configuration** shows why it is not running.

---

## For developers

The [Alerts API](../develop/rest-api/alerts_api.md) describes the REST endpoints, the `alerts.*` deltas and the plugin interface. [Alerts Provider Plugins](../develop/plugins/alerts_provider_plugins.md) describes how to write a provider.
