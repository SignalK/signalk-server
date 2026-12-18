---
title: API Conventions
---

# Signal K REST API Conventions

## Overview

This document outlines the conventions used when defining Signal K REST APIs.

- Managing Configuration
- Multiple Devices
- Multiple Providers
- Schemas and Documentation

---

### Managing Configuration

APIs that provide configuration operations should provide operations under the `_config` path parameter.

_Example: Set **apiOnly** mode in Course API_

```shell
HTTP POST "/signalk/v2/api/vessels/self/course/_config/apiOnly"
```

_Example: Clear **apiOnly** mode in Course API_

```shell
HTTP DELETE "/signalk/v2/api/vessels/self/course/_config/apiOnly"
```

---

### Multiple Devices

When an API supports the installation of multiple devices _(e.g. autopilots, radars, etc)_ it can designate one device to receive commands if a specific device / provider is not targeted.

This done by using the `_default` parameter in the request path in place of the device identifier.

_Example: Engage the default autopilot_

```shell
HTTP POST "/signalk/v2/api/vessels/self/steering/autopilots/_default/engage"
```

_Example: Engage a specific autopilot_

```shell
HTTP POST "/signalk/v2/api/vessels/self/steering/autopilots/raymarine-n2k/engage"
```

_Example: Retrieve the status of the default autopilot_

```shell
HTTP GET "/signalk/v2/api/vessels/self/steering/autopilots/_default"
```

_Example: Retrieve the status of a specific autopilot_

```shell
HTTP GET "/signalk/v2/api/vessels/self/steering/autopilots/raymarine-n2k"
```

---

### Multiple Providers

Some APIs support the use of one or more _providers_ to provide:

- An aggregated set of data from varied sources _(e.g. resources)_
- The ability to interact with one or more services _(e.g. Weather providers)_

In these scenarios it is often required to perform operations to manage or target a provider.

Provider specific operations can use either the:

- `_providers` path parameter
- `provider` query parameter.

_Example: Retrieve the default provider servicing charts resources_

```shell
HTTP GET "/signalk/v2/api/resources/charts/_providers/_default"
```

_Example: Set the provider to handle creating new chart sources._

```shell
HTTP POST "/signalk/v2/api/resources/charts/_providers/_default/my-chart-plugin"
```

_Example: Create a new waypoint using the specified provider._

```shell
HTTP POST "/signalk/v2/api/resources/waypoints?provider=my-plugin-id"
```

---

### Schemas and Documentation

The direction for Signal K's APIs is that their data shapes are described by **TypeBox schemas**, as the single source of truth. Not every API is there yet: new APIs follow this, and changes to existing ones move them towards it. In an API that does, each request / response shape is defined once in `packages/server-api/src/typebox/<name>-schemas.ts` and reused everywhere else:

- The **OpenAPI** specifications (`src/api/<name>/openApi.ts`, browsable at `/doc/openapi/`) use data shapes from TypeBox schemas instead of manually created & updated literal descriptions, thus keeping OpenAPI and TypeBox in sync.
- The **AsyncAPI** specification for any WebSocket channels (`src/api/<name>/asyncApi.ts`) references the same schemas.
- Incoming request bodies and path / query parameters are **validated** against the schemas at runtime.
- The TypeScript types that plugins program against are derived from the schemas, so they cannot drift from what the server validates.

Where the OpenAPI and AsyncAPI specifications use the schema objects directly at runtime, their data shapes stay in step with the schemas automatically. What stays written by hand — and therefore what to update whenever an API changes — is the **OpenAPI paths, parameters and operations** in `src/api/<name>/openApi.ts`, the **AsyncAPI channels** and the references to them in `src/api/<name>/asyncApi.ts`, and the **narrative documentation** for the API under `docs/develop/rest-api/`. Keep it describing current behaviour, and avoid hard-coding values (timeouts, limits) that will fall out of sync as the implementation evolves.

---
