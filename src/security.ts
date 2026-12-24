/* eslint-disable @typescript-eslint/no-explicit-any */
/*
 * Copyright 2017 Teppo Kurki <teppo.kurki@iki.fi>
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

import { RouteAccessLevel, RoutePermission } from '@signalk/server-api'
import { Request, Response } from 'express'
import { PartialOIDCConfig } from './oidc/types'
import { DeviceTracker } from './deviceTracker'
import {
  chmodSync,
  existsSync,
  readFileSync,
  Stats,
  statSync,
  writeFileSync
} from 'fs'
import { atomicWriteFile, atomicWriteOwnerOnlyFileSync } from './atomicWrite'
import _ from 'lodash'
import path from 'path'
import { generate } from 'selfsigned'
import { Mode } from 'stat-mode'
import { WithConfig } from './app'
import { createDebug } from './debug'
import { LoginRateLimiter } from './login-rate-limiter'
import dummysecurity from './dummysecurity'
import { ICallback } from './types'
export const SECRET_KEY_FILENAME = 'security-secret.key'

const debug = createDebug('signalk-server:security')

/** A plugin route's access level, where `admin` keeps it admin-only */
export type PluginRoutePermission = Omit<RoutePermission, 'permission'> & {
  permission: RouteAccessLevel | 'admin'
}

export interface WithSecurityStrategy {
  securityStrategy: SecurityStrategy
}

export interface LoginStatusResponse {
  status: string // 'loggedIn' 'notLoggedIn'
  readOnlyAccess?: boolean
  authenticationRequired?: boolean
  allowNewUserRegistration?: boolean
  allowDeviceAccessRequests?: boolean
  userLevel?: any
  username?: string
  principalType?: 'user' | 'device'
  deviceId?: string
  deviceName?: string
  deviceDashboard?: DeviceDashboard
}

export interface ACL {
  context: string
  resources: Array<{
    paths?: string[]
    sources?: string[]
    permissions: Array<{
      subject: string
      permission: string
    }>
  }>
}
export interface OIDCUserIdentifier {
  sub: string
  issuer: string
  /** User's email from OIDC claims */
  email?: string
  /** User's display name from OIDC claims */
  name?: string
  /** User's groups from OIDC claims (used for permission mapping) */
  groups?: string[]
}

export function isOIDCUserIdentifier(
  value: unknown
): value is OIDCUserIdentifier {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as OIDCUserIdentifier).sub === 'string' &&
    typeof (value as OIDCUserIdentifier).issuer === 'string'
  )
}

export interface User {
  username: string
  type: string
  password?: string
  oidc?: OIDCUserIdentifier
}
export interface UserData {
  userId: string
  type: string
}
export interface UserDataUpdate {
  type?: string
  password?: string
}

export interface UserWithPassword {
  userId: string
  type: string
  password: string
}

export interface DeviceRegistrationInfo {
  sourceIp?: string
  deviceId?: string
  userAgent?: string
}

export interface DeviceInfo {
  hardware?: string
  hardwareVersion?: string
  software?: string
  softwareVersion?: string
}

const DEVICE_INFO_FIELDS = [
  'hardware',
  'hardwareVersion',
  'software',
  'softwareVersion'
] as const
const DEVICE_INFO_MAX_LENGTH = 128
export const INVALID_DEVICE_INFO_MESSAGE = `device must be an object whose ${DEVICE_INFO_FIELDS.join(', ')} are strings of at most ${DEVICE_INFO_MAX_LENGTH} characters`

// Returns undefined when the value is not a valid device object, so callers
// can tell a rejected value from an absent one.
export function parseDeviceInfo(value: unknown): DeviceInfo | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  const input = value as Record<string, unknown>
  const info: DeviceInfo = {}
  for (const field of DEVICE_INFO_FIELDS) {
    const fieldValue = input[field]
    if (fieldValue === undefined) {
      continue
    }
    if (
      typeof fieldValue !== 'string' ||
      // Counted in code points, as JSON Schema's maxLength counts them
      [...fieldValue].length > DEVICE_INFO_MAX_LENGTH
    ) {
      return undefined
    }
    info[field] = fieldValue
  }
  return info
}

export interface DeviceDashboard {
  mode: 'redirect' | 'metadata'
  url?: string
  metadata?: Record<string, unknown>
}

export interface Device {
  clientId: string
  permissions: string
  config: any
  description: string
  requestedPermissions: string
  tokenExpiry?: number
  // Bumped on every token regeneration; tokens carrying an older version
  // are rejected, so regenerating revokes earlier tokens.
  tokenVersion?: number
  displayName?: string
  createdAt?: string
  registrationInfo?: DeviceRegistrationInfo
  // Reported by the device itself, at registration or later.
  deviceInfo?: DeviceInfo
  dashboard?: DeviceDashboard
}

export interface DeviceDataUpdate {
  permissions?: string
  description?: string
  displayName?: string
  dashboard?: DeviceDashboard
  deviceInfo?: DeviceInfo
}

export interface OIDCSecurityConfig {
  enabled: boolean
  issuer: string
  clientId: string
  clientSecret: string
  redirectUri?: string
  scope?: string
  defaultPermission?: 'readonly' | 'readwrite' | 'admin'
  autoCreateUsers?: boolean
}

export interface SecurityConfig {
  immutableConfig: boolean
  allow_readonly: boolean
  allowNewUserRegistration: boolean
  allowDeviceAccessRequests: boolean
  allowedCorsOrigins?: string
  expiration: string
  devices: Device[]
  secretKey: string
  users: User[]
  acls?: ACL[]
  oidc?: OIDCSecurityConfig
}

export interface RequestStatusData {
  expiration: string
  permissions: any
  config: any
}

/** Authenticated identity attached to a request or websocket connection. */
export interface SkPrincipal {
  identifier: string
  permissions: string
  // Absent for the anonymous readonly principal.
  principalType?: 'user' | 'device'
  // The version of the device token it authenticated with.
  tokenVersion?: number
}

/** Websocket connection carrying the auth state set by authorizeWS. */
export interface WSConnection {
  lastTokenVerify?: number
  // Seconds since the epoch, from the token's exp claim.
  tokenExpiry?: number
  token?: string
  query?: { token?: string }
  headers?: Record<string, string | string[] | undefined>
  cookies?: { [key: string]: string }
  skPrincipal?: SkPrincipal
  skIsAuthenticated?: boolean
}

export interface LoginResponse {
  statusCode: number
  token?: string
  user?: string
  message?: string
  timeToLive?: number | null
}

// The decision is applied, and the requester answered, only once the caller
// has saved the configuration and passed the outcome to commit.
export type AccessRequestStatusCallback = (
  error: Error | null,
  config?: SecurityConfig,
  commit?: (saveError?: Error | null) => Promise<void>
) => void

export interface SecurityStrategy {
  isDummy: () => boolean
  allowReadOnly: () => boolean
  shouldFilterDeltas: () => boolean
  filterReadDelta: (user: any, delta: any) => any
  configFromArguments: boolean
  securityConfig: any
  requestAccess: (config: any, request: any, ip: any, updateCb?: any) => any
  getConfiguration: () => any

  setAccessRequestStatus: (
    theConfig: SecurityConfig,
    identifier: string,
    status: string,
    body: RequestStatusData,
    cb: AccessRequestStatusCallback
  ) => void
  getAccessRequestsResponse: any

  getLoginStatus: (req: Request) => LoginStatusResponse
  allowRestart: (req: Request) => boolean
  allowConfigure: (req: Request) => boolean

  getConfig: (ss: SecurityConfig) => Omit<SecurityConfig, 'secretKey' | 'users'>
  setConfig: (prev: SecurityConfig, next: SecurityConfig) => SecurityConfig

  validateConfiguration: (config: any) => void
  getDevices: (theConfig: SecurityConfig) => Device[]
  updateDevice: (
    theConfig: SecurityConfig,
    clientId: string,
    updates: DeviceDataUpdate,
    cb: ICallback<SecurityConfig>
  ) => void
  deleteDevice: (
    theConfig: SecurityConfig,
    clientId: string,
    cb: ICallback<SecurityConfig>
  ) => void

  createDevice: (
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
  ) => void

  generateDeviceToken: (
    theConfig: SecurityConfig,
    clientId: string
  ) => string | null

  generateToken: (
    req: Request,
    res: Response,
    next: any,
    id: string,
    expiration: string
  ) => void

  getUsers: (theConfig: SecurityConfig) => UserData[]
  addUser: (
    theConfig: SecurityConfig,
    user: User,
    cb: ICallback<SecurityConfig>
  ) => void
  updateUser: (
    theConfig: SecurityConfig,
    username: string,
    userDataUpdate: UserDataUpdate,
    cb: ICallback<SecurityConfig>
  ) => void
  deleteUser: (
    theConfig: SecurityConfig,
    username: string,
    cb: ICallback<SecurityConfig>
  ) => void

  setPassword: (
    theConfig: SecurityConfig,
    username: string,
    password: string,
    cb: ICallback<SecurityConfig>
  ) => void

  shouldAllowPut: (
    req: Request,
    context: string,
    source: any,
    path: string
  ) => boolean

  addAdminMiddleware: (path: string) => void
  addAdminWriteMiddleware: (path: string) => void
  addWriteMiddleware: (path: string) => void

  /** Record non-admin access levels for plugin routes (optional - only available when token security is active) */
  registerPluginRoutePermissions?: (
    pluginId: string,
    permissions: RoutePermission[]
  ) => void

  /**
   * Replace all access levels recorded for a plugin's routes (optional - only available when token security is active).
   * Pass every route in the order it is registered, admin-only ones included,
   * so a request is judged by the route that will actually handle it.
   */
  replacePluginRoutePermissions?: (
    pluginId: string,
    permissions: PluginRoutePermission[]
  ) => void

  /** Update OIDC config in memory (optional - only available when token security is active) */
  updateOIDCConfig?: (newOidcConfig: PartialOIDCConfig) => void

  /** Verify credentials (optional - only available when token security is active) */
  login?: (username: string, password: string) => Promise<LoginResponse>

  /** Shared login rate limiter (optional - only available when token security is active) */
  loginRateLimiter?: LoginRateLimiter

  supportsLogin: () => boolean

  canAuthorizeWS: () => boolean

  /** Resolve the principal for a connection, throwing when a token is invalid. */
  authorizeWS: (req: WSConnection) => void

  /** Re-check a connection's token, throwing once it has expired. */
  verifyWS: (req: WSConnection) => void

  /**
   * req is an Express Request over HTTP and a websocket connection over ws.
   * The delta is typed loosely because the websocket caller passes a WsMessage,
   * whose updates are optional - the caller guarantees they are present, but
   * the type does not say so.
   */
  shouldAllowWrite: (req: Request | WSConnection, delta: any) => boolean

  /**
   * True for an authenticated principal with admin permissions.
   *
   * Optional because dummy security does not implement it, so call it as
   * `hasAdminAccess?.(req)`. Note what that yields there: `undefined`, which
   * negates to "not an admin" and would deny every caller on a server with
   * security disabled. Check `isDummy()` first when absence should mean
   * unrestricted rather than denied.
   */
  hasAdminAccess?: (req: Request | WSConnection) => boolean
}

export class InvalidTokenError extends Error {
  constructor(...args: any[]) {
    super(...args)
    Error.captureStackTrace(this, InvalidTokenError)
  }
}

export function startSecurity(
  app: WithSecurityStrategy & WithConfig,
  securityConfig: any
) {
  let securityStrategyModuleName =
    process.env.SECURITYSTRATEGY ||
    _.get(app, 'config.settings.security.strategy')

  if (securityStrategyModuleName) {
    if (securityStrategyModuleName === 'sk-simple-token-security') {
      console.log(
        'The sk-simple-token-security security strategy is depricated, please update to @signalk/sk-simple-token-security'
      )
      process.exit(1)
    } else if (
      securityStrategyModuleName === '@signalk/sk-simple-token-security'
    ) {
      securityStrategyModuleName = './tokensecurity'
    }

    if (!securityConfig) {
      migrateSecretKey(app)
    }
    const config = securityConfig || getSecurityConfig(app, true)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    app.securityStrategy = require(securityStrategyModuleName)(app, config)

    if (securityConfig) {
      app.securityStrategy.configFromArguments = true
      app.securityStrategy.securityConfig = securityConfig
    }

    const appWithTracker = app as WithSecurityStrategy &
      WithConfig & { deviceTracker?: DeviceTracker }
    appWithTracker.deviceTracker = new DeviceTracker((event) => {
      if (typeof (app as any).emit === 'function') {
        ;(app as any).emit('serverAdminEvent', event)
      }
    })
  } else {
    app.securityStrategy = dummysecurity()
  }
}

const securityConfigWrites = new WeakMap<object, Promise<void>>()

// Every write of the security config runs here, one at a time per server,
// and reads and changes the config inside its turn: each sees what the
// previous one saved, so none writes back an older token version.
export function queueSecurityConfigWrite(
  app: object,
  write: () => Promise<void>
): Promise<void> {
  const turn = (securityConfigWrites.get(app) ?? Promise.resolve()).then(write)
  securityConfigWrites.set(
    app,
    turn.catch(() => {})
  )
  return turn
}

export function getSecurityConfig(
  app: WithConfig & WithSecurityStrategy,
  forceRead = false
) {
  if (!forceRead && app.securityStrategy?.configFromArguments) {
    return app.securityStrategy.securityConfig
  } else {
    let config
    try {
      const optionsAsString = readFileSync(pathForSecurityConfig(app), 'utf8')
      config = JSON.parse(optionsAsString)
    } catch (e: any) {
      // Suppress the ENOENT noise when security is off. The strategy may be
      // undefined here because setupCors() reads the security config before
      // startSecurity() installs the dummy strategy — treat that as dummy.
      const hasRealSecurity =
        app.securityStrategy && !app.securityStrategy.isDummy()
      if (e.code !== 'ENOENT' || hasRealSecurity) {
        console.error(
          'Could not parse security config at %s: %s',
          pathForSecurityConfig(app),
          e.message
        )
      }
      return {}
    }
    // an unreadable key file must fail loudly: falling back to an empty
    // config would drop all users and ACLs and sign with a random key
    if (!config.secretKey) {
      const secretKey = readSecretKey(app)
      if (secretKey) {
        config.secretKey = secretKey
      }
    }
    return config
  }
}

export function pathForSecurityConfig(app: WithConfig) {
  return path.join(app.config.configPath, 'security.json')
}

// The signing secret lives outside security.json so that anything able to
// read JSON config files cannot obtain it and forge tokens.
export function pathForSecretKey(app: WithConfig) {
  return path.join(app.config.configPath, SECRET_KEY_FILENAME)
}

function readSecretKey(app: WithConfig): string | undefined {
  try {
    return readFileSync(pathForSecretKey(app), 'utf8').trim() || undefined
  } catch (e: any) {
    if (e.code !== 'ENOENT') {
      throw e
    }
    return undefined
  }
}

function writeSecretKey(app: WithConfig, secretKey: string) {
  atomicWriteOwnerOnlyFileSync(pathForSecretKey(app), secretKey)
}

// A secretKey in security.json (older versions, a restored backup or a hand
// edit) is authoritative: it replaces any existing key file.
function migrateSecretKey(app: WithConfig) {
  let config
  try {
    config = JSON.parse(readFileSync(pathForSecurityConfig(app), 'utf8'))
  } catch (_e) {
    return
  }
  if (!config.secretKey) {
    return
  }
  writeSecretKey(app, config.secretKey)
  delete config.secretKey
  atomicWriteOwnerOnlyFileSync(
    pathForSecurityConfig(app),
    JSON.stringify(config, null, 2)
  )
}

export function saveSecurityConfig(
  app: WithSecurityStrategy & WithConfig,
  data: any,
  callback: any
) {
  if (app.securityStrategy.configFromArguments) {
    app.securityStrategy.securityConfig = data
    if (callback) {
      callback(null)
    }
  } else {
    const { secretKey, ...persisted } = data
    try {
      if (secretKey && secretKey !== readSecretKey(app)) {
        writeSecretKey(app, secretKey)
      }
    } catch (err) {
      if (callback) {
        callback(err)
      }
      return
    }
    const configPath = pathForSecurityConfig(app)
    atomicWriteFile(configPath, JSON.stringify(persisted, null, 2))
      .then(() => {
        chmodSync(configPath, '600')
        if (callback) {
          callback(null)
        }
      })
      .catch((err: any) => {
        if (callback) {
          callback(err)
        }
      })
  }
}

export function getCertificateOptions(app: WithConfig, cb: any) {
  let certLocation

  if (!app.config.configPath || existsSync('./settings/ssl-cert.pem')) {
    certLocation = './settings'
  } else {
    certLocation = app.config.configPath
  }

  const certFile = path.join(certLocation, 'ssl-cert.pem')
  const keyFile = path.join(certLocation, 'ssl-key.pem')
  const chainFile = path.join(certLocation, 'ssl-chain.pem')

  if (existsSync(certFile) && existsSync(keyFile)) {
    if (!hasStrictPermissions(statSync(keyFile))) {
      cb(
        new Error(
          `${keyFile} must be accessible only by the user that is running the server, refusing to start`
        )
      )
      return
    }
    if (!hasStrictPermissions(statSync(certFile))) {
      cb(
        new Error(
          `${certFile} must be accessible only by the user that is running the server, refusing to start`
        )
      )
      return
    }
    let ca
    if (existsSync(chainFile)) {
      debug('Found ssl-chain.pem')
      ca = getCAChainArray(chainFile)
      debug.enabled && debug(JSON.stringify(ca, null, 2))
    }
    debug(`Using certificate ssl-key.pem and ssl-cert.pem in ${certLocation}`)
    cb(null, {
      key: readFileSync(keyFile),
      cert: readFileSync(certFile),
      ca
    })
  } else {
    createCertificateOptions(app, certFile, keyFile, cb)
  }
}

function hasStrictPermissions(stat: Stats) {
  if (process.platform === 'win32') {
    return true
  } else {
    return /^-r[-w][-x]------$/.test(new Mode(stat).toString())
  }
}

export function getCAChainArray(filename: string) {
  let chainCert = new Array<string>()
  return readFileSync(filename, 'utf8')
    .split('\n')
    .reduce((ca, line) => {
      chainCert.push(line)
      if (line.match(/-END CERTIFICATE-/)) {
        ca.push(chainCert.join('\n'))
        chainCert = []
      }
      return ca
    }, new Array<string>())
}

export function createCertificateOptions(
  app: WithConfig,
  certFile: string,
  keyFile: string,
  cb: any
) {
  const location = app.config.configPath ? app.config.configPath : './settings'
  debug(`Creating certificate files in ${location}`)
  generate(
    [{ name: 'commonName', value: 'localhost' }],
    { days: 3650, keySize: 2048 },
    function (err, pems) {
      writeFileSync(keyFile, pems.private)
      chmodSync(keyFile, '600')
      writeFileSync(certFile, pems.cert)
      chmodSync(certFile, '600')
      cb(null, {
        key: pems.private,
        cert: pems.cert
      })
    }
  )
}

export function requestAccess(
  app: WithSecurityStrategy & WithConfig,
  request: any,
  ip: any,
  updateCb: any
) {
  const config = getSecurityConfig(app)
  return app.securityStrategy.requestAccess(config, request, ip, updateCb)
}

export type SecurityConfigSaver = (
  app: any,
  securityConfig: any,
  cb: (err: any) => void
) => void
export type SecurityConfigGetter = (app: any) => any

/**
 * When Express trust proxy is enabled:
 * - req.ip will reflect the client IP and we don't want rateLimit to
 *   validate the presence of x-forwarded-for.
 * - trustProxy: false prevents ERR_ERL_PERMISSIVE_TRUST_PROXY warnings
 */
export function getRateLimitValidationOptions(app: WithConfig) {
  return app.config?.settings?.trustProxy &&
    app.config.settings.trustProxy !== 'false'
    ? { xForwardedForHeader: false, trustProxy: false }
    : undefined
}
