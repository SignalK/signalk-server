---
title: Configuration
children:
  - seatalk/README.md
  - nmea.md
  - n2k-device-management.md
  - source-priority.md
  - staleness.md
  - zones.md
  - gnss-antenna-positions.md
  - execute.md
---

# Configuring Signal K Server

Signal K Server provides an Admin UI to allow you to easily configure your installation.

Open the Admin UI using a web browser on the device where Signal K server is installed (if the defaults have not been changed) by navigating to `http://localhost:3000`.

## Create an Admin account

It is considered good practise to enable security and create an administrator account to controll access to your server and protect your data.

If you ran the `signalk-server-setup` script, security will be enabled and you will be presented with a login screen when accessing the Admin UI.

If the login screen is not displayed, click `Enable Security` _(top right of screen)_ to display the prompt to create a user and password.

Alternatively, from the menu select _Security -> Users_ and then:

1. Click **Add**
1. Enter a **user id**
1. Enter a **password** and confirm it
1. In **Permissions** select **Admin**
1. Click **Apply**.

After creating the account, the server needs to be restarted.

How you restart the server will depend on the installation type _(i.e. installed from NPM, embedded on a commercial device, etc)_. Power cycling the device that Signal K Server is always an option.

## Set up data connections

To get data into Signal K server you will need to configure one or more data connections via the _Server -> Data Connections_ menu option.

From this screen you can add connections for various data types including:

- NMEA2000
- NMEA0183
- Signal K
- SeaTalk
- File Stream

The options presented will vary based on the data type chosen.

To read data from a program of your own, see [Using your own program as a data source](./execute.md).

**_NMEA2000_**: The processing of NMEA2000 PGNs is done by [n2k-signalk](https://github.com/SignalK/n2k-signalk) via [canboatjs](https://github.com/canboat/canboatjs).

Please refer to the [Canboat PGN database](https://canboat.github.io/canboat/canboat.html) to see what PGNs are supported.

Once your NMEA 2000 devices are connected, you can view and manage them from _Data -> Source Discovery_ in the Admin UI. See [NMEA 2000 Device Management](./n2k-device-management.md) for details on device discovery, instance editing, and conflict detection.

### NMEA 2000 Options

- _Filters_ - Remove messages from the Signal K data: from one device (enter just its address or CAN NAME), one PGN from all devices (enter just the PGN), or one PGN from one device (enter both). Unless _Drop filtered PGNs before decoding_ is on, Signal K still reads and decodes filtered messages, and plugins that use the raw NMEA 2000 data still see them.

- _Drop filtered PGNs before decoding_ - For connections that decode with canboatjs, off by default, and recommended. Filters without an address or CAN NAME are then applied before Signal K decodes the message, which saves CPU on a busy network and matters on small devices such as a Raspberry Pi. On a _Canbus (canboatjs)_ connection they are applied at Linux kernel level, so Signal K never reads those messages. Leave it off only if a plugin or an output needs the filtered PGNs, such as NMEA 2000 over TCP or a logger of raw NMEA 2000 data. Filters with an address or CAN NAME are always applied after Signal K has decoded the message. Network management PGNs such as address claim are never dropped; the server log lists PGNs that can't be dropped this way. Needs canboatjs 4 or later; with an older one the server log says so, and the filters apply after decoding.

- _Manufacturers_ - For connections that decode with canboatjs. Keep only the devices of the listed manufacturers (_Only devices of these manufacturers_), or drop those of the listed ones (_All devices except these manufacturers_). Pick the names from the list. A device's manufacturer comes from its address claim, or until then from its proprietary messages. Nothing from a device is used until its manufacturer is known, which is usually within seconds. Network messages such as address claims always come through, so the server keeps its own address on the bus. A filtered device is left out of the sources, but still shows up in _Source Discovery_. It applies while _Filters_ is enabled, and needs canboatjs 4 or later; with an older one the server log says the filter is off.

**_NMEA0183_**: The processing of NMEA0183 sentences is done by [nmea0183-signalk](https://github.com/SignalK/signalk-parser-nmea0183)

### NMEA 0183 Options

- _Send nmea0183 event for_ - All incoming NMEA0183 data is made available over TCP on port 10110 by default. This happens by incoming data being emitted as _nmea0183_ events. _All sentences_ is the default. _No sentences_ keeps every sentence from this connection off the NMEA0183 TCP service. _These sentences_ takes a comma-separated list of sentence IDs, e.g. `VDM,VDO`, and sends only those, while the connection's other sentences are still converted to Signal K. An empty list sends nothing. To send only the preferred source's navigation data over NMEA 0183, select _These sentences_ or _No sentences_ on every connection that carries that data and combine this with [Source Priority](./source-priority.md) and the _signalk-to-nmea0183_ plugin. A configured _Input Event_ (other than `nmea0183`) still receives every sentence.

- _Input Event_ - By default, data received on this connection will cause the nmea0183 event to be emitted. In order to distinguish input from this connection from other NMEA 0183 connections, enter an input event name which will be emitted (in addition to the nmea0183 event) when data is received on this connection.

- _Validate checksum_ - Usually [NMEA 0183 sentences](https://en.wikipedia.org/wiki/NMEA_0183) contain a checksum that can be used to check that the data is not garbled so that erroneous data is discarded. However some data sources do not include the checksum or it is simply wrong. Unchecking this option will disable validating the checksum.

- _Append Checksum_ - See previous point. Some data sources do not include a checksum, but for example a mobile app you are using may require them. Activating this option will add checksums to the data.

- _Remove NULL characters_ - Some data sources include superfluous NULL characters in the input data stream, making the data invalid for consumption. This option will remove the NULL characters. It causes additional processing, so not on by default.

- _Ignored Sentences_ - NMEA0183 sentences to throw away from the input data. Sometimes you may want to ignore certain sentences from a connection, because the data is invalid or missing or just not needed.

- _Override timestamps_ - NMEA0183 data may include timestamps in tag blocks. These may be off or when playing back captured data you may want to ignore the data and override them with current time when converting to Signal K.

**Connection type "File Stream"**

Sample files are available which can be set up as input for the server.

Use below command to get the path to a NMEA 2000 file with navigation data and AIS targets.

```
sudo find / -name "aava-n2k.data"
```

Set up according to picture.

![SK_N2K_file](./SK_file_stream_N2K.png)

To get the path for the sample file, data type NMEA 0183, use below command.

```
sudo find / -name "plaka.log"
```

## Exploring and Managing Data

The _Data_ menu provides tools for viewing, inspecting, and managing your Signal K data:

- **Data Browser** — Browse all Signal K data paths in real time with values, sources, and timestamps. When a path has a `displayName` set in its metadata, it is shown below the path — handy for telling instanced paths like `tanks.freshWater.2` or `electrical.switches.bank.10.1` apart. Notification rows show the name of the data path they relate to. Administrators can set or edit the name in place via the pencil next to it; it is stored as regular metadata, the same as editing it on the _Meta Data_ page.

- **Meta Data** — View and edit Signal K metadata (units, descriptions, display names, zones) for any path.

- **Source Discovery** — View all data sources connected to the server. For NMEA 2000, this shows a detailed table of every device on the bus with manufacturer, model, and instance information. Includes instance conflict detection. See [NMEA 2000 Device Management](./n2k-device-management.md) for details.

- **Source Priority** _(admin only)_ — Configure which source the server prefers when multiple sources provide the same data path, on a per-path basis. See [Source Priority](./source-priority.md) for details.

- **Preferences** — Configure automatic unit conversions (e.g. Kelvin to Celsius, m/s to knots) for the admin UI and WebSocket subscribers, and where each GNSS antenna is mounted, with the optional correction of `navigation.position` to the vessel reference point. See [GNSS Antenna Positions](./gnss-antenna-positions.md) for details.

- **Data Fiddler** _(admin only)_ — Manually set Signal K path values for testing.

- **Data Connections** _(admin only)_ — Configure data connections (NMEA 2000, NMEA 0183, etc.). See the [Set up data connections](#set-up-data-connections) section above.

## Install Plugins and Webapps

Signal K server functionality can be extended through the use of plugins and webapps.

Plugins typically extend data acquisition, data processing or enable operations (i.e. protocol conversion, etc).

Webapps provide a user interface to view / interact with data or perform operations enabling full featured solutions such as a Chartplotter.

To install, update or remove plugins and webapps select _Appstore_ from the menu.

Select:

- `Installed` to view a list of plugins and webapps currently installed.

- `Updates` to view a list of plugins and webapps that have updates available.

- `Available` to view a list of available plugins and webapps that can be filtered by categry.

The entries displayed with a blue icon are webapps, those with a green icon are plugins and those with both blue and green icons are plugins with a webapp providing a user interface.

_Note: An internet connection is required for Signal K Server to list, install and update AppStore listings._

To install, click the `download` icon on the right hand side of the entry.

To view a list of Plugins and Webapps directly from the NPM registry select the links below.

- [Plugins](https://www.npmjs.com/search?q=keywords%3Asignalk-node-server-plugin)
- [Webapps](https://www.npmjs.com/search?q=keywords:signalk-webapp)

**_Note: A restart of the Signal K server is required after plugins or webapps have been installed or updated._**

Click the _Restart_ button at the top right of the screen to restart the server.

After the server has restarted, the installed plugin(s) can be configued by selecting _Server -> Plugin Config_ menu entry.

## The Webapps page

Installed webapps are launched from the _Webapps_ page of the Admin UI.

The sort selector at the top right of the list offers three orders:

- `A-Z` — alphabetical, by display name.

- `Custom order` — arrange the webapps yourself by dragging the grip handle at the top right of each card (works with mouse and touch). Newly installed webapps are appended at the end of your order.

- `Last used` — most recently launched webapps first, followed by the webapps you have not launched yet in alphabetical order.

The last selected order becomes your standard view and is restored on your next visit. It is remembered per browser; on servers with security enabled it is additionally stored per user, so it follows your login across devices.

Each card has an **Open in a new tab** switch, off unless you turn it on. With it on, that webapp's link on this page opens beside the Admin UI instead of replacing it. The choice is remembered the same way as the sort order, and it does not change how the webapp is opened from anywhere else.

## Trouble shooting and the Server Log

If things are not working as expected after installing a plugin or webapp, select _Server -> Server Log_ to view the server's log. If the errors logged there are not providing the information required, you can enable debugging for individual components and plugins by toggling the switch to activate them.

Enabling the `Remember debug setting` ensure your selections are remebered after a server restart.

## Landing page

When you access the Signal K server on a web browser you will be redirected to the Admin webapp as the default `landing page`. You can replace this default with your choice by adding the property `landingPage` in your `settings.json`. For example you can redirect the user to Kip or Freeboard.

## Add your Logo

You can change the logo image displayed at the top left of the Admin UI screen.
To do this, add an SVG file named `logo.svg` in the settings directory _(default: $HOME/.signalk/)_.
