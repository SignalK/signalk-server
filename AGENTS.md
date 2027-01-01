# Signal K Server

Signal K Server is the reference implementation of a [Signal K](https://signalk.org/) server. Signal K is a modern, open data format and API for marine data. The server aggregates data from various sources (NMEA 0183, NMEA 2000, I2C sensors, etc.), provides a real-time WebSocket API and REST API, and supports a plugin architecture for extensibility.

Key components:

- **Core server**: Express-based HTTP/WebSocket server (TypeScript)
- **Plugin system**: NPM-based plugins with configuration schemas
- **Admin UI**: React-based web interface (packages/server-admin-ui)
- **Provider patterns**: ResourceProvider, WeatherProvider, AutopilotProvider, HistoryProvider

## Code Quality Principles

### Scope and Complexity

Follow YAGNI, SOLID, DRY, and KISS principles. Avoid over-engineering. Only make changes that are directly requested or clearly necessary. Keep solutions simple and focused.

Do not add features, refactor code, or make "improvements" beyond what was asked. A bug fix does not need surrounding code cleaned up. A simple feature does not need extra configurability.

Do not add error handling, fallbacks, or validation for scenarios that cannot happen. Trust internal code and framework guarantees. Only validate at system boundaries (user input, external APIs).

### General Standards

- Write self-documenting code; comments explain "why", not "what" - no echo comments restating what the code already says
- Comments describe the code as it is now, not how it used to behave. Do not explain bugs being fixed, previous implementations, or what changed - that belongs in the commit message and PR description, not the source. Only add a comment when the new logic is non-obvious to a reader, and then state the reason or motivation for the current behavior - reference past behavior only when it is truly indispensable to understanding the present code
- Keep functions small and focused on a single responsibility
- Prefer composition over inheritance
- Handle errors explicitly at system boundaries
- No magic numbers; use named constants
- Documentation describes current state, not development history - avoid changelog-style language that will become stale

### Type Safety

- **All new code must be written in TypeScript**, not JavaScript
- When converting JavaScript to TypeScript use pre-existing types when possible instead of creating new local types
- Use strict type checking; avoid `any` or equivalent escape hatches
- Validate external inputs at system boundaries
- Prefer immutable data structures where practical

### Testing

- All new code requires tests
- Test behavior, not implementation details
- Unit tests for business logic; integration tests for boundaries
- Aim for meaningful coverage, not arbitrary percentages

## v2 API Conventions

The v2 APIs (`src/api/<name>/`) follow the provider pattern (Course, Autopilot, Weather, Radar, Notifications, BLE). This section describes the direction for them, not where every API is today: some still have hand-written interfaces, data shapes inlined in their OpenAPI documents or unvalidated input. New APIs follow these conventions, and changes move existing ones towards them.

### TypeBox as the single source of truth

- Define every request/response data shape as a **TypeBox schema** in `packages/server-api/src/typebox/<name>-schemas.ts`, each with a unique `$id`. These schemas — not hand-written interfaces or hand-written OpenAPI — are the source of truth.
- Derive the TypeScript types plugins program against from the schemas with `Static<typeof XSchema>`. Do not hand-maintain a parallel `interface` that duplicates a schema; the two will drift. Only types TypeBox cannot express (anything with methods — `XApi`, `XProvider`, connection handles) are hand-written interfaces. TypeDoc shows each `Static<typeof XSchema>` type with its fields and takes their descriptions, units, ranges, defaults and examples from the schema (`docs/typedoc/src/typebox-plugin.mts`, reading the schemas `packages/server-api/src/typebox/index.ts` exports), so describe data in the schema, where OpenAPI picks it up too. JSDoc still works everywhere else, and a JSDoc comment on a `Static<>` type takes precedence over the schema's description.
- Create the OpenAPI `components.schemas` at runtime from the schemas via `typeboxToOpenApiSchemas()` (`src/api/openApiSchemas.ts`) and reference them from paths with `$ref: '#/components/schemas/<id>'`. Do not inline data shapes into the OpenAPI doc.
- Validate request input against the schemas with `Value.Check` / `Value.Errors` (from `@sinclair/typebox/value`) — bodies **and** path/query parameters. See `src/api/ble/index.ts`.

### Touching an API that is not there yet

When a change touches an API that does not follow these conventions yet, first move the part you touch towards them in a commit of its own (schemas, types derived from them, OpenAPI shapes from them, input validation) that changes no behaviour, then make the change itself in a separate commit. Validation added in that first commit accepts every input the API accepts today; validation that rejects such input is a behaviour change and goes into the second commit. Keep that refactor to the part the change needs.

### Keep documentation surfaces in sync

For one API, its shape is described in several places. When you change an API's shape or its endpoints, update each hand-written surface. In an API that follows the conventions above, the data shapes follow the schemas by themselves; OpenAPI paths, parameters and operations, and AsyncAPI channels, stay hand-written:

| Surface                                                                                           | Source                                                                                | Drift                                         |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | --------------------------------------------- |
| TypeBox schema (`packages/server-api/src/typebox/<name>-schemas.ts`)                              | authored                                                                              | — (the source)                                |
| OpenAPI (`src/api/<name>/openApi.ts`, served at `/doc/openapi/`)                                  | data shapes use TypeBox schema objects; paths, parameters and operations are authored | low for shapes; **update operations by hand** |
| AsyncAPI for WebSocket channels (`src/api/<name>/asyncApi.ts`, served under `/skServer/asyncapi`) | data shapes reference TypeBox schemas; channels and their references are authored     | low for shapes; **update channels by hand**   |
| TypeDoc types (served at `/documentation/`)                                                       | generated from `Static<>` types + schema descriptions                                 | —                                             |
| **Narrative markdown** (`docs/develop/rest-api/<name>_api.md`)                                    | **authored**                                                                          | **high — update it by hand**                  |

- Register each API's OpenAPI record in `src/api/swagger.ts` (`apiDocs`) and each AsyncAPI doc in the `asyncApiDocs` map.
- `/admin/#/documentation/paths` is the live **Path Reference** (driven by the metadata registry), not the OpenAPI spec — an API-shape change does not flow through it.
- **Avoid hard-coded values in markdown** (timeouts, limits) that will fall out of sync as the code changes; describe behaviour, not specific numbers.

### TypeDoc treats warnings as errors

`typedoc.json` sets `treatWarningsAsErrors: true`, so `npm run build:docs` (part of `build:all`) fails on any warning. The common trap: a documented type that references a symbol TypeDoc cannot reach (e.g. a `Static<typeof XSchema>` whose schema module is not exported from `packages/server-api/src/index.ts`) emits "referenced but not included in the documentation". Make the referenced schema reachable from the documented entry point (the typebox schemas are exported via `export * as typebox`). Run `npm run build:docs` before pushing.

## Performance

Signal K Server runs on Raspberry Pi 3-5 hardware, often on battery power. CPU cycles cost watts. Treat the delta ingestion and fanout path as allocation-sensitive.

### Hot paths

Assume 100+ deltas/sec, 20+ WebSocket clients:

- `src/streambundle.ts` `pushDelta` / `push` — per value
- `src/subscriptionmanager.ts` subscriber callbacks — per delta per client
- `src/interfaces/ws.ts` `onChange`, `data` handler — per client, per message
- `src/BackpressureManager.ts` `send` — per delta per client
- `src/deltacache.ts` `onValue` — per delta
- `src/interfaces/rest.js` tree traversal — per HTTP request

### Rules

- **Guard `debug()` arguments.** `debug('x=' + JSON.stringify(obj))` evaluates eagerly even when disabled. Wrap with `debug.enabled &&` (see `src/interfaces/tcp.ts`).
- **Build objects in their final shape.** On hot paths, write all properties in a single object literal with consistent key order (V8 hidden class / shape optimization). Do not build up objects incrementally via spread or `Object.assign`.
- **Minimize allocations on the per-delta path.** Hoist constants, `Set`s, and closures to module scope. Do not `reduce` into a new array when nothing was removed. Prefer `for...of` over `.forEach`.
- **Use `structuredClone`**, not `JSON.parse(JSON.stringify(...))`, for deep cloning.
- **Prefer `Set` over `Array.includes`** for repeated membership checks.
- **Avoid lodash on hot paths.** `_.get`/`_.set` re-parse path strings; use `obj?.a?.b`. `_.isUndefined(x)` is just `x === undefined`.

## Git Commit Conventions

Use conventional format: `<type>(<scope>): <subject>` where type = feat|fix|docs|style|refactor|test|chore|perf. Subject: 50 chars max, imperative mood ("add" not "added"), no period. For small changes: one-line commit only. For complex changes: add body explaining what/why (72-char lines) and reference issues.

Keep commits small and atomic - one logical change per commit. Split unrelated changes into separate commits. The commit history tells a story; each commit should be a meaningful, self-contained step.

**MANDATORY:** Always rebase and clean up commit history before creating a PR or pushing changes. Amend fixes and corrections to the relevant existing commit instead of creating chains of "fix typo" or "oops" commits. The final history should contain only intentional, complete commits - no work-in-progress artifacts.

## Pull Request Guidelines

Before opening a PR:

- Branch from latest `master`
- Run `npm run format` and `npm test` - all checks must pass
- Rebase and clean up commit history (squash intermediate commits)
- Self-review your changes
- **NEVER change version numbers** - maintainers will update versions when publishing releases

PR titles are used to generate release notes. Make them **descriptive, informative, and easy to understand**. Ask yourself: "If someone only read the title, would they understand what this PR does?"

PR descriptions must be **succinct and straight to the point**. Explain the motivation (why) and summarize the solution approach (how), but not the mechanics (what) - the diff shows what changed. Do not pad descriptions with unnecessary detail, verbose explanations, or self-congratulatory comments. If there are breaking changes, mention them explicitly. If a PR description includes a test plan with checkboxes, **all items must be checked** before the PR is ready for review - remove or complete any unchecked items.

When referencing issues, use `closes`, `fixes`, or `resolves` followed by the issue number (e.g., "closes #18", "fixes #21 and resolves #23").

**MANDATORY:** One logical change per PR. Refactoring and behavior changes belong in separate PRs or at the minimum as separate commits. If changes address unrelated topics that would result in separate changelog entries, they should be separate PRs. Even if you have made multiple unrelated changes together locally, split them into separate PRs.

A logical change is a complete feature or fix, not the smallest possible diff. Changes that work toward the same goal or touch the same functionality (for example, several fixes and improvements to how the server shuts down) belong in a single PR as separate atomic commits, not in a series of separate PRs. Split PRs by topic, not by individual step.

**AI tools must proactively enforce PR scope.** If a user requests changes unrelated to the current PR topic, do not silently include them. Instead, suggest creating a separate PR for the unrelated work. Similarly, when rebasing or cleaning up commit history, if you detect commits that address different topics, suggest splitting them into separate PRs before proceeding.

When updating a branch with upstream changes, **always use rebase, never merge commits**:

```shell
git fetch origin
git rebase origin/master
```
