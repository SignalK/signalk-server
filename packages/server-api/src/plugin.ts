import { IRouter, RequestHandler } from 'express'
import { ServerAPI } from './serverapi'

/**
 * A plugin constructor is the interface that all plugins must export.
 * It is called by the server when the server is starting up.
 *  @category Server API
 */
export type PluginConstructor = (app: ServerAPI) => Plugin

/**
 * Plugins are components that extend functionality of the server and can be installed via the Signal K AppStore.
 *
 * A plugin can:
 * - Interact with the {@link ServerAPI}, including the full data model.
 * - Provide a [webapp interface](../../../docs/develop/webapps.md).
 * - Provide access to resources such as `route,` `waypoint`,`POI`, or `charts` via the _[Resources API](../../../docs/develop/rest-api/resources_api.md)_ by operating as a _[Resources Provider Plugin](../../../docs/develop/plugins/resource_provider_plugins.md)_.
 * - Perform common autopilot operations by acting as an [Autopilot Provider Plugin](../../../docs/develop/plugins/autopilot_provider_plugins.md)
 * - Perform course calculations by integrating with the [Course API](../../../docs/develop/rest-api/course_api.md).
 * - process requests
 *
 * > [!WARNING]
 * > Typing is incomplete. If you find a missing or inaccurate type, please [report it](https://github.com/SignalK/signalk-server/issues/1917).
 *
 * @example
 *
 * Signal K server plugins are NodeJs `javascript` or `typescript` projects that return an object that implements this interface.
 *
 * ```typescript
 * import { Plugin, ServerAPI } from '@signalk/server-api';
 *
 * module.exports = (app: ServerAPI): Plugin => {
 *   const plugin: Plugin = {
 *     id: 'my-signalk-plugin',
 *     name: 'My Great Plugin',
 *     start: (settings, restartPlugin) => {
 *       // start up code goes here.
 *     },
 *     stop: () => {
 *       // shutdown code goes here.
 *     },
 *     schema: () => {
 *       properties: {
 *         // plugin configuration goes here
 *       }
 *     }
 *   };
 *
 *   return plugin;
 * }
 * ```
 * @category Server API
 * @see [Developing Server Plugins](../../../docs/develop/plugins/README.md)
 */
/**
 * Why the server stops a plugin, passed to {@link Plugin.stop}:
 *
 * - `disable` — the plugin was disabled in the admin UI, or is stopped for no more specific reason
 * - `restart` — the plugin is restarted with new configuration, from the admin UI or its own `restart` callback;
 *   {@link Plugin.start} follows
 * - `shutdown` — the server is stopping
 *
 * @category Lifecycle
 */
export type PluginStopReason = 'disable' | 'restart' | 'shutdown'

export interface Plugin {
  /**
   * Used to identify the plugin in the server, for example
   * when storing the plugin's configuration and in http endpoints.
   *
   * @category Identification
   */
  id: string

  /**
   * Human oriented name for the plugin. This is used in the server's plugin configuration UI.
   * @category Identification
   */
  name: string

  description?: string

  /**
   * This function is called to start the plugin.
   *
   * It is called:
   * - during server startup for enabled plugins (by configuration or by default)
   * - when a plugin is enabled in the admin UI
   * - after {@link stop} when the configuration of an enabled plugin has been updated in the admin UI
   *
   * @category Lifecycle
   *
   * @param config - the configuration data entered via the Plugin Config screen
   * @param restart - a function that can be called by the plugin to restart itself
   */
  start(config: object, restart: (newConfiguration: object) => void): void

  /**
   * This function is called when the plugin is disabled, after configuration changes and when the server stops. Use
   * this function to "clean up" the resources consumed by the plugin i.e. unsubscribe from streams, stop timers / loops
   * and close devices. If there are asynchronous operations in your plugin's stop implementation you should return a
   * Promise that resolves when stopping is complete.
   *
   * `options.reason` says why the plugin is stopped, for a plugin whose cleanup depends on it: one that manages an
   * external service may want to keep it running across a server restart but shut it down when the plugin is
   * disabled. See {@link PluginStopReason}.
   *
   * @category Lifecycle
   */
  stop(options?: { reason: PluginStopReason }): void | Promise<void>

  /**
   * @category Configuration
   */
  enabledByDefault?: boolean

  /**
   * A [JSON Schema](http://json-schema.org/) object describing the structure of the configuration data.
   *
   * This is used by the server to render the plugin's configuration screen in the Admin UI.
   * The configuration data is stored by the server in `$SIGNALK_NODE_CONFIG_DIR/plugin-config-data/<plugin-name>.json`. _(Default value of `SIGNALK_NODE_CONFIG_DIR` is `$HOME/.signalk`.)_
   *
   * @example
   * ```javascript
   *   plugin.schema = {
   *     type: 'object',
   *     required: ['some_string', 'some_other_number'],
   *     properties: {
   *       some_string: {
   *         type: 'string',
   *         title: 'Some string that the plugin needs'
   *       },
   *       some_number: {
   *         type: 'number',
   *         title: 'Some number that the plugin needs',
   *         default: 60
   *       },
   *       some_other_number: {
   *         type: 'number',
   *         title: 'Some other number that the plugin needs',
   *         default: 5
   *       }
   *     }
   *   };
   * ```
   *
   * @category Configuration
   */
  schema: object | (() => object)

  /**
   * A [uiSchema object](https://github.com/mozilla-services/react-jsonschema-form#the-uischema-object) which is used to control how the user interface is rendered in the Admin UI.
   *
   * For more information, see [react-jsonschema-form-extras](https://github.com/RxNT/react-jsonschema-form-extras#collapsible-fields-collapsible)
   *
   * @example
   * Make all data in an object called 'myObject' collapsible:
   * ```javascript
   * uiSchema['myObject'] = {
   *   'ui:field': 'collapsible',
   *   collapse: {
   *     field: 'ObjectField',
   *     wrapClassName: 'panel-group'
   *   }
   * }
   * ```
   *
   * @category Configuration
   */
  uiSchema?: object | (() => object)

  /**
   * Plugins can implement this method to provide an API. Like {@link start} and {@link stop}, this function will be
   * called during plugin startup with an [Express](https://expressjs.com/) router as the parameter.
   *
   * The router will be mounted at `/plugins/<pluginId>` and you can use standard _Express_ _(`.get()` `.post()` `.use()`, etc)_ methods to add HTTP path handlers.
   *
   * The router comes from the server's own _Express_, currently Express 4, whichever `@types/express` the plugin is
   * typed with, so route paths and handlers behave as Express 4 defines them. Route paths that Express 4 and 5 both
   * read the same, such as plain paths, `:param` segments and `RegExp` routes whose capture groups are all numbered,
   * keep working when the server moves on. A named group can end up under another key in one of the versions.
   *
   * server-api depends on `@types/express` `^4.17.25 || ^5.0.0`. npm gives it the plugin's own copy only when that
   * version is inside this range; otherwise, and when the plugin declares none, a fresh install gives server-api the
   * newest version the range allows, the Express 5 types, in which a `req.params` value can be `string | string[]`.
   * Declare `"@types/express": "^4.17.25"` in `devDependencies` to type handlers as Express 4 runs them.
   *
   * Routes registered directly on the router require **admin** authentication.
   * To open a route up to `readwrite` or `readonly` users, register it through
   * {@link PluginRouter.access}:
   *
   * ```typescript
   * plugin.registerWithRouter = (router) => {
   *   router.access('readonly').get('/data/:id', handler)
   *   router.access('readwrite').post('/data', handler)
   *   router.delete('/data/:id', handler) // no access() call — admin only
   * }
   * ```
   *
   * > [!note]
   * > `GET /plugins/<pluginid>` and `POST /plugins/<pluginid>/configure` are reserved by server (see below).
   *
   * It should be noted that _Express_ does not have a public API for deregistering subrouters, so {@link stop} does not do anything to the router.
   *
   * If a plugin does provide an API, it is strongly recommended that it implement {@link getOpenApi} to document its
   * operation. Doing so promotes interoperability with other plugins / webapps by making it easy to find and use the
   * functionality built into plugins. It is also a means to avoid duplication, promote reuse and the possibility of
   * including them in the Signal K specification.
   *
   * @category Rest API
   *
   * @param router
   * @returns
   */
  registerWithRouter?(router: PluginRouter): void

  getOpenApi?: () => object

  statusMessage?: () => string | void

  signalKApiRoutes?(router: IRouter): IRouter
}

/**
 * Access level a plugin route can be opened up to. Routes registered
 * without an access level remain admin-only.
 *
 * @category Rest API
 */
export type RouteAccessLevel = 'readwrite' | 'readonly'

/**
 * Route registrar returned by {@link PluginRouter.access}. Routes
 * registered through it are reachable at the given access level;
 * supports Express-style parameterized paths (e.g. `/data/:sensorId`).
 *
 * @category Rest API
 */
export interface AccessScopedRouter {
  get(path: string, ...handlers: RequestHandler[]): AccessScopedRouter
  post(path: string, ...handlers: RequestHandler[]): AccessScopedRouter
  put(path: string, ...handlers: RequestHandler[]): AccessScopedRouter
  patch(path: string, ...handlers: RequestHandler[]): AccessScopedRouter
  delete(path: string, ...handlers: RequestHandler[]): AccessScopedRouter
}

/**
 * The router passed to {@link Plugin.registerWithRouter}: a standard
 * _Express_ router where routes registered directly require **admin**
 * authentication, plus {@link access} for opening individual routes up
 * to `readwrite` or `readonly` users:
 *
 * ```typescript
 * router.access('readonly').get('/data/:id', handler)
 * ```
 *
 * The reserved paths `/` and `/config` cannot be downgraded.
 *
 * @category Rest API
 */
export interface PluginRouter extends IRouter {
  access(level: RouteAccessLevel): AccessScopedRouter
}

/**
 * The access level recorded for a plugin route registered via
 * {@link PluginRouter.access}, as handed to the security strategy.
 *
 * @category Rest API
 */
export type RoutePermission = {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  permission: RouteAccessLevel
}
