const WebSocket = require('ws')
const _ = require('lodash')
const promisify = require('util').promisify
const jwt = require('jsonwebtoken')

// Connects to the url via ws
// and provides Promises that are either resolved within
// timeout period as the next message from the ws or
// the string "timeout" in case timeout fires

const defaultConfig = {
  defaults: {
    vessels: {
      self: {
        uuid: 'urn:mrn:signalk:uuid:c0d79334-4e25-4245-8892-54e8ccc8021d'
      }
    }
  },
  settings: {
    // Test servers would advertise themselves on the LAN, under the host's
    // own name, to every mDNS client and to a Signal K server on that host.
    mdns: false,
    pipedProviders: [
      {
        id: 'deltaFromHttp',
        pipeElements: [
          {
            type: '../test/httpprovider'
          }
        ]
      }
    ],
    interfaces: {
      plugins: false
    }
  }
}

function WsPromiser(url, timeout = 250) {
  this.ws = new WebSocket(url)
  this.ws.on('message', this.onMessage.bind(this))
  this.callees = []
  this.receivedMessagePromisers = []
  this.messageCount = 0
  this.timeout = timeout
  this.messages = []
}

WsPromiser.prototype.nextMsg = function () {
  const callees = this.callees
  return new Promise((resolve) => {
    callees.push(resolve)
    setTimeout((_) => {
      resolve('timeout')
    }, this.timeout)
  })
}

// Long enough for an expected message to arrive while the test process is
// busy with other suites. A check that no message arrives passes its own
// short window instead.
const EXPECTED_MESSAGE_TIMEOUT_MS = 5000

WsPromiser.prototype.nthMessagePromiser = function (
  n,
  timeout = EXPECTED_MESSAGE_TIMEOUT_MS
) {
  let result = this.receivedMessagePromisers[n - 1]
  if (!result) {
    result = this.receivedMessagePromisers[n - 1] = {}
    result.promise = new Promise((resolve, reject) => {
      result.resolve = resolve
      setTimeout((_) => {
        reject('timeout')
      }, timeout)
    })
  }
  return result
}

WsPromiser.prototype.nthMessage = function (n, timeout) {
  return this.nthMessagePromiser(n, timeout).promise
}

WsPromiser.prototype.parsedMessages = function () {
  return this.messages.map((m) => JSON.parse(m))
}

// The connection rates the server writes under providers.<id> every few
// seconds; a test that counts messages isn't about them.
const PROVIDER_RATE = /^providers\..+\.(deltaRate|writeRate)$/

function isProviderRates(msgStr) {
  let msg
  try {
    msg = JSON.parse(msgStr)
  } catch {
    return false
  }
  return (
    Array.isArray(msg.updates) &&
    msg.updates.length > 0 &&
    msg.updates.every((update) => {
      const values = update.values ?? []
      const pvs = [...values, ...(update.meta ?? [])]
      return (
        pvs.length > 0 &&
        (values.length === 0 || update.$source === 'signalk-server') &&
        pvs.every(
          (pv) => typeof pv.path === 'string' && PROVIDER_RATE.test(pv.path)
        )
      )
    })
  )
}

WsPromiser.prototype.onMessage = function (message) {
  const msgStr = message.toString()
  if (isProviderRates(msgStr)) return
  this.messages.push(msgStr)
  const theCallees = this.callees
  this.callees = []
  theCallees.forEach((callee) => callee(msgStr))

  this.nthMessagePromiser(++this.messageCount).resolve(msgStr)
}

WsPromiser.prototype.close = function () {
  this.ws.close()
}

WsPromiser.prototype.send = function (message) {
  return new Promise((resolve) => {
    this.ws.send(JSON.stringify(message), () => resolve('sent'))
  })
}

const defaultSecurityConfig = {
  allow_readonly: false,
  expiration: '1d',
  secretKey: `${Date.now()}`,
  users: []
}

const WRITE_USER_NAME = 'writeuser'
const WRITE_USER_PASSWORD = 'writepass'
const LIMITED_USER_NAME = 'testuser'
const LIMITED_USER_PASSWORD = 'verylimited'
const ADMIN_USER_NAME = 'adminuser'
const ADMIN_USER_PASSWORD = 'admin'
const NOPASSWORD_USER_NAME = 'nopassword'

const serverTestConfigDirectory = () =>
  require('path').join(__dirname, 'server-test-config')

module.exports = {
  WsPromiser: WsPromiser,
  serverTestConfigDirectory,
  sendDelta: (delta, deltaUrl) => {
    return fetch(deltaUrl, {
      method: 'POST',
      body: JSON.stringify(delta),
      headers: { 'Content-Type': 'application/json' }
    })
  },
  // Starts a server that reads settings from files in configDir instead of
  // taking them through the constructor. Constructor-supplied settings
  // disable settings writes and never enter the legacy old-defaults mode
  // (settings.json with useBaseDeltas: false plus a defaults.json), so that
  // mode can only be tested this way. The port comes from the settings file.
  startServerFromConfigP: function startServerFromConfigP(configDir) {
    const Server = require('../dist')
    try {
      require('../dist/requestResponse').resetRequests()
    } catch (_e) {
      // ignore - not critical for non-test usage
    }
    require('../dist/modules').resetModuleCaches()
    process.env.SIGNALK_NODE_CONFIG_DIR = configDir
    process.env.SIGNALK_DISABLE_SERVER_UPDATES = 'true'
    return new Server({ config: {} }).start()
  },
  startServerP: function startServerP(
    port,
    enableSecurity,
    extraConfig = {},
    securityConfig,
    configDir = serverTestConfigDirectory()
  ) {
    const Server = require('../dist')
    // The requestResponse module stores requests in-memory at module scope.
    // Reset between test servers so different suites don't interfere.
    try {
      require('../dist/requestResponse').resetRequests()
    } catch (_e) {
      // ignore - not critical for non-test usage
    }
    // The npm keyword/dist-tag caches are module scope with a 60s TTL, so a
    // suite that stubs the registry would otherwise serve the previous
    // suite's live search results. Deliberately unguarded: a failure here
    // means test isolation is broken, which must surface as a setup error
    // rather than as confusing cross-suite failures later.
    require('../dist/modules').resetModuleCaches()
    const props = {
      config: JSON.parse(JSON.stringify(defaultConfig))
    }
    props.config.settings.port = port
    _.merge(props.config, extraConfig)

    if (enableSecurity) {
      props.config.settings.security = {
        strategy: './tokensecurity'
      }
      props.securityConfig = {
        ...JSON.parse(JSON.stringify(defaultSecurityConfig)),
        ...(securityConfig || {})
      }
    }

    process.env.SIGNALK_NODE_CONFIG_DIR = configDir
    process.env.SIGNALK_DISABLE_SERVER_UPDATES = 'true'

    const server = new Server(props)
    return new Promise((resolve, reject) => {
      server.start().then((s) => {
        if (enableSecurity) {
          Promise.all([
            promisify(s.app.securityStrategy.addUser)(props.securityConfig, {
              userId: LIMITED_USER_NAME,
              type: 'read',
              password: LIMITED_USER_PASSWORD
            }),
            promisify(s.app.securityStrategy.addUser)(props.securityConfig, {
              userId: WRITE_USER_NAME,
              type: 'readwrite',
              password: WRITE_USER_PASSWORD
            }),
            promisify(s.app.securityStrategy.addUser)(props.securityConfig, {
              userId: ADMIN_USER_NAME,
              type: 'admin',
              password: ADMIN_USER_PASSWORD
            }),
            promisify(s.app.securityStrategy.addUser)(props.securityConfig, {
              userId: NOPASSWORD_USER_NAME,
              type: 'admin'
            })
          ])
            .then(() => {
              resolve(s)
            })
            .catch(reject)
        } else {
          resolve(s)
        }
      })
    })
  },
  getReadOnlyToken: (server) => {
    return login(server, LIMITED_USER_NAME, LIMITED_USER_PASSWORD)
  },
  LIMITED_USER_NAME,
  LIMITED_USER_PASSWORD,
  getWriteToken: (server) => {
    return login(server, WRITE_USER_NAME, WRITE_USER_PASSWORD)
  },
  WRITE_USER_NAME,
  WRITE_USER_PASSWORD,
  getAdminToken: (server) => {
    return login(server, ADMIN_USER_NAME, ADMIN_USER_PASSWORD)
  },
  NOPASSWORD_USER_NAME,
  getToken: (server, username) => {
    const user = (server.app.securityStrategy.securityConfig.users || []).find(
      (u) => u.username === username
    )
    return jwt.sign(
      {
        id: username,
        ver: user && user.tokenVersion
      },
      server.app.securityStrategy.securityConfig.secretKey,
      {
        expiresIn: '1h'
      }
    )
  }
}

function login(server, username, password) {
  return new Promise((resolve, reject) => {
    fetch(`http://0.0.0.0:${server.app.config.settings.port}/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        username,
        password
      })
    })
      .then((result) => {
        if (result.status !== 200) {
          result.text().then((t) => {
            reject(new Error(`Login returned ${result.status}: ${t}`))
          })
        } else {
          result.json().then((json) => {
            resolve(json.token)
          })
        }
      })
      .catch(reject)
  })
}
