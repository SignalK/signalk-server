---
title: Zones
---

# Zones

Zones describe the ranges of a numeric value that are normal, noteworthy or alarming. They live in the path's metadata, so applications can use the same ranges to colour gauges or highlight readings as well as display notifications. Each application decides how to present them; setting a zone does not itself operate equipment or guarantee an audible alarm.

## Configure zones

In **Data Browser**, select a numeric path on your own vessel and open its metadata. Edit **Zones**, add the ranges you need, and save. Each zone has a lower and upper limit, a state, an optional custom message and **Delay (s)**. Use the units shown by the editor; the server stores numeric limits in the path's Signal K units. Avoid overlapping ranges, because the order of matching zones matters.

A plugin can also provide a `zones` array in a path's metadata. For example, these illustrative speed zones use metres per second, the stored unit of `navigation.speedOverGround`:

```json
[
  { "lower": 0, "upper": 5, "state": "normal", "message": "Normal range" },
  {
    "lower": 5,
    "upper": 8,
    "state": "warn",
    "message": "Elevated speed",
    "delay": 10
  },
  { "lower": 8, "state": "alarm", "message": "High speed", "delay": 20 }
]
```

These numbers demonstrate the configuration, not recommended limits for a vessel. At the shared boundary of 5 the warning zone applies, and at 8 the alarm zone applies. An omitted bound is unbounded on that side. A value outside every configured zone clears the notification to `normal`; leave no unintended gaps in ranges that should trigger an alarm.

## Notifications and applications

For the self vessel, the server watches values with zone metadata and publishes state changes at `notifications.<path>`. For the example above that is `notifications.navigation.speedOverGround`. The notification contains the state, message and requested presentation methods. Metadata such as `warnMethod` and `alarmMethod` can request `visual` or `sound`; the default is visual. A receiving application still has to support and act on those methods. The server evaluates zones only while **Manage Notifications** is on in **Server → Settings** (the default). With it off, the server leaves zones to an external notification handler or to the applications that evaluate them, and those have to apply each zone's delay themselves.

Zone metadata also lets applications show meaningful ranges alongside the raw value. Delaying a notification does not delay incoming readings or remove the ranges from metadata, so a display may show a high reading before its delayed alarm is raised.

## Delaying an increase in severity

An omitted or zero delay makes the transition immediate. A positive delay is in seconds: the value must remain at that severity or higher for that long before the server raises the notification. Returning to a lower severity resets the higher severity's pending delay. Moving down from a state already notified, or out of all zones, is notified immediately.

With the example above, a brief excursion to 6 m/s followed by a return to 4 m/s before ten seconds produces no warning. If the value stays at 6 m/s, the warning appears after ten seconds even without another reading. Moving on to 9 m/s starts the alarm's own twenty-second delay; time already spent above the warning threshold still counts toward the warning, so a pending alarm does not suppress it.

A delay filters short excursions; it does not detect missing readings. Configure [Stale Data Detection](staleness.md) separately when loss of a periodic sensor matters. Delays use elapsed time rather than the wall clock, so correcting the computer's date does not complete a pending delay early. The supported maximum is approximately 24 days.

Changing a zone's limits, state or delay restarts pending timing from the last known value. Updating only its message or presentation method keeps the pending timing and updates an existing notification as needed.
