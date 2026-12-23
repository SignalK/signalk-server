---
title: GNSS Antenna Positions
---

# GNSS Antenna Positions

A GNSS receiver reports the position of its antenna, which may be several metres from the middle of the boat. The server can correct `navigation.position` to the vessel's Consistent Common Reference Point (CCRP), so that every GNSS source on board reports the same point of the hull.

Antenna positions and the correction are set under _Data -> Preferences_, in the _GNSS Antenna Positions_ card. Only an administrator can change them.

## Antenna positions

Every source that sends `navigation.position` is listed. For each antenna, enter:

- **Label** — a name for the sensor. In _Correction as copy_ mode it also names the corrected source.
- **From Bow** — distance in metres from the bow, measured along the centerline.
- **From Center** — distance in metres from the centerline, and to which side.

For an administrator, a badge next to _Preferences_ in the menu counts the position sources that have not been set up in this card yet. A source counts as set up once any of its fields has been edited, even if its position is still incomplete.

## Correction modes

| Mode                                   | Effect on `navigation.position`                                                                                                                                                                         |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No correction (default)                | Antenna positions are saved; positions are passed on unchanged.                                                                                                                                         |
| In place correction (replace original) | Positions from configured antennas are replaced by the corrected position before anything else sees them: the data model, subscribers, plugins and history all get the CCRP. The antenna value is lost. |
| Correction as copy (keep original)     | The original position is left untouched, and the corrected one is published as an additional source `<label>.ccrp`. Choose between them with [Source Priority](./source-priority.md).                   |

The CCRP is the middle of the boat on the centerline: half of the length overall from the bow. Correction therefore needs the vessel's length, set in _Server -> Settings -> Vessel Configuration_. Without it the correcting modes cannot be selected.

## Which way the boat points

To move the position from the antenna to the CCRP, the server must know which way the bow points. It uses the first of these that is available:

1. `navigation.headingTrue`
2. `navigation.headingMagnetic`, corrected with `navigation.magneticVariation`. The variation only needs to be known, not recent, as it changes slowly.
3. `navigation.courseOverGroundTrue`, while `navigation.speedOverGround` is at least 3 knots.

A heading, course or speed counts only when it was received within the last few seconds, or within the path's [Source Priority](./source-priority.md) failover timeout when that is longer. A value that has timed out or been set to `null` is not used.

Course over ground is the direction the boat moves, not the direction the bow points, so it is used only while the boat makes way. Below 3 knots the two can differ widely: going astern while docking, course over ground is opposite to the heading, and drifting it follows the current. A position corrected with such a course would be off by up to twice the antenna offset, worse than no correction at all. Above 3 knots leeway and current rarely move course over ground more than about 10° off the heading, which moves the corrected position of an antenna 6 m from the CCRP by about 1 m, within the accuracy of GNSS. The server checks only the speed, not the direction of travel: a boat going astern at 3 knots or more is still corrected with its course over ground, which then points opposite to the bow. On a boat that does this, a heading sensor avoids the error.

### When nothing is available

When none of the three is available, positions from configured antennas are passed on uncorrected, in both correcting modes. The server checks this with each position from a configured antenna, so the following changes come with the first such position after a heading is lost or comes back:

- A warning notification is raised at `notifications.navigation.gnss.headingUnavailable`. It returns to `normal` with the first corrected position once a heading, or a course over ground at speed, is available again.
- The _GNSS Antenna Positions_ card shows that correction is enabled but inactive. The card reads this status when the page is opened; reload the page to see a later change.

Correction resumes by itself; nothing needs to be restarted.

## Antenna offset paths

Some consumers, such as AIS transmitters and anchor alarms, read `sensors.gps.fromBow` and `sensors.gps.fromCenter` to find where on the hull `navigation.position` lies. Once antenna positions are configured, the server keeps these paths in step with the correction:

- While _In place correction_ is running, they hold the CCRP.
- Otherwise, with a single antenna, they hold that antenna's position.
- With several antennas and no correction in place, they are set to `null`, as no single offset is right.
