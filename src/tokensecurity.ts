/*
 * Copyright 2017 Scott Bender <scott@scottbender.net>
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0

 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { Request, Response, NextFunction, IRouter } from 'express'
import jwt, { SignOptions } from 'jsonwebtoken'
import _ from 'lodash'
import bcrypt from 'bcryptjs'
import {
  getSourceId,
  Delta,
  Update,
  hasValues,
  hasMeta,
  Context,
  Meta,
  Path,
  PathValue,
  RoutePermission
} from '@signalk/server-api'
import ms, { StringValue } from 'ms'
import cookieParser from 'cookie-parser'
import { createHash, randomBytes, randomInt } from 'crypto'

const APPSTORE_BROWSE_PATHS = /^\/(available|plugin|icon)(\/|$)/

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pathToRegexp: (path: string) => RegExp = require('path-to-regexp')
import { createDebug } from './debug'
import { type DeviceTracker as DeviceTrackerType } from './deviceTracker'
import { userAgentOf } from './userAgent'
import {
  createLoginRateLimiter,
  LOGIN_RATE_LIMIT_MESSAGE
} from './login-rate-limiter'
import {
  InvalidTokenError,
  SecurityConfig,
  User,
  Device,
  DeviceDashboard,
  UserData,
  UserDataUpdate,
  DeviceDataUpdate,
  LoginStatusResponse,
  saveSecurityConfig,
  queueSecurityConfigWrite,
  RequestStatusData,
  AccessRequestStatusCallback,
  ACL,
  PluginRoutePermission,
  SecurityStrategy,
  SkPrincipal,
  LoginResponse as SecurityLoginResponse,
  WSConnection as SecurityWSConnection,
  isOIDCUserIdentifier,
  parseDeviceInfo,
  INVALID_DEVICE_INFO_MESSAGE
} from './security'
// requestResponse is still CommonJS
/* eslint-disable @typescript-eslint/no-require-imports */
const {
  createRequest,
  updateRequest,
  completeRequest,
  findRequest,
  filterRequests
} = require('./requestResponse')
/* eslint-enable @typescript-eslint/no-require-imports */
import {
  parseOIDCConfig,
  registerOIDCRoutes,
  registerOIDCAdminRoutes,
  OIDCConfig,
  OIDCCryptoService,
  ExternalUserService,
  ExternalUser,
  ProviderUserLookup,
  PartialOIDCConfig,
  OIDCError,
  OIDC_DEFAULTS
} from './oidc'
import { SERVERROUTESPREFIX } from './constants'
import { ICallback } from './types'
import { ServerApp, SignalKMessageHub, WithConfig } from './app'
import { wildcardMatcher } from './wildcard'

const MAX_RATE_LIMIT_WINDOW_MS = 2 ** 31 - 1

const debug = createDebug('signalk-server:tokensecurity')

// Callers hand over a null path, an undefined source or a source object;
// stringify them the way RegExp.test always has, so an ACL keeps matching
// the same requests.
function aclPatternMatches(pattern: string, value: unknown): boolean {
  return wildcardMatcher(pattern)(String(value))
}

const CONFIG_PLUGINID = 'sk-simple-token-security-config'
const passwordSaltRounds = 10
const permissionDeniedMessage =
  "You do not have permission to view this resource, <a href='/admin/#/login'>Please Login</a>"

const skPrefix = '/signalk/v1'
const skAuthPrefix = `${skPrefix}/auth`

// Cookie to hold login info for webapps to use
const BROWSER_LOGININFO_COOKIE_NAME = 'skLoginInfo'

const LOGIN_FAILED_MESSAGE = 'Invalid username/password'
const VALID_PERMISSIONS = new Set(['readonly', 'readwrite', 'admin'])
// randomInt's largest range; rotations add 1 and stay exact in a double.
const FIRST_TOKEN_VERSION_LIMIT = 2 ** 47

const UNSAFE_IDENTIFIER_CHARS = /[/\\\0]/
const INVALID_IDENTIFIER_MESSAGE =
  'Identifier must not be "." or ".." or contain "/", "\\" or NUL'

// Usernames and device client ids name per-principal storage directories,
// so they must be usable as a single path segment.
function isSafeIdentifier(identifier: unknown): identifier is string {
  return (
    typeof identifier === 'string' &&
    identifier.length > 0 &&
    identifier !== '.' &&
    identifier !== '..' &&
    !UNSAFE_IDENTIFIER_CHARS.test(identifier)
  )
}

// Dummy hash for timing attack prevention - pre-generated bcrypt hash
const DUMMY_HASH = '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ012'

function isNever(expiration: string | undefined): boolean {
  return expiration?.toUpperCase() === 'NEVER'
}

/**
 * Express request with Signal K authentication properties
 */
interface SKRequest extends Request {
  skIsAuthenticated?: boolean
  skPrincipal?: Principal
  userLoggedIn?: boolean
  token?: string
  cookies: { [key: string]: string }
  query: { [key: string]: string }
}

/**
 * Principal representing an authenticated user or device
 */
type Principal = SkPrincipal

/**
 * The authentication state an Express request and a websocket connection both
 * carry. Checks that only need to know who the caller is take this rather than
 * one of the two concrete request types.
 */
interface AuthenticatedRequest {
  skIsAuthenticated?: boolean
  skPrincipal?: Principal
}

interface JWTPayload {
  id?: string
  device?: string
  ver?: number
  exp?: number
  iat?: number
  rememberMe?: boolean
}

type LoginResponse = SecurityLoginResponse

interface CookieOptions {
  sameSite?: 'strict' | 'lax' | 'none' | boolean
  secure?: boolean
  maxAge?: number
  httpOnly?: boolean
}

/**
 * Merged configuration options used at runtime
 */
interface TokenSecurityOptions {
  [key: string]: unknown
  allow_readonly: boolean
  expiration: string
  secretKey: string
  users: User[]
  devices: Device[]
  immutableConfig: boolean
  acls: ACL[]
  allowDeviceAccessRequests: boolean
  allowNewUserRegistration: boolean
  oidc?: SecurityConfig['oidc']
}

interface AccessRequest {
  requestId: string
  state: string
  accessIdentifier: string
  accessDescription: string
  accessPassword?: string
  permissions: string
  requestedPermissions: boolean
  clientRequest: {
    accessRequest: {
      clientId?: string
      userId?: string
      password?: string
      description?: string
      permissions?: string
      device?: unknown
    }
    requestedPermissions?: boolean
    userAgent?: string
  }
  ip: string
  token?: string
}

/**
 * Signal K app interface for token security.
 * Includes Express routing methods needed for middleware registration.
 */
interface TokenSecurityApp
  extends ServerApp, WithConfig, IRouter, SignalKMessageHub {}

/**
 * Extended security strategy with token-specific methods
 */
interface TokenSecurityStrategy extends SecurityStrategy {
  login: (name: string, password: string) => Promise<LoginResponse>
  supportsLogin: () => boolean
  getAuthRequiredString: () => string
  addAdminWriteMiddleware: (path: string) => void
  addWriteMiddleware: (path: string) => void
  anyACLs: () => boolean
  checkACL: (
    id: string,
    context: string,
    path: string,
    source: string,
    operation: string
  ) => boolean
  verifyWS: (spark: WSConnection) => void
  authorizeWS: (req: WSConnection) => void
  canAuthorizeWS: () => boolean
}

/**
 * WebSocket connection with auth properties
 */
type WSConnection = SecurityWSConnection

function tokenSecurityFactory(
  app: TokenSecurityApp,
  config: Partial<SecurityConfig>
): TokenSecurityStrategy {
  const strategy = {} as TokenSecurityStrategy

  const RESERVED_PLUGIN_PATHS = ['/', '/config']

  type PluginRoutePermissionEntry = {
    pluginId: string
    method: string
    regex: RegExp
    permission: PluginRoutePermission['permission']
  }

  const pluginRoutePermissions: PluginRoutePermissionEntry[] = []

  function toPermissionEntries(
    pluginId: string,
    permissions: PluginRoutePermission[]
  ): PluginRoutePermissionEntry[] {
    const entries: PluginRoutePermissionEntry[] = []
    for (const { method, path, permission } of permissions) {
      const normalizedPath = path.startsWith('/') ? path : `/${path}`
      if (
        RESERVED_PLUGIN_PATHS.includes(normalizedPath.replace(/\/$/, '') || '/')
      ) {
        continue
      }
      const fullPath = `/plugins/${pluginId}${normalizedPath}`
      entries.push({
        pluginId,
        method: method.toUpperCase(),
        regex: pathToRegexp(fullPath),
        permission
      })
    }
    return entries
  }

  // Express routing and pathToRegexp are case-insensitive, so this must be too
  function isReservedPluginPath(pluginId: string, requestPath: string) {
    const prefix = `/plugins/${pluginId}`.toLowerCase()
    const path = requestPath.toLowerCase()
    return (
      path.startsWith(prefix) &&
      RESERVED_PLUGIN_PATHS.includes(path.slice(prefix.length) || '/')
    )
  }

  strategy.registerPluginRoutePermissions = function (
    pluginId: string,
    permissions: RoutePermission[]
  ): void {
    pluginRoutePermissions.push(...toPermissionEntries(pluginId, permissions))
  }

  strategy.replacePluginRoutePermissions = function (
    pluginId: string,
    permissions: PluginRoutePermission[]
  ): void {
    // Built first, so a path that fails to compile leaves the old entries
    const entries = toPermissionEntries(pluginId, permissions)
    for (let i = pluginRoutePermissions.length - 1; i >= 0; i--) {
      if (pluginRoutePermissions[i].pluginId === pluginId) {
        pluginRoutePermissions.splice(i, 1)
      }
    }
    pluginRoutePermissions.push(...entries)
  }

  const { expiration = 'NEVER' } = config

  let {
    users = [],
    immutableConfig = false,
    allowDeviceAccessRequests = true,
    allowNewUserRegistration = true
  } = config

  const {
    allow_readonly = false,
    secretKey = process.env.SECRETKEY || randomBytes(256).toString('hex'),
    devices = [],
    acls = []
  } = config

  /**
   * Derive a domain-specific secret from the master key.
   * Used to provide isolated secrets for different subsystems
   * without exposing the JWT signing key.
   */
  function deriveSecret(domain: string): string {
    return createHash('sha256').update(secretKey).update(domain).digest('hex')
  }

  /**
   * Crypto service for OIDC state encryption.
   * Provides derived secret - tokensecurity knows nothing about OIDC internals.
   */
  const oidcCryptoService: OIDCCryptoService = {
    getStateEncryptionSecret: () => deriveSecret('signalk-oidc')
  }

  /**
   * User service for external authentication providers (OIDC, etc.).
   * Abstracts user storage so auth providers don't need to know about
   * the underlying storage mechanism (currently array, could be SQLite etc).
   */
  function saveOptions(): Promise<void> {
    return new Promise((resolve, reject) => {
      saveSecurityConfig(
        app as unknown as Parameters<typeof saveSecurityConfig>[0],
        options,
        (err: Error | null) => {
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        }
      )
    })
  }

  const externalUserService: ExternalUserService = {
    async findUserByProvider(
      lookup: ProviderUserLookup
    ): Promise<ExternalUser | null> {
      // Currently only OIDC is supported
      if (lookup.provider === 'oidc') {
        const { sub, issuer } = lookup.criteria
        const user = options.users.find(
          (u) => u.oidc?.sub === sub && u.oidc?.issuer === issuer
        )
        if (user) {
          return {
            username: user.username,
            type: user.type,
            providerData: user.oidc as Record<string, unknown> | undefined
          }
        }
      }
      return null
    },

    async findUserByUsername(username: string): Promise<ExternalUser | null> {
      const user = options.users.find((u) => u.username === username)
      if (user) {
        return {
          username: user.username,
          type: user.type,
          providerData: user.oidc as Record<string, unknown> | undefined
        }
      }
      return null
    },

    async createUser(externalUser: ExternalUser): Promise<void> {
      const newUser: User = {
        username: externalUser.username,
        type: externalUser.type
      }

      if (isOIDCUserIdentifier(externalUser.providerData?.oidc)) {
        newUser.oidc = externalUser.providerData.oidc
      }

      return queueSecurityConfigWrite(app, () => {
        options.users.push(newUser)
        return saveOptions()
      })
    },

    async updateUser(
      username: string,
      updates: { type?: string; providerData?: Record<string, unknown> }
    ): Promise<void> {
      return queueSecurityConfigWrite(app, () => {
        const user = options.users.find((u) => u.username === username)
        if (!user) {
          throw new Error(`User not found: ${username}`)
        }

        if (updates.type) {
          user.type = updates.type
        }

        if (isOIDCUserIdentifier(updates.providerData?.oidc)) {
          user.oidc = updates.providerData.oidc
        }

        return saveOptions()
      })
    }
  }

  if (process.env.ADMINUSER) {
    const adminUserParts = process.env.ADMINUSER.split(':')
    if (adminUserParts.length !== 2) {
      console.error(
        'ADMINUSER env parameters must be in username:password format'
      )
      process.exit(-1)
    }
    users = [
      {
        username: adminUserParts[0],
        type: 'admin',
        password: bcrypt.hashSync(
          adminUserParts[1],
          bcrypt.genSaltSync(passwordSaltRounds)
        )
      }
    ]
    immutableConfig = true
  }

  if (process.env.ALLOW_DEVICE_ACCESS_REQUESTS) {
    allowDeviceAccessRequests =
      process.env.ALLOW_DEVICE_ACCESS_REQUESTS === 'true'
  }

  if (process.env.ALLOW_NEW_USER_REGISTRATION) {
    allowNewUserRegistration =
      process.env.ALLOW_NEW_USER_REGISTRATION === 'true'
  }

  let options: TokenSecurityOptions = {
    allow_readonly,
    expiration,
    secretKey,
    users,
    devices,
    immutableConfig,
    acls,
    allowDeviceAccessRequests,
    allowNewUserRegistration,
    oidc: config.oidc // Include OIDC config from security.json
  }

  // so that enableSecurity gets the defaults to save
  _.merge(config, options)

  function getConfiguration(): TokenSecurityOptions {
    return options
  }
  strategy.getConfiguration = getConfiguration

  // Parse and cache OIDC configuration eagerly so that invalid config
  // is detected at startup rather than on first request (see #2594)
  let cachedOIDCConfig: OIDCConfig | null = null
  function parseAndCacheOIDCConfig(): void {
    try {
      cachedOIDCConfig = parseOIDCConfig(options)
    } catch (err) {
      if (err instanceof OIDCError) {
        console.error(`OIDC configuration error [${err.code}]: ${err.message}`)
        console.error(
          'OIDC will be disabled. Fix the configuration and restart.'
        )
      } else {
        console.error('Unexpected error parsing OIDC configuration:', err)
        console.error('OIDC will be disabled.')
      }
      cachedOIDCConfig = { ...OIDC_DEFAULTS, enabled: false } as OIDCConfig
    }
  }
  parseAndCacheOIDCConfig()

  function getOIDCConfig(): OIDCConfig {
    return cachedOIDCConfig!
  }

  function updateOIDCConfig(newOidcConfig: PartialOIDCConfig): void {
    options.oidc = newOidcConfig as SecurityConfig['oidc']
    parseAndCacheOIDCConfig()
  }
  strategy.updateOIDCConfig = updateOIDCConfig

  function getSessionCookieOptions(
    req: Request,
    rememberMe: boolean = false
  ): CookieOptions {
    const configuration = getConfiguration()
    const cookieOptions: CookieOptions = {
      sameSite: 'strict',
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https'
    }
    if (rememberMe) {
      const expValue = isNever(configuration.expiration)
        ? '10y'
        : configuration.expiration || '1h'
      cookieOptions.maxAge = ms(expValue as StringValue)
    }
    return cookieOptions
  }

  function setSessionCookie(
    res: Response,
    req: Request,
    token: string,
    username: string,
    sessionOptions: { rememberMe?: boolean } = {}
  ): void {
    const cookieOptions = getSessionCookieOptions(
      req,
      sessionOptions.rememberMe
    )
    // Auth cookie must be httpOnly for security
    const authCookieOptions = { ...cookieOptions, httpOnly: true }
    res.cookie('JAUTHENTICATION', token, authCookieOptions)
    // Login info cookie must NOT be httpOnly so JS can access it
    res.cookie(
      BROWSER_LOGININFO_COOKIE_NAME,
      JSON.stringify({ status: 'loggedIn', user: username }),
      cookieOptions
    )
  }

  function clearSessionCookie(res: Response): void {
    res.clearCookie('JAUTHENTICATION')
    res.clearCookie(BROWSER_LOGININFO_COOKIE_NAME)
  }

  function generateJWT(
    userId: string,
    tokenExpiration?: string,
    rememberMe?: boolean
  ): string {
    const configuration = getConfiguration()
    const theExpiration = tokenExpiration || configuration.expiration || '1h'
    const payload: JWTPayload = { id: userId }
    if (rememberMe) {
      payload.rememberMe = true
    }
    const jwtOptions: SignOptions = {}
    if (!isNever(theExpiration)) {
      jwtOptions.expiresIn = theExpiration as StringValue
    }
    return jwt.sign(payload, configuration.secretKey, jwtOptions)
  }

  function getIsEnabled(): boolean {
    // var options = getOptions();
    // return typeof options.enabled !== 'undefined' && options.enabled;
    return true
  }

  function assertConfigImmutability(): void {
    if (options.immutableConfig) {
      throw new Error('Configuration is immutable')
    }
  }

  function handlePermissionDenied(req: Request, res: Response): void {
    res.status(401)
    if (req.accepts('application/json') && !req.accepts('text/html')) {
      res.set('Content-Type', 'application/json')
      res.json({ error: 'Permission Denied' })
    } else {
      res.type('text/plain').send(permissionDeniedMessage)
    }
  }

  // Own properties only: a connection admitted without a token has neither,
  // and must not pick them up from a polluted prototype.
  function hasAdminAccess(req: Request | SecurityWSConnection): boolean {
    const skReq = req as AuthenticatedRequest
    return (
      Object.hasOwn(skReq, 'skIsAuthenticated') &&
      skReq.skIsAuthenticated === true &&
      Object.hasOwn(skReq, 'skPrincipal') &&
      skReq.skPrincipal !== undefined &&
      skReq.skPrincipal.permissions === 'admin'
    )
  }
  strategy.hasAdminAccess = hasAdminAccess

  function writeAuthenticationMiddleware(): (
    req: Request,
    res: Response,
    next: NextFunction
  ) => void {
    return function (req: Request, res: Response, next: NextFunction): void {
      const skReq = req as SKRequest
      if (!getIsEnabled()) {
        return next()
      }

      debug('skIsAuthenticated: ' + skReq.skIsAuthenticated)
      if (skReq.skIsAuthenticated) {
        if (
          skReq.skPrincipal?.permissions === 'admin' ||
          skReq.skPrincipal?.permissions === 'readwrite'
        ) {
          return next()
        }
      }
      handlePermissionDenied(req, res)
    }
  }

  function adminAuthenticationMiddleware(
    redirect: boolean
  ): (req: Request, res: Response, next: NextFunction) => void {
    return function (req: Request, res: Response, next: NextFunction): void {
      const skReq = req as SKRequest
      if (!getIsEnabled()) {
        return next()
      }

      if (hasAdminAccess(req)) {
        return next()
      }

      if (skReq.skIsAuthenticated && skReq.skPrincipal) {
        if (skReq.skPrincipal.identifier === 'AUTO' && redirect) {
          res.redirect('/admin/#/login')
        } else {
          handlePermissionDenied(req, res)
        }
      } else if (redirect) {
        res.redirect('/admin/#/login')
      } else {
        handlePermissionDenied(req, res)
      }
    }
  }

  function pluginAuthenticationMiddleware(): (
    req: Request,
    res: Response,
    next: NextFunction
  ) => void {
    const adminMw = adminAuthenticationMiddleware(false)
    const writeMw = writeAuthenticationMiddleware()
    return function (req: Request, res: Response, next: NextFunction): void {
      if (!getIsEnabled()) {
        return next()
      }

      const requestPath =
        req.baseUrl.replace(new RegExp(`^${SERVERROUTESPREFIX}`), '') +
        req.path.replace(/\/$/, '')

      const match = pluginRoutePermissions.find(
        (entry) => entry.method === req.method && entry.regex.test(requestPath)
      )

      // A declared pattern such as /:name also matches the server's own
      // routes for the plugin, which stay admin-only.
      if (match && !isReservedPluginPath(match.pluginId, requestPath)) {
        if (match.permission === 'readonly') {
          const skReq = req as SKRequest
          if (skReq.skIsAuthenticated) {
            return next()
          }
          return handlePermissionDenied(req, res)
        }
        if (match.permission === 'readwrite') {
          return writeMw(req, res, next)
        }
      }

      return adminMw(req, res, next)
    }
  }

  function setupApp(): void {
    const rawHttpRateLimits = process.env.HTTP_RATE_LIMITS
    const parsedParts =
      typeof rawHttpRateLimits === 'string'
        ? rawHttpRateLimits
            .split(/[\s,]+/)
            .map((p) => p.trim())
            .filter(Boolean)
        : []

    let loginWindowMs = 10 * 60 * 1000
    let loginMax = 100
    for (const part of parsedParts) {
      const eqIndex = part.indexOf('=')
      if (eqIndex === -1) {
        continue
      }

      const key = part.slice(0, eqIndex).trim().toLowerCase()
      const value = part.slice(eqIndex + 1).trim()
      const parsed = Number(value)
      if (!Number.isSafeInteger(parsed) || parsed <= 0) continue
      if (
        (key === 'windowms' || key === 'window') &&
        parsed > MAX_RATE_LIMIT_WINDOW_MS
      )
        continue

      if ((key === 'windowms' || key === 'window') && Number.isFinite(parsed)) {
        loginWindowMs = parsed
      } else if (
        (key === 'login' || key === 'loginmax') &&
        Number.isFinite(parsed)
      ) {
        loginMax = parsed
      }
    }

    const loginRateLimiter = createLoginRateLimiter(loginWindowMs, loginMax)
    strategy.loginRateLimiter = loginRateLimiter

    const loginLimiter = (req: Request, res: Response, next: NextFunction) => {
      const { allowed, retryAfterMs } = loginRateLimiter.check(req.ip ?? '')
      if (!allowed) {
        res.set('Retry-After', String(Math.ceil(retryAfterMs / 1000)))
        res.status(429).json({ message: LOGIN_RATE_LIMIT_MESSAGE })
        return
      }
      next()
    }

    app.use(cookieParser())

    function getSafeDestination(destination: unknown): string {
      if (typeof destination !== 'string') {
        return '/'
      }
      const dest = destination.trim()
      // Allow only relative redirects. Reject protocol-relative URLs (//evil.com).
      if (!dest.startsWith('/') || dest.startsWith('//')) {
        return '/'
      }
      return dest
    }

    app.post(
      ['/login', `${skAuthPrefix}/login`],
      loginLimiter,
      (req: Request, res: Response) => {
        const name = req.body.username
        const password = req.body.password
        const remember = req.body.rememberMe

        login(name, password, remember)
          .then((reply) => {
            const wantsJson = req.is('application/json')

            if (reply.statusCode === 200 && reply.token && reply.user) {
              setSessionCookie(res, req, reply.token, reply.user, {
                rememberMe: remember
              })

              if (wantsJson) {
                res.json({
                  timeToLive: reply.timeToLive,
                  token: reply.token
                })
              } else {
                res.redirect(getSafeDestination(req.body.destination))
              }
            } else {
              if (wantsJson) {
                res.status(reply.statusCode).send(reply)
              } else {
                res.status(reply.statusCode).send(reply.message)
              }
            }
          })
          .catch((err) => {
            console.log(err)
            res.status(502).send('Login Failure')
          })
      }
    )

    app.use('/', http_authorize(false, true)) //semicolon required
    ;[
      '/apps',
      '/appstore',
      '/plugins',
      '/restart',
      '/runDiscovery',
      '/security',
      '/vessel',
      '/providers',
      '/settings',
      '/webapps',
      '/availablePaths',
      '/hasAnalyzer',
      '/inputTest',
      '/nodeInfo',
      '/debugKeys',
      '/paths'
    ].forEach((p) =>
      app.use(`${SERVERROUTESPREFIX}${p}`, http_authorize(false))
    )

    app.put(
      ['/logout', `${skAuthPrefix}/logout`],
      function (req: Request, res: Response) {
        clearSessionCookie(res)
        res.json('Logout OK')
      }
    )

    // Register OIDC authentication routes
    registerOIDCRoutes(app, {
      getOIDCConfig,
      setSessionCookie,
      clearSessionCookie,
      generateJWT,
      cryptoService: oidcCryptoService,
      userService: externalUserService
    })

    // Register OIDC admin routes (GET/PUT /security/oidc, POST /security/oidc/test)
    registerOIDCAdminRoutes(app, {
      allowConfigure: (req: Request) => strategy.allowConfigure(req),
      getSecurityConfig: () => options,
      // The OIDC section joins the config in force at its turn, which may
      // hold device records saved since the route read it.
      saveSecurityConfig: (securityConfig, callback) => {
        queueSecurityConfigWrite(
          app,
          () =>
            new Promise<void>((resolve) => {
              saveSecurityConfig(
                app as unknown as Parameters<typeof saveSecurityConfig>[0],
                { ...options, oidc: securityConfig.oidc },
                (err: Error | null) => {
                  callback(err)
                  resolve()
                }
              )
            })
        ).catch(callback)
      },
      updateOIDCConfig
    })
    ;[
      '/restart',
      '/runDiscovery',
      '/security',
      '/settings',
      '/backup',
      '/restore',
      '/providers',
      '/serialports'
    ].forEach((p) =>
      app.use(`${SERVERROUTESPREFIX}${p}`, adminAuthenticationMiddleware(false))
    )

    // Browsing the store is open to read-only users; every other appstore
    // route, including any added later, stays with the admin.
    const appstoreAdmin = adminAuthenticationMiddleware(false)
    app.use(
      `${SERVERROUTESPREFIX}/appstore`,
      (req: Request, res: Response, next: NextFunction) => {
        if (req.method === 'GET' && APPSTORE_BROWSE_PATHS.test(req.path)) {
          next()
        } else {
          appstoreAdmin(req, res, next)
        }
      }
    )

    app.use('/plugins', http_authorize(false))
    app.use(`${SERVERROUTESPREFIX}/plugins`, pluginAuthenticationMiddleware())
    app.use('/plugins', pluginAuthenticationMiddleware())

    //TODO remove after grace period
    app.use('/loginStatus', http_authorize(false, true))
    app.use(`${SERVERROUTESPREFIX}/loginStatus`, http_authorize(false, true))

    const no_redir = http_authorize(false)
    app.use(
      '/signalk/v1/api/*',
      function (req: Request, res: Response, next: NextFunction) {
        no_redir(req, res, next)
      }
    )
    app.use(
      '/signalk/v1/snapshot/*',
      function (req: Request, res: Response, next: NextFunction) {
        no_redir(req, res, next)
      }
    )
    app.use(
      '/signalk/v2/api/*',
      function (req: Request, res: Response, next: NextFunction) {
        no_redir(req, res, next)
      }
    )
    app.put('/signalk/v1/*', writeAuthenticationMiddleware())
    app.put('/signalk/v2/*', writeAuthenticationMiddleware())
    app.post('/signalk/v2/*', writeAuthenticationMiddleware())
    app.delete('/signalk/v2/*', writeAuthenticationMiddleware())
  }

  function login(
    name: string,
    password: string,
    rememberMe?: boolean
  ): Promise<LoginResponse> {
    return new Promise((resolve, reject) => {
      debug('handing login for user: ' + name)

      // Validate input to prevent crashes on malformed requests
      if (typeof name !== 'string' || typeof password !== 'string') {
        // Still run bcrypt to prevent timing attacks on input validation
        bcrypt.compare('dummy', DUMMY_HASH, () => {
          resolve({ statusCode: 401, message: LOGIN_FAILED_MESSAGE })
        })
        return
      }

      // Trim to match the stored username, which addUser trims on
      // registration, so a stray space typed into the login box still logs in.
      const trimmedName = name.trim()
      const configuration = getConfiguration()
      const user = configuration.users.find(
        (aUser) => aUser.username === trimmedName
      )

      // Always run bcrypt.compare to prevent timing attacks that reveal
      // whether a username exists. Use a dummy hash if user not found.
      const hashToCompare = user && user.password ? user.password : DUMMY_HASH

      bcrypt.compare(
        password,
        hashToCompare,
        (err: Error | null, matches: boolean) => {
          if (err) {
            reject(err)
          } else if (matches === true && user && user.password) {
            // Only succeed if user exists AND password matched real hash
            const payload: JWTPayload = { id: user.username }
            if (rememberMe) {
              payload.rememberMe = true
            }
            const theExpiration = configuration.expiration || '1h'
            const jwtOptions: SignOptions = {}
            if (!isNever(theExpiration)) {
              jwtOptions.expiresIn = theExpiration as StringValue
            }
            debug.enabled &&
              debug(`jwt expiration:${JSON.stringify(jwtOptions)}`)
            try {
              const token = jwt.sign(
                payload,
                configuration.secretKey,
                jwtOptions
              )
              const timeToLive = !isNever(theExpiration)
                ? Math.floor(ms(theExpiration as StringValue) / 1000)
                : null
              resolve({
                statusCode: 200,
                token,
                user: user.username,
                timeToLive
              })
            } catch (signErr) {
              resolve({
                statusCode: 500,
                message: 'Unable to sign token: ' + (signErr as Error).message
              })
            }
          } else {
            debug('password did not match')
            resolve({ statusCode: 401, message: LOGIN_FAILED_MESSAGE })
          }
        }
      )
    })
  }

  strategy.validateConfiguration = (newConfiguration: {
    expiration?: string
  }): void => {
    const configuration = getConfiguration()
    const theExpiration = newConfiguration.expiration || '1h'
    if (!isNever(theExpiration)) {
      jwt.sign({ dummy: 'payload' }, configuration.secretKey, {
        expiresIn: theExpiration as StringValue
      })
    }
  }

  strategy.getAuthRequiredString = (): string => {
    return strategy.allowReadOnly() ? 'forwrite' : 'always'
  }

  strategy.supportsLogin = (): boolean => true
  strategy.login = login

  strategy.addAdminMiddleware = function (aPath: string): void {
    app.use(aPath, http_authorize(false))
    app.use(aPath, adminAuthenticationMiddleware(false))
  }

  strategy.addAdminWriteMiddleware = function (aPath: string): void {
    app.use(aPath, http_authorize(false))
    app.put(aPath, adminAuthenticationMiddleware(false))
    app.post(aPath, adminAuthenticationMiddleware(false))
    app.delete(aPath, adminAuthenticationMiddleware(false))
  }

  strategy.addWriteMiddleware = function (aPath: string): void {
    app.use(aPath, http_authorize(false))
    app.put(aPath, writeAuthenticationMiddleware())
    app.post(aPath, writeAuthenticationMiddleware())
  }

  strategy.generateToken = function (
    req: Request,
    res: Response,
    next: NextFunction,
    id: string,
    theExpiration: string
  ): void {
    const configuration = getConfiguration()
    const payload: JWTPayload = { id: id }
    const token = jwt.sign(payload, configuration.secretKey, {
      expiresIn: theExpiration as StringValue
    })
    res.type('text/plain').send(token)
  }

  strategy.allowReadOnly = function (): boolean {
    const configuration = getConfiguration()
    return configuration.allow_readonly
  }

  strategy.allowRestart = function (req: Request): boolean {
    return hasAdminAccess(req)
  }

  strategy.allowConfigure = function (req: Request): boolean {
    return hasAdminAccess(req)
  }

  strategy.getLoginStatus = function (req: Request): LoginStatusResponse {
    const skReq = req as SKRequest
    const configuration = getConfiguration()
    const result: LoginStatusResponse & {
      noUsers?: boolean
      oidcEnabled?: boolean
      oidcAutoLogin?: boolean
      oidcLoginUrl?: string
      oidcProviderName?: string
    } = {
      status: skReq.skIsAuthenticated ? 'loggedIn' : 'notLoggedIn',
      readOnlyAccess: configuration.allow_readonly,
      authenticationRequired: true,
      allowNewUserRegistration: configuration.allowNewUserRegistration,
      allowDeviceAccessRequests: configuration.allowDeviceAccessRequests
    }
    if (skReq.skIsAuthenticated && skReq.skPrincipal) {
      result.userLevel = skReq.skPrincipal.permissions
      result.username = skReq.skPrincipal.identifier

      const device =
        skReq.skPrincipal.principalType === 'device'
          ? options.devices?.find(
              (d) => d.clientId === skReq.skPrincipal!.identifier
            )
          : undefined
      if (device) {
        result.principalType = 'device'
        result.deviceId = device.clientId
        result.deviceName = device.displayName || device.description
        if (device.dashboard) {
          result.deviceDashboard = device.dashboard
        }
      }
    }
    if (configuration.users.length === 0) {
      result.noUsers = true
    }
    // Add OIDC status
    const oidcConfig = getOIDCConfig()
    if (oidcConfig.enabled) {
      result.oidcEnabled = true
      result.oidcAutoLogin = oidcConfig.autoLogin || false
      result.oidcLoginUrl = '/signalk/v1/auth/oidc/login'
      if (oidcConfig.providerName) {
        result.oidcProviderName = oidcConfig.providerName
      }
    }
    return result
  }

  strategy.getConfig = (
    aConfig: SecurityConfig
  ): Omit<SecurityConfig, 'secretKey' | 'users'> => {
    // Note: This mutates the input object, matching original JS behavior.
    // Callers may depend on this side effect.
    const mutableConfig = aConfig as Partial<SecurityConfig>
    delete mutableConfig.users
    delete mutableConfig.secretKey
    return aConfig as Omit<SecurityConfig, 'secretKey' | 'users'>
  }

  strategy.setConfig = (
    aConfig: SecurityConfig,
    newConfig: SecurityConfig
  ): SecurityConfig => {
    assertConfigImmutability()
    newConfig.users = aConfig.users
    newConfig.devices = aConfig.devices
    newConfig.secretKey = aConfig.secretKey
    options = newConfig as TokenSecurityOptions
    parseAndCacheOIDCConfig()
    return newConfig
  }

  strategy.getUsers = (aConfig: SecurityConfig): UserData[] => {
    if (aConfig && aConfig.users) {
      return aConfig.users.map((user) => {
        const userData: UserData & {
          isOIDC?: boolean
          oidc?: { issuer?: string; email?: string; name?: string }
        } = {
          userId: user.username,
          type: user.type,
          isOIDC: !!user.oidc
        }
        // Include OIDC metadata for OIDC users
        if (user.oidc) {
          userData.oidc = {
            issuer: user.oidc.issuer,
            email: user.oidc.email,
            name: user.oidc.name
          }
        }
        return userData
      })
    } else {
      return []
    }
  }

  function addUser(
    theConfig: SecurityConfig,
    user: { userId: string; type: string; password?: string },
    callback: ICallback<SecurityConfig>
  ): void {
    assertConfigImmutability()

    // userId arrives from request bodies, so guard the type before trimming
    // to keep malformed input on the callback error path rather than throwing.
    if (typeof user.userId !== 'string') {
      callback(new Error('Username is required'))
      return
    }

    // Trim so a stray leading/trailing space (browser autofill, paste,
    // mobile autocapitalize) doesn't get baked into the stored username,
    // which would then never match the trimmed value typed at login.
    const username = user.userId.trim()

    if (username.length === 0) {
      callback(new Error('Username cannot be empty'))
      return
    }

    if (!isSafeIdentifier(username)) {
      const err: Error & { statusCode?: number } = new Error(
        INVALID_IDENTIFIER_MESSAGE
      )
      err.statusCode = 400
      callback(err)
      return
    }

    if (theConfig.users?.find((u) => u.username === username)) {
      callback(new Error('User already exists'))
      return
    }

    const newUser: User = {
      username,
      type: user.type
    }

    function finish(finalUser: User, err?: Error): void {
      if (!theConfig.users) {
        theConfig.users = []
      }
      theConfig.users.push(finalUser)
      options = theConfig as TokenSecurityOptions
      callback(err, theConfig)
    }

    if (user.password) {
      bcrypt.hash(
        user.password,
        passwordSaltRounds,
        (err: Error | null, hash: string) => {
          if (err) {
            callback(err)
          } else {
            newUser.password = hash
            finish(newUser, undefined)
          }
        }
      )
    } else {
      finish(newUser, undefined)
    }
  }

  strategy.updateUser = (
    theConfig: SecurityConfig,
    username: string,
    updates: UserDataUpdate,
    callback: ICallback<SecurityConfig>
  ): void => {
    assertConfigImmutability()
    const user = theConfig.users.find((aUser) => aUser.username === username)

    if (!user) {
      callback(new Error('user not found'))
      return
    }

    if (updates.type) {
      user.type = updates.type
    }

    if (updates.password) {
      bcrypt.hash(
        updates.password,
        passwordSaltRounds,
        (err: Error | null, hash: string) => {
          if (err) {
            callback(err)
          } else {
            user.password = hash
            callback(null, theConfig)
          }
        }
      )
    } else {
      callback(null, theConfig)
    }
    options = theConfig as TokenSecurityOptions
  }

  // The addUser interface expects User with 'username', but callers pass objects
  // with 'userId'. We cast to match the interface signature.
  strategy.addUser = addUser as unknown as SecurityStrategy['addUser']

  strategy.setPassword = (
    theConfig: SecurityConfig,
    username: string,
    password: string,
    callback: ICallback<SecurityConfig>
  ): void => {
    assertConfigImmutability()
    bcrypt.hash(
      password,
      passwordSaltRounds,
      (err: Error | null, hash: string) => {
        if (err) {
          callback(err)
        } else {
          const user = theConfig.users.find((u) => u.username === username)
          if (user) {
            user.password = hash
          }
          options = theConfig as TokenSecurityOptions
          callback(null, theConfig)
        }
      }
    )
  }

  strategy.deleteUser = (
    theConfig: SecurityConfig,
    username: string,
    callback: ICallback<SecurityConfig>
  ): void => {
    assertConfigImmutability()
    for (let i = theConfig.users.length - 1; i >= 0; i--) {
      if (theConfig.users[i].username === username) {
        theConfig.users.splice(i, 1)
        break
      }
    }
    options = theConfig as TokenSecurityOptions
    callback(null, theConfig)
  }

  strategy.getDevices = (theConfig: SecurityConfig): Device[] => {
    if (theConfig && theConfig.devices) {
      return theConfig.devices
    } else {
      return []
    }
  }

  strategy.deleteDevice = (
    theConfig: SecurityConfig,
    clientId: string,
    callback: ICallback<SecurityConfig>
  ): void => {
    assertConfigImmutability()
    for (let i = theConfig.devices.length - 1; i >= 0; i--) {
      if (theConfig.devices[i].clientId === clientId) {
        theConfig.devices.splice(i, 1)
        break
      }
    }
    options = theConfig as TokenSecurityOptions
    callback(null, theConfig)
  }

  strategy.createDevice = (
    theConfig: SecurityConfig,
    device: {
      displayName: string
      permissions: string
      expiration?: string
      dashboard?: DeviceDashboard
    },
    cb: (
      err: Error | null,
      config?: SecurityConfig,
      result?: { clientId: string; token: string }
    ) => void
  ): void => {
    assertConfigImmutability()
    const clientId = crypto.randomUUID()
    const payload: JWTPayload = { device: clientId }
    const jwtOptions: SignOptions = {}

    const expiresIn = device.expiration || theConfig.expiration
    if (!isNever(expiresIn)) {
      jwtOptions.expiresIn = expiresIn as StringValue
    }

    const token = jwt.sign(payload, theConfig.secretKey, jwtOptions)
    const decoded = jwt.decode(token) as JWTPayload

    if (!theConfig.devices) {
      theConfig.devices = []
    }

    theConfig.devices.push({
      clientId,
      permissions: device.permissions,
      config: {},
      description: device.displayName,
      displayName: device.displayName,
      requestedPermissions: '',
      tokenExpiry: decoded?.exp,
      createdAt: new Date().toISOString(),
      dashboard: device.dashboard
    })

    options = theConfig as TokenSecurityOptions
    cb(null, theConfig, { clientId, token })
  }

  strategy.generateDeviceToken = (
    theConfig: SecurityConfig,
    clientId: string
  ): string | null => {
    assertConfigImmutability()
    const device = theConfig.devices?.find((d) => d.clientId === clientId)
    if (!device) return null
    const jwtOptions: SignOptions = {}
    if (device.tokenExpiry) {
      const remaining = device.tokenExpiry - Math.floor(Date.now() / 1000)
      if (remaining <= 0) return null
      jwtOptions.expiresIn = remaining
    }
    device.tokenVersion = (device.tokenVersion ?? 0) + 1
    const payload: JWTPayload = { device: clientId, ver: device.tokenVersion }
    options = theConfig as TokenSecurityOptions
    return jwt.sign(payload, theConfig.secretKey, jwtOptions)
  }

  strategy.updateDevice = (
    theConfig: SecurityConfig,
    clientId: string,
    updates: DeviceDataUpdate,
    callback: ICallback<SecurityConfig>
  ): void => {
    assertConfigImmutability()
    const device = theConfig.devices.find((d) => d.clientId === clientId)

    if (!device) {
      callback(new Error('device not found'))
      return
    }

    if (updates.permissions) {
      device.permissions = updates.permissions
    }

    if (updates.description) {
      device.description = updates.description
    }

    if (updates.displayName !== undefined) {
      device.displayName = updates.displayName
    }

    if (updates.dashboard !== undefined) {
      device.dashboard = updates.dashboard || undefined
    }

    if (updates.deviceInfo !== undefined) {
      device.deviceInfo = updates.deviceInfo
    }

    callback(null, theConfig)
    options = theConfig as TokenSecurityOptions
  }

  // entries come straight from the client, so null or pathless entries are
  // possible despite the types
  function anyDeniesWrite(
    entries: (PathValue | Meta | null | undefined)[],
    identifier: string,
    context: string,
    source: string
  ): boolean {
    for (const entry of entries) {
      if (
        entry === null ||
        entry === undefined ||
        typeof entry.path !== 'string' ||
        !strategy.checkACL(identifier, context, entry.path, source, 'write')
      ) {
        return true
      }
    }
    return false
  }

  function readableEntries<T extends PathValue | Meta>(
    entries: T[],
    identifier: string,
    context: string,
    source: string
  ): T[] {
    const readable: T[] = []
    for (const entry of entries) {
      if (strategy.checkACL(identifier, context, entry.path, source, 'read')) {
        readable.push(entry)
      }
    }
    return readable
  }

  strategy.shouldAllowWrite = function (
    req: Request | SecurityWSConnection,
    delta: Delta
  ): boolean {
    const skReq = req as AuthenticatedRequest
    if (
      Object.hasOwn(skReq, 'skPrincipal') &&
      skReq.skPrincipal &&
      (skReq.skPrincipal.permissions === 'admin' ||
        skReq.skPrincipal.permissions === 'readwrite')
    ) {
      const context =
        delta.context === app.selfContext
          ? 'vessels.self'
          : delta.context || 'vessels.self'

      const identifier = skReq.skPrincipal.identifier
      const notAllowed = delta.updates.find((update: Update) => {
        let source = (update as { $source?: string }).$source
        if (!source) {
          source = getSourceId(update.source)
        }

        return (
          (hasValues(update) &&
            anyDeniesWrite(update.values, identifier, context, source!)) ||
          (hasMeta(update) &&
            anyDeniesWrite(update.meta, identifier, context, source!))
        )
      })

      // true if we did not find anything disallowing the write
      return _.isUndefined(notAllowed)
    }
    return false
  }

  strategy.shouldAllowPut = function (
    req: Request,
    _context: string,
    source: string,
    thePath: string
  ): boolean {
    const skReq = req as SKRequest
    if (
      skReq.skPrincipal &&
      (skReq.skPrincipal.permissions === 'admin' ||
        skReq.skPrincipal.permissions === 'readwrite')
    ) {
      const context = _context === app.selfContext ? 'vessels.self' : _context

      return strategy.checkACL(
        skReq.skPrincipal.identifier,
        context,
        thePath,
        source,
        'put'
      )
    }
    return false
  }

  strategy.anyACLs = (): boolean => {
    const configuration = getConfiguration()
    return !!(configuration.acls && configuration.acls.length)
  }

  strategy.filterReadDelta = (
    principal: Principal | null,
    delta: Delta
  ): Delta | null => {
    const configuration = getConfiguration()
    if (
      delta.updates &&
      configuration.acls &&
      configuration.acls.length &&
      principal
    ) {
      const filtered = { ...delta }
      const context =
        delta.context === app.selfContext
          ? 'vessels.self'
          : delta.context || 'vessels.self'
      const identifier = principal.identifier

      filtered.updates = delta.updates
        .map((update: Update): Update | null => {
          const source = update.source as unknown as string
          const values = hasValues(update)
            ? readableEntries(update.values, identifier, context, source)
            : undefined
          const meta = hasMeta(update)
            ? readableEntries(update.meta, identifier, context, source)
            : undefined
          if (values && meta) {
            return values.length > 0 || meta.length > 0
              ? { ...update, values, meta }
              : null
          } else if (values) {
            return values.length > 0 ? { ...update, values } : null
          } else if (meta) {
            return meta.length > 0 ? { ...update, meta } : null
          }
          return update
        })
        .filter((update): update is Update => update !== null)
      return filtered.updates.length > 0 ? filtered : null
    } else if (!principal) {
      return null
    } else {
      return delta
    }
  }

  strategy.verifyWS = function (spark: WSConnection): void {
    if (!spark.lastTokenVerify) {
      spark.lastTokenVerify = Date.now()
      return
    }

    if (!getIsEnabled()) {
      return
    }

    const now = Date.now()
    const expired =
      spark.tokenExpiry !== undefined && now / 1000 > spark.tokenExpiry
    if (expired || now - spark.lastTokenVerify > 60 * 1000) {
      debug('verify token')
      spark.lastTokenVerify = now
      strategy.authorizeWS(spark)
    }
  }

  function getAuthorizationFromHeaders(req: {
    headers?: { [key: string]: string | string[] | undefined }
  }): string | undefined {
    if (req.headers) {
      let header = req.headers.authorization
      if (!header) {
        header = req.headers['x-authorization']
      }
      // Handle array values (take first element)
      const headerValue = Array.isArray(header) ? header[0] : header
      if (headerValue && headerValue.startsWith('Bearer ')) {
        return headerValue.substring('Bearer '.length)
      }
      if (headerValue && headerValue.startsWith('JWT ')) {
        return headerValue.substring('JWT '.length)
      }
    }
    return undefined
  }

  strategy.authorizeWS = function (req: WSConnection): void {
    let token = req.token
    let error: Error | undefined
    let payload: JWTPayload | undefined

    if (!getIsEnabled()) {
      return
    }

    const configuration = getConfiguration()

    if (!token) {
      if (req.query && req.query.token) {
        token = req.query.token
      } else {
        token = getAuthorizationFromHeaders(req)
      }
    }

    if (!token) {
      token = req.cookies && req.cookies.JAUTHENTICATION
    }

    //
    // `jwt-simple` throws errors if something goes wrong when decoding the JWT.
    //
    if (token) {
      payload = jwt.verify(token, configuration.secretKey) as JWTPayload

      if (!payload) {
        error = new InvalidTokenError('Invalid access token')
      } else if (payload.exp && Date.now() / 1000 > payload.exp) {
        //
        // At this point we have decoded and verified the token. Check if it is
        // expired.
        //

        error = new InvalidTokenError('Expired access token')
      }
    }

    if (error) {
      // Token was provided but is invalid — always reject
      debug(error.message)
      throw error
    }

    if (!token) {
      if (configuration.allow_readonly) {
        req.skPrincipal = { identifier: 'AUTO', permissions: 'readonly' }
        req.skIsAuthenticated = false
        return
      } else {
        error = new Error('Missing access token')
        debug(error.message)
        throw error
      }
    }

    //
    // Check if the user/device is still present and allowed in our db. You could tweak
    // this to invalidate a token.
    //

    const principal = getPrincipal(payload!)
    if (!principal) {
      error = new InvalidTokenError(
        `Invalid identity ${JSON.stringify(payload)}`
      )
      debug(error.message)
      throw error
    }

    req.skPrincipal = principal
    req.skIsAuthenticated = true
    // The next check is counted from here, so a socket that stays silent
    // past its token's expiry is checked again on its first write.
    req.lastTokenVerify = Date.now()
    req.tokenExpiry = payload?.exp
  }

  strategy.checkACL = (
    id: string,
    context: string,
    thePath: string,
    source: string,
    operation: string
  ): boolean => {
    const configuration = getConfiguration()

    if (!configuration.acls || configuration.acls.length === 0) {
      // no acls, so allow anything
      return true
    }

    const acl = configuration.acls.find((theAcl) => {
      return aclPatternMatches(theAcl.context, context)
    })

    if (acl) {
      const pathPerms = acl.resources.find((p) => {
        let perms

        if (p.paths) {
          perms = p.paths.find((aPath) => {
            return aclPatternMatches(aPath, thePath)
          })
        } else if (p.sources) {
          perms = p.sources.find((s) => {
            return aclPatternMatches(s, source)
          })
        }

        return perms
      })

      if (pathPerms) {
        let perms = pathPerms.permissions.filter((p) => p.subject === id)
        perms = perms.concat(
          pathPerms.permissions.filter((p) => p.subject === 'any')
        )
        if (perms.length === 0) {
          return false
        }

        return (
          perms.find((perm) => {
            if (
              operation === 'read' &&
              (perm.permission === 'write' || perm.permission === 'read')
            ) {
              return true
            } else if (operation === 'write' && perm.permission === 'write') {
              return true
            } else if (operation === 'put' && perm.permission === 'put') {
              return true
            } else {
              return false
            }
          }) !== undefined
        )
      }
    }
    return false
  }

  strategy.isDummy = (): boolean => {
    return false
  }

  strategy.canAuthorizeWS = (): boolean => {
    return true
  }

  strategy.shouldFilterDeltas = (): boolean => {
    const configuration = getConfiguration()
    return !!(configuration.acls && configuration.acls.length > 0)
  }

  function getPrincipal(payload: JWTPayload): Principal | undefined {
    let principal: Principal | undefined
    if (payload.id) {
      const user = options.users.find(
        (theUser) => theUser.username === payload.id
      )
      if (user) {
        principal = {
          identifier: user.username,
          permissions: user.type,
          principalType: 'user'
        }
      }
    } else if (payload.device && options.devices) {
      const device = options.devices.find(
        (aDevice) => aDevice.clientId === payload.device
      )
      if (device && (payload.ver ?? 0) === (device.tokenVersion ?? 0)) {
        principal = {
          identifier: device.clientId,
          permissions: device.permissions,
          principalType: 'device',
          tokenVersion: device.tokenVersion ?? 0
        }
      }
    }
    return principal
  }

  function sanitizeLogField(value: unknown): string {
    return typeof value === 'string'
      ? value.replace(/[\r\n\t]/g, ' ').slice(0, 128)
      : 'unknown'
  }

  function logUnknownUser(jwtPayload: JWTPayload): void {
    const identity = sanitizeLogField(jwtPayload.id ?? jwtPayload.device)
    console.warn(`unknown user: ${identity}`)
  }

  function logBadToken(token: string, path: string, err: Error): void {
    // jwt.decode returns null instead of throwing when the token is malformed
    const payload = jwt.decode(token) as JWTPayload | null
    const id = sanitizeLogField(payload?.id)
    const device = sanitizeLogField(payload?.device)
    console.warn(
      `bad token: ${err.message} (user: ${id}, device: ${device}, path: ${path})`
    )
  }

  function http_authorize(
    redirect: boolean,
    forLoginStatus?: boolean
  ): (req: Request, res: Response, next: NextFunction) => void {
    // debug('http_authorize: ' + redirect)
    return function (req: Request, res: Response, next: NextFunction): void {
      const skReq = req as SKRequest
      let token: string | undefined = skReq.cookies?.JAUTHENTICATION

      debug(`http_authorize: ${req.path} (forLogin: ${forLoginStatus})`)

      if (!getIsEnabled()) {
        return next()
      }

      const configuration = getConfiguration()

      if (!token) {
        token = getAuthorizationFromHeaders(req)
      }

      if (!token && req.query?.token) {
        token = req.query.token as string
      }

      if (token) {
        jwt.verify(
          token,
          configuration.secretKey,
          function (err: Error | null, decoded: unknown) {
            debug('verify')
            if (!err) {
              const jwtData = decoded as JWTPayload
              const principal = getPrincipal(jwtData)
              if (principal) {
                debug('authorized')
                skReq.skPrincipal = principal
                skReq.skIsAuthenticated = true
                skReq.userLoggedIn = true
                const jwtPayload = decoded as JWTPayload
                if (
                  jwtPayload.id &&
                  jwtPayload.exp &&
                  jwtPayload.iat &&
                  Date.now() / 1000 >
                    jwtPayload.iat + (jwtPayload.exp - jwtPayload.iat) / 2
                ) {
                  const newToken = generateJWT(
                    jwtPayload.id,
                    undefined,
                    jwtPayload.rememberMe
                  )
                  setSessionCookie(res, req, newToken, jwtPayload.id, {
                    rememberMe: jwtPayload.rememberMe
                  })
                  debug('token refreshed for %s', jwtPayload.id)
                }
                if (
                  jwtData.device &&
                  (app as unknown as { deviceTracker?: DeviceTrackerType })
                    .deviceTracker
                ) {
                  ;(
                    app as unknown as { deviceTracker: DeviceTrackerType }
                  ).deviceTracker.onActivity(
                    principal.identifier,
                    req.ip,
                    userAgentOf(req.headers)
                  )
                }
                next()
                return
              } else {
                logUnknownUser(decoded as JWTPayload)
              }
            } else {
              logBadToken(token, req.path, err)
            }

            // Token was provided but is invalid/revoked — always reject.
            // allow_readonly only applies when no token is provided at all.
            console.warn(
              'force clearing invalid/revoked auth cookie for %s',
              req.path
            )
            clearSessionCookie(res)
            if (forLoginStatus) {
              skReq.skIsAuthenticated = false
              return next()
            }
            res.status(401).send('bad auth token')
          }
        )
      } else {
        debug('no token')

        if (configuration.allow_readonly && !forLoginStatus) {
          skReq.skPrincipal = { identifier: 'AUTO', permissions: 'readonly' }
          skReq.skIsAuthenticated = true
          return next()
        } else {
          skReq.skIsAuthenticated = false

          if (forLoginStatus) {
            next()
          } else if (redirect) {
            debug('redirecting to login')
            res.redirect('/admin/#/login')
          } else {
            res.status(401).send('Unauthorized')
          }
        }
      }
    }
  }

  strategy.getAccessRequestsResponse = (): unknown[] => {
    return filterRequests('accessRequest', 'PENDING')
  }

  function sendAccessRequestsUpdate(): void {
    app.emit('serverAdminEvent', {
      type: 'ACCESS_REQUEST',
      from: CONFIG_PLUGINID,
      data: strategy.getAccessRequestsResponse()
    })
  }

  strategy.setAccessRequestStatus = (
    theConfig: SecurityConfig,
    identifier: string,
    status: string,
    body: RequestStatusData,
    cb: AccessRequestStatusCallback
  ): void => {
    const request = findRequest(
      (r: AccessRequest) =>
        r.state === 'PENDING' && r.accessIdentifier === identifier
    ) as AccessRequest | undefined
    if (!request) {
      cb(new Error('not found'))
      return
    }

    const permissionPart = request.requestedPermissions
      ? request.permissions
      : 'any'

    let approved: boolean
    // Kept here until the approval is saved: a request that stays pending
    // after a failed save, and is denied later, never carries it.
    let token: string | undefined
    if (status === 'approved') {
      if (
        !request.clientRequest.requestedPermissions &&
        !VALID_PERMISSIONS.has(body.permissions)
      ) {
        cb(new Error('Invalid permissions value'), theConfig)
        return
      }
      if (request.clientRequest.accessRequest.clientId) {
        // An approval never reuses a token version: a device approved again
        // takes the next one, and a new record starts at a random one, so the
        // tokens of a deleted record with the same client ID stay revoked.
        const previous = theConfig.devices?.find(
          (d) => d.clientId === identifier
        )
        const tokenVersion = previous?.tokenVersion
          ? previous.tokenVersion + 1
          : randomInt(1, FIRST_TOKEN_VERSION_LIMIT)
        const payload: JWTPayload = { device: identifier, ver: tokenVersion }
        const jwtOptions: SignOptions = {}

        const expiresIn = body.expiration || theConfig.expiration
        if (!isNever(expiresIn)) {
          jwtOptions.expiresIn = expiresIn as StringValue
        }
        token = jwt.sign(payload, theConfig.secretKey, jwtOptions)
        const decoded = jwt.decode(token) as JWTPayload

        if (!theConfig.devices) {
          theConfig.devices = []
        }

        theConfig.devices = theConfig.devices.filter(
          (d) => d.clientId !== identifier
        )

        const accessReq = request.clientRequest.accessRequest as Record<
          string,
          unknown
        >
        theConfig.devices.push({
          clientId: request.accessIdentifier,
          permissions: !request.clientRequest.requestedPermissions
            ? body.permissions
            : request.permissions,
          config: body.config,
          description: request.accessDescription,
          requestedPermissions: request.clientRequest.requestedPermissions
            ? 'true'
            : '',
          tokenExpiry: decoded?.exp,
          tokenVersion,
          displayName: previous?.displayName,
          dashboard: previous?.dashboard,
          createdAt: new Date().toISOString(),
          registrationInfo: {
            sourceIp: request.ip,
            deviceId:
              typeof accessReq.deviceId === 'string'
                ? accessReq.deviceId
                : undefined,
            userAgent: request.clientRequest.userAgent
          },
          deviceInfo: parseDeviceInfo(accessReq.device)
        })
      } else {
        theConfig.users.push({
          username: identifier,
          password: request.accessPassword,
          type: body.permissions
        })
      }
      approved = true
    } else if (status === 'denied') {
      approved = false
    } else {
      cb(new Error('Unknown status value'), theConfig)
      return
    }

    // Nothing of the decision takes effect, and the requester hears nothing,
    // until the route has saved it: a failed save leaves the running server
    // with the records that are on disk.
    const commit = async (saveError?: Error | null): Promise<void> => {
      if (saveError) {
        return
      }
      options = theConfig as TokenSecurityOptions
      app.handleMessage(CONFIG_PLUGINID, {
        context: ('vessels.' + app.selfId) as Context,
        updates: [
          {
            values: [
              {
                path: `notifications.security.accessRequest.${permissionPart}.${identifier}` as Path,
                value: {
                  state: 'normal',
                  method: [],
                  message: `The device "${request.accessDescription}" has been ${status}`,
                  timestamp: new Date().toISOString()
                }
              }
            ]
          }
        ]
      })
      request.token = token
      completeRequest(request, {
        statusCode: 200,
        data: {
          permission: approved ? 'APPROVED' : 'DENIED',
          token
        }
      })
      sendAccessRequestsUpdate()
    }
    cb(null, theConfig, commit)
  }

  function validateAccessRequest(request: {
    userId?: string
    clientId?: string
    password?: string
    description?: string
  }): boolean {
    if (request.userId) {
      return !_.isUndefined(request.password)
    } else if (request.clientId) {
      return !_.isUndefined(request.description)
    } else {
      return false
    }
  }

  strategy.requestAccess = (
    theConfig: SecurityConfig,
    clientRequest: {
      requestId?: string
      accessRequest: {
        clientId?: string
        userId?: string
        password?: string
        description?: string
        permissions?: string
        device?: unknown
      }
      requestedPermissions?: boolean
      userAgent?: string
    },
    sourceIp: string,
    updateCb?: (reply: unknown) => void
  ): Promise<unknown> => {
    return new Promise((resolve, reject) => {
      if (filterRequests('accessRequest', 'PENDING').length >= 100) {
        const err: Error & { statusCode?: number } = new Error(
          'Too many pending access requests'
        )
        err.statusCode = 503
        reject(err)
        return
      }
      createRequest(
        app,
        'accessRequest',
        clientRequest,
        null,
        sourceIp,
        updateCb
      )
        .then((request: AccessRequest) => {
          const accessRequest = clientRequest.accessRequest
          if (!validateAccessRequest(accessRequest)) {
            updateRequest(request.requestId, 'COMPLETED', { statusCode: 400 })
              .then(resolve)
              .catch(reject)
            return
          }

          if (
            !isSafeIdentifier(
              accessRequest.clientId
                ? accessRequest.clientId
                : accessRequest.userId
            )
          ) {
            updateRequest(request.requestId, 'COMPLETED', {
              statusCode: 400,
              message: INVALID_IDENTIFIER_MESSAGE
            })
              .then(resolve)
              .catch(reject)
            return
          }

          if (
            accessRequest.permissions !== undefined &&
            !VALID_PERMISSIONS.has(accessRequest.permissions)
          ) {
            updateRequest(request.requestId, 'COMPLETED', { statusCode: 400 })
              .then(resolve)
              .catch(reject)
            return
          }

          request.requestedPermissions = !_.isUndefined(
            accessRequest.permissions
          )
          if (!request.requestedPermissions) {
            request.permissions = 'readonly'
          } else {
            request.permissions = accessRequest.permissions!
          }

          let alertMessage: string
          if (accessRequest.clientId) {
            if (!options.allowDeviceAccessRequests) {
              updateRequest(request.requestId, 'COMPLETED', { statusCode: 403 })
                .then(resolve)
                .catch(reject)
              return
            }

            if (
              accessRequest.device !== undefined &&
              !parseDeviceInfo(accessRequest.device)
            ) {
              updateRequest(request.requestId, 'COMPLETED', {
                statusCode: 400,
                message: INVALID_DEVICE_INFO_MESSAGE
              })
                .then(resolve)
                .catch(reject)
              return
            }

            if (
              findRequest(
                (r: AccessRequest) =>
                  r.state === 'PENDING' &&
                  r.accessIdentifier === accessRequest.clientId
              )
            ) {
              updateRequest(request.requestId, 'COMPLETED', {
                statusCode: 400,
                message: `A device with clientId '${accessRequest.clientId}' has already requested access`
              })
                .then(resolve)
                .catch(reject)
              return
            }

            request.accessIdentifier = accessRequest.clientId
            request.accessDescription = accessRequest.description!

            debug(
              `A device with IP ${request.ip} and CLIENTID ${accessRequest.clientId} has requested access to the server`
            )
            alertMessage = `The device "${accessRequest.description}" has requested access to the server`
          } else {
            if (!options.allowNewUserRegistration) {
              updateRequest(request.requestId, 'COMPLETED', { statusCode: 403 })
                .then(resolve)
                .catch(reject)
              return
            }

            const existing = options.users.find(
              (user) => user.username === accessRequest.userId
            )
            if (existing) {
              updateRequest(request.requestId, 'COMPLETED', {
                statusCode: 400,
                message: 'User already exists'
              })
                .then(resolve)
                .catch(reject)
              return
            }
            request.accessDescription = 'New User Request'
            request.accessIdentifier = accessRequest.userId!
            request.accessPassword = bcrypt.hashSync(
              accessRequest.password!,
              bcrypt.genSaltSync(passwordSaltRounds)
            )
            alertMessage = `${accessRequest.userId} has requested server access`
            debug(alertMessage)
          }

          const permissionPart = request.requestedPermissions
            ? request.permissions
            : 'any'
          sendAccessRequestsUpdate()
          app.handleMessage(CONFIG_PLUGINID, {
            context: ('vessels.' + app.selfId) as Context,
            updates: [
              {
                values: [
                  {
                    path: `notifications.security.accessRequest.${permissionPart}.${request.accessIdentifier}` as Path,
                    value: {
                      state: 'alert',
                      method: ['visual', 'sound'],
                      message: alertMessage,
                      timestamp: new Date().toISOString()
                    }
                  }
                ]
              }
            ]
          })
          updateRequest(request.requestId, 'PENDING', { statusCode: 202 })
            .then((reply: unknown) => {
              resolve(reply)
            })
            .catch(reject)
        })
        .catch(reject)
    })
  }

  setupApp()

  return strategy
}

// CommonJS export for backward compatibility
module.exports = tokenSecurityFactory
