const chai = require('chai')
chai.Should()
chai.use(require('chai-things'))
const { freeport, SERVER_START_TIMEOUT } = require('./ts-servertestutilities')
const path = require('path')
const WebSocket = require('ws')
const jwt = require('jsonwebtoken')
const {
  startServerP,
  getReadOnlyToken,
  getWriteToken,
  getAdminToken,
  WRITE_USER_NAME,
  WRITE_USER_PASSWORD,
  LIMITED_USER_NAME,
  LIMITED_USER_PASSWORD,
  WsPromiser,
  getToken,
  NOPASSWORD_USER_NAME
} = require('./servertestutilities')

const limitedSteeringDelta = {
  updates: [
    {
      source: {
        label: 'langford-canboatjs',
        type: 'NMEA2000',
        pgn: 127245,
        src: '204'
      },
      timestamp: '2017-04-15T14:58:44.383Z',
      values: [{ path: 'steering.rudderAngle', value: 0.0081 }]
    }
  ],
  context: 'vessels.self',
  shouldSee: false
}
const openNavigationDelta = {
  updates: [
    {
      source: {
        label: 'langford-canboatjs',
        type: 'NMEA2000',
        pgn: 127251,
        src: '204'
      },
      timestamp: '2017-04-15T14:58:44.377Z',
      values: [{ path: 'navigation.rateOfTurn', value: 0.0018787187 }]
    }
  ],
  context: 'vessels.self',
  shouldSee: true
}

const metaDelta = {
  context: 'vessels.self',
  updates: [
    {
      meta: [
        {
          path: 'navigation.rateOfTurn',
          value: {
            displayName: 'Rate Of Turn'
          }
        }
      ]
    }
  ]
}

describe('Security', () => {
  let server, url, port, readToken, writeToken, adminToken, noPasswordToken
  let previousHttpRateLimits

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    previousHttpRateLimits = process.env.HTTP_RATE_LIMITS
    process.env.HTTP_RATE_LIMITS = 'api=1000,loginStatus=1000,login=1000'

    const securityConfig = {
      allowNewUserRegistration: true,
      allowDeviceAccessRequests: true,
      allow_readonly: false,
      acls: [
        {
          context: 'vessels.self',
          resources: [
            {
              paths: ['navigation.*'],
              permissions: [
                {
                  subject: 'any',
                  permission: 'read'
                },
                {
                  subject: WRITE_USER_NAME,
                  permission: 'write'
                }
              ]
            },
            {
              paths: ['steering.*'],
              permissions: [
                {
                  subject: WRITE_USER_NAME,
                  permission: 'write'
                }
              ]
            }
          ]
        }
      ]
    }
    port = await freeport()
    url = `http://0.0.0.0:${port}`

    server = await startServerP(
      port,
      true,
      {
        disableSchemaMetaDeltas: true,
        // The staleness enforcer is on by default and emits null deltas
        // for paths that go silent mid-suite, breaking assertions that
        // expect websocket silence. This suite tests ACLs, not staleness.
        settings: { enforceDataTimeouts: false }
      },
      securityConfig
    )

    readToken = await getReadOnlyToken(server)
    writeToken = await getWriteToken(server)
    adminToken = await getAdminToken(server)
    noPasswordToken = await getToken(server, NOPASSWORD_USER_NAME)
  })

  after(async function () {
    await server.stop()

    if (previousHttpRateLimits === undefined) {
      delete process.env.HTTP_RATE_LIMITS
    } else {
      process.env.HTTP_RATE_LIMITS = previousHttpRateLimits
    }
  })

  async function login(username, password) {
    const result = await fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        username,
        password
      })
    })
    if (result.status !== 200) {
      throw new Error('Login returned ' + result.status)
    }
    return result.json().then((json) => {
      return json.token
    })
  }

  it('unathorized request fails', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`)
    result.status.should.equal(401)
  })

  it('login with bad password fails', async function () {
    const result = await fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        username: 'LIMITED_USER_NAME',
        password: 'badpassword'
      })
    })
    result.status.should.equal(401)
  })

  it('login without password to user without password fails', async function () {
    const result = await fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        username: NOPASSWORD_USER_NAME
      })
    })
    result.status.should.equal(401)
  })

  it('login with incorrect password to user without password fails', async function () {
    const result = await fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        username: NOPASSWORD_USER_NAME,
        password: 'incorrect'
      })
    })
    result.status.should.equal(401)
  })

  it('login works', async function () {
    const writeUserToken = await login(WRITE_USER_NAME, WRITE_USER_PASSWORD)
    writeUserToken.length.should.equal(151)
    const limitedUserToken = await login(
      LIMITED_USER_NAME,
      LIMITED_USER_PASSWORD
    )
    limitedUserToken.length.should.equal(149)
  })

  it('login with Content-Type charset parameter returns JSON', async function () {
    // Clients like .NET StringContent, Java HttpClient and Python
    // requests(json=...) send "application/json; charset=utf-8".
    // The server must treat that the same as "application/json"
    // and return the JSON token body rather than redirecting.
    const result = await fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8'
      },
      body: JSON.stringify({
        username: WRITE_USER_NAME,
        password: WRITE_USER_PASSWORD
      }),
      redirect: 'manual'
    })
    result.status.should.equal(200)
    const json = await result.json()
    json.should.have.property('token')
    json.token.length.should.be.greaterThan(0)
  })

  it('websocket login works', async function () {
    const ws = new WebSocket(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subscribe=none`
    )
    const response = await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        ws.removeAllListeners()
      }
      const timer = setTimeout(() => {
        cleanup()
        ws.close()
        reject(new Error('Timed out waiting for ws-login-1 response'))
      }, 10000)
      ws.on('message', (msg) => {
        const data = JSON.parse(msg.toString())
        if (data.name && data.version) {
          ws.send(
            JSON.stringify({
              requestId: 'ws-login-1',
              login: {
                username: WRITE_USER_NAME,
                password: WRITE_USER_PASSWORD
              }
            })
          )
        } else if (data.requestId === 'ws-login-1') {
          cleanup()
          resolve(data)
          ws.close()
        }
      })
      ws.on('error', (err) => {
        cleanup()
        reject(err)
      })
      ws.on('close', () => {
        cleanup()
        reject(new Error('WebSocket closed before ws-login-1 response'))
      })
    })

    response.state.should.equal('COMPLETED')
    response.statusCode.should.equal(200)
    response.login.should.have.property('token')
    response.login.token.length.should.be.greaterThan(0)
  })

  it('websocket login with bad password fails', async function () {
    const ws = new WebSocket(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subscribe=none`
    )
    const response = await new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        ws.removeAllListeners()
      }
      const timer = setTimeout(() => {
        cleanup()
        ws.close()
        reject(new Error('Timed out waiting for ws-login-bad response'))
      }, 10000)
      ws.on('message', (msg) => {
        const data = JSON.parse(msg.toString())
        if (data.name && data.version) {
          ws.send(
            JSON.stringify({
              requestId: 'ws-login-bad',
              login: {
                username: WRITE_USER_NAME,
                password: 'wrongpassword'
              }
            })
          )
        } else if (data.requestId === 'ws-login-bad') {
          cleanup()
          resolve(data)
          ws.close()
        }
      })
      ws.on('error', (err) => {
        cleanup()
        reject(err)
      })
      ws.on('close', () => {
        cleanup()
        reject(new Error('WebSocket closed before ws-login-bad response'))
      })
    })

    response.state.should.equal('COMPLETED')
    response.statusCode.should.equal(401)
  })

  it('websocket login grants access for subsequent data', async function () {
    const promiser = new WsPromiser(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subscribe=none&metaDeltas=none`
    )

    try {
      // Receive hello message
      const hello = JSON.parse(await promiser.nextMsg())
      hello.should.have.property('name')

      // Login over the websocket
      await promiser.send({
        requestId: 'ws-login-data',
        login: {
          username: WRITE_USER_NAME,
          password: WRITE_USER_PASSWORD
        }
      })
      const loginResponse = JSON.parse(await promiser.nextMsg())
      loginResponse.state.should.equal('COMPLETED')
      loginResponse.statusCode.should.equal(200)
      loginResponse.login.should.have.property('token')

      // Subscribe to self after login
      await promiser.send({
        context: 'vessels.self',
        subscribe: [{ path: 'navigation.rateOfTurn' }]
      })

      // Send a delta via the authenticated websocket
      await promiser.send(openNavigationDelta)

      // Should receive the delta because we are now authenticated
      const deltaMsg = JSON.parse(await promiser.nextMsg())
      deltaMsg.should.have.property('updates')
    } finally {
      promiser.ws.close()
    }
  })

  async function formLoginWithDestination(username, password, destination) {
    const body = new URLSearchParams({
      username,
      password,
      destination
    })

    return fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      redirect: 'manual',
      body
    })
  }

  it('login redirect allows only relative destinations (blocks https://)', async function () {
    const result = await formLoginWithDestination(
      WRITE_USER_NAME,
      WRITE_USER_PASSWORD,
      'https://evil.example/phish'
    )
    result.status.should.equal(302)
    result.headers.get('location').should.equal('/')
  })

  it('login redirect allows only relative destinations (blocks //)', async function () {
    const result = await formLoginWithDestination(
      WRITE_USER_NAME,
      WRITE_USER_PASSWORD,
      '//evil.example/phish'
    )
    result.status.should.equal(302)
    result.headers.get('location').should.equal('/')
  })

  it('login redirect allows relative destinations', async function () {
    const result = await formLoginWithDestination(
      WRITE_USER_NAME,
      WRITE_USER_PASSWORD,
      '  /admin/  '
    )
    result.status.should.equal(302)
    result.headers.get('location').should.equal('/admin/')
  })

  it('authorized read works', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Cookie: `JAUTHENTICATION=${writeToken}`
      }
    })
    result.status.should.equal(200)
  })

  it('authorized read with Authorization header works', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Authorization: `JWT ${readToken}`
      }
    })
    result.status.should.equal(200)
  })

  it('authorized read with X-Authorization header works', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        'X-Authorization': `JWT ${readToken}`
      }
    })
    result.status.should.equal(200)
  })

  it('authorized read works for user without password', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Cookie: `JAUTHENTICATION=${noPasswordToken}`
      }
    })
    result.status.should.equal(200)
  })

  it('authorized read with Authorization header works for user without password', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Authorization: `JWT ${noPasswordToken}`
      }
    })
    result.status.should.equal(200)
  })

  it('authorized read with X-Authorization header works for user without password', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        'X-Authorization': `JWT ${noPasswordToken}`
      }
    })
    result.status.should.equal(200)
  })

  it('admin request fails', async function () {
    const result = await fetch(`${url}/skServer/plugins`)
    result.status.should.equal(401)
  })

  it('websocket with no token returns only hello', async function () {
    //send some data semisynchronously, so that there is data in the cache that
    //should not appear
    const writePromiser = new WsPromiser(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subsribe=none&metaDeltas=none&token=${writeToken}`
    )
    const msg = await writePromiser.nextMsg()
    JSON.parse(msg)
    await writePromiser.send(openNavigationDelta)

    const result = new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://0.0.0.0:${port}/signalk/v1/stream`)
      let msgCount = 0
      ws.on('message', (msg) => {
        const msgStr = msg.toString()
        msgCount++
        const parsed = JSON.parse(msgStr)
        if (!parsed.self) {
          reject(
            `ws returned non-hello data:${msgStr} with allow_readonly set to false`
          )
        }
      })
      ws.on('connect', () => {
        // send some data now that non-authenticated client is connected
        writePromiser.send(openNavigationDelta)
      })
      setTimeout(() => {
        if (msgCount > 1) {
          reject(
            `ws returned ${msgCount} messages, expected only hello with allow_readonly set to false`
          )
        } else {
          resolve()
        }
      }, 100)
    })
    return result
  })

  it('websocket with mangled token returns 401', async () => {
    console.log(readToken)
    return fetch(`${url}/signalk/v1/stream`, {
      headers: {
        Authorization: `JWT ${readToken.substring(0, readToken.length - 1)}`
      }
    }).then((response) => response.status.should.equal(401))
  })

  it('websocket with invalid token returns 401', async () =>
    fetch(`${url}/signalk/v1/stream`, {
      headers: {
        Authorization: `JWT ${readToken[0] + 1}${readToken.substring(1)}`
      }
    }).then((response) => response.status.should.equal(401)))

  it('websockets acls work', async function () {
    const readPromiser = new WsPromiser(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subsribe=all&metaDeltas=none&token=${readToken}`
    )
    let msg = await readPromiser.nextMsg()
    JSON.parse(msg)

    const writePromiser = new WsPromiser(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subsribe=none&metaDeltas=none&token=${writeToken}`
    )
    msg = await writePromiser.nextMsg()
    JSON.parse(msg)

    const failingReadPromise = readPromiser.nextMsg()
    await writePromiser.send(limitedSteeringDelta)
    const failingResult = await failingReadPromise
    failingResult.should.equal('timeout')

    const succeedingReadPromise = readPromiser.nextMsg()
    await writePromiser.send(openNavigationDelta)
    const succeedingResult = await succeedingReadPromise
    succeedingResult.should.not.equal('timeout')

    const d = JSON.parse(succeedingResult)
    d.updates.length.should.equal(1)
    d.updates[0].values.length.should.equal(1)
    d.updates[0].values[0].path.should.equal(
      openNavigationDelta.updates[0].values[0].path
    )
  })

  it('sending meta works', async function () {
    const readPromiser = new WsPromiser(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subsribe=all&metaDeltas=none&token=${readToken}`
    )
    let msg = await readPromiser.nextMsg()
    JSON.parse(msg)

    const writePromiser = new WsPromiser(
      `ws://0.0.0.0:${port}/signalk/v1/stream?subsribe=none&metaDeltas=none&token=${writeToken}`
    )
    msg = await writePromiser.nextMsg()
    JSON.parse(msg)

    const succeedingReadPromise = readPromiser.nextMsg()
    await writePromiser.send(metaDelta)
    const succeedingResult = await succeedingReadPromise
    succeedingResult.should.not.equal('timeout')

    console.log(succeedingResult)
    const d = JSON.parse(succeedingResult)
    d.updates.length.should.equal(1)
    d.updates[0].meta.length.should.equal(1)
    d.updates[0].meta[0].path.should.equal(metaDelta.updates[0].meta[0].path)
  })

  it('REST acls work', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Cookie: `JAUTHENTICATION=${readToken}`
      }
    })
    result.status.should.equal(200)
    const json = await result.json()
    json.should.not.have.nested.property('steering.rudderAngle')
    json.should.have.nested.property('navigation.rateOfTurn')
  })

  it('logout works', async function () {
    const result = await fetch(`${url}/signalk/v1/auth/logout`, {
      method: 'PUT',
      credentials: 'include'
    })
    result.status.should.equal(200)
    result.headers.get('set-cookie').startsWith('JAUTHENTICATION=;').should.be
      .true
  })

  it('request after logout fails', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {})
    result.status.should.equal(401)
  })

  it('expired token returns 401 and clears cookie', async function () {
    const secretKey = server.app.securityStrategy.securityConfig.secretKey
    const expiredToken = jwt.sign({ id: LIMITED_USER_NAME }, secretKey, {
      expiresIn: '-1s'
    })
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Cookie: `JAUTHENTICATION=${expiredToken}`
      }
    })
    result.status.should.equal(401)
    const setCookie = result.headers.get('set-cookie')
    setCookie.should.be.a('string')
    setCookie.startsWith('JAUTHENTICATION=;').should.be.true
  })

  it('malformed token returns 401 and clears cookie', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Cookie: 'JAUTHENTICATION=not.a.valid.jwt.token'
      }
    })
    result.status.should.equal(401)
    const setCookie = result.headers.get('set-cookie')
    setCookie.should.be.a('string')
    setCookie.startsWith('JAUTHENTICATION=;').should.be.true
  })

  it('garbage token returns 401 and clears cookie', async function () {
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Cookie: 'JAUTHENTICATION=totalgarbage'
      }
    })
    result.status.should.equal(401)
    const setCookie = result.headers.get('set-cookie')
    setCookie.should.be.a('string')
    setCookie.startsWith('JAUTHENTICATION=;').should.be.true
  })

  it('token signed with wrong secret returns 401 and clears cookie', async function () {
    const wrongToken = jwt.sign({ id: LIMITED_USER_NAME }, 'wrong-secret-key', {
      expiresIn: '1h'
    })
    const result = await fetch(`${url}/signalk/v1/api/vessels/self`, {
      headers: {
        Cookie: `JAUTHENTICATION=${wrongToken}`
      }
    })
    result.status.should.equal(401)
    const setCookie = result.headers.get('set-cookie')
    setCookie.should.be.a('string')
    setCookie.startsWith('JAUTHENTICATION=;').should.be.true
  })

  it('Device access request and approval works', async function () {
    let result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        clientId: '1235-45653-343453',
        description: 'My Awesome Sensor',
        permissions: 'readwrite'
      })
    })
    result.status.should.equal(202)
    const requestJson = await result.json()
    requestJson.should.have.property('requestId')
    requestJson.should.have.property('href')

    result = await fetch(`${url}${requestJson.href}`)
    result.status.should.equal(200)
    let json = await result.json()
    json.should.have.property('state')
    json.state.should.equal('PENDING')
    json.should.have.property('requestId')

    result = await fetch(
      `${url}/skServer/security/access/requests/1235-45653-343453/approved`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `JAUTHENTICATION=${adminToken}`
        },
        body: JSON.stringify({
          expiration: '1y',
          permissions: 'readwrite'
        })
      }
    )
    result.status.should.equal(200)

    result = await fetch(`${url}${requestJson.href}`)
    result.status.should.equal(200)
    json = await result.json()
    json.should.have.property('state')
    json.state.should.equal('COMPLETED')
    json.should.have.property('accessRequest')
    json.accessRequest.should.have.property('permission')
    json.accessRequest.permission.should.equal('APPROVED')
    json.accessRequest.should.have.property('token')

    result = await fetch(`${url}/skServer/security/devices`, {
      headers: {
        Cookie: `JAUTHENTICATION=${adminToken}`
      }
    })
    result.status.should.equal(200)
    json = await result.json()
    json.length.should.equal(1)
    json[0].should.have.property('clientId')
    json[0].clientId.should.equal('1235-45653-343453')
    json[0].permissions.should.equal('readwrite')
    json[0].description.should.equal('My Awesome Sensor')
  })

  it('Device access request and denial works', async function () {
    let result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        clientId: '1235-45653-343455',
        description: 'My Awesome Sensor',
        permissions: 'readwrite'
      })
    })
    result.status.should.equal(202)
    const requestJson = await result.json()
    requestJson.should.have.property('requestId')
    requestJson.should.have.property('href')

    result = await fetch(`${url}${requestJson.href}`)
    result.status.should.equal(200)
    let json = await result.json()
    json.should.have.property('state')
    json.state.should.equal('PENDING')

    result = await fetch(
      `${url}/skServer/security/access/requests/1235-45653-343455/denied`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `JAUTHENTICATION=${adminToken}`
        },
        body: JSON.stringify({
          expiration: '1y',
          permissions: 'readwrite'
        })
      }
    )
    result.status.should.equal(200)

    result = await fetch(`${url}${requestJson.href}`)
    json = await result.json()
    json.should.have.property('state')
    json.state.should.equal('COMPLETED')
    json.should.have.property('accessRequest')
    json.accessRequest.should.have.property('permission')
    json.accessRequest.permission.should.equal('DENIED')

    result = await fetch(`${url}/skServer/security/devices`, {
      headers: {
        Cookie: `JAUTHENTICATION=${adminToken}`
      }
    })
    json = await result.json()
    json.length.should.equal(1)
  })

  it('should reject access requests > 10kb', async function () {
    const largeDescription = 'a'.repeat(10 * 1024)
    const res = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'device-large',
        description: largeDescription
      })
    })
    res.status.should.equal(413)
  })

  it('should reject access request with invalid permissions', async function () {
    const result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'device-invalid-perm',
        description: 'Bad Sensor',
        permissions: 'badvalue'
      })
    })
    result.status.should.equal(400)
  })

  it('should reject approval with invalid permissions', async function () {
    let result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'device-invalid-approve',
        description: 'Another Sensor'
      })
    })
    result.status.should.equal(202)

    result = await fetch(
      `${url}/skServer/security/access/requests/device-invalid-approve/approved`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `JAUTHENTICATION=${adminToken}`
        },
        body: JSON.stringify({
          expiration: '1y',
          permissions: 'badvalue'
        })
      }
    )
    result.status.should.equal(500)
  })

  it('User registration request and approval works', async function () {
    const testUserId = 'newuser@test.com'
    const testPassword = 'testpassword123'

    let result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        userId: testUserId,
        password: testPassword
      })
    })
    result.status.should.equal(202)
    const requestJson = await result.json()
    requestJson.should.have.property('requestId')
    requestJson.should.have.property('href')
    requestJson.state.should.equal('PENDING')

    result = await fetch(`${url}${requestJson.href}`)
    result.status.should.equal(200)
    let json = await result.json()
    json.should.have.property('state')
    json.state.should.equal('PENDING')

    result = await fetch(
      `${url}/skServer/security/access/requests/${encodeURIComponent(testUserId)}/approved`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `JAUTHENTICATION=${adminToken}`
        },
        body: JSON.stringify({
          permissions: 'readonly'
        })
      }
    )
    result.status.should.equal(200)

    result = await fetch(`${url}${requestJson.href}`)
    result.status.should.equal(200)
    json = await result.json()
    json.should.have.property('state')
    json.state.should.equal('COMPLETED')
    json.should.have.property('accessRequest')
    json.accessRequest.should.have.property('permission')
    json.accessRequest.permission.should.equal('APPROVED')

    const loginResult = await fetch(`${url}/signalk/v1/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        username: testUserId,
        password: testPassword
      })
    })
    loginResult.status.should.equal(200)
    const loginJson = await loginResult.json()
    loginJson.should.have.property('token')
  })

  it('Admin adding duplicate user fails', async function () {
    const result = await fetch(
      `${url}/skServer/security/users/${WRITE_USER_NAME}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `JAUTHENTICATION=${adminToken}`
        },
        body: JSON.stringify({ password: 'test', type: 'readwrite' })
      }
    )
    result.status.should.equal(400)
    const text = await result.text()
    text.should.equal('User already exists')
  })

  it('User registration fails for existing user', async function () {
    const result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        userId: WRITE_USER_NAME,
        password: 'anypassword'
      })
    })
    result.status.should.equal(400)
    const json = await result.json()
    json.message.should.equal('User already exists')
  })
  it('Device access request with unsafe clientId fails', async function () {
    for (const clientId of ['../../outside', 'a\\b', '..']) {
      const result = await fetch(`${url}/signalk/v1/access/requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientId, description: 'Traversal Sensor' })
      })
      result.status.should.equal(400)
      const json = await result.json()
      json.message.should.contain('Identifier must not')
    }
  })

  it('User registration with unsafe userId fails', async function () {
    const result = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '../../outside', password: 'secret' })
    })
    result.status.should.equal(400)
    const json = await result.json()
    json.message.should.contain('Identifier must not')
  })

  it('Admin adding user with unsafe username fails', async function () {
    const result = await fetch(
      `${url}/skServer/security/users/${encodeURIComponent('../outside')}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: `JAUTHENTICATION=${adminToken}`
        },
        body: JSON.stringify({ password: 'test', type: 'readwrite' })
      }
    )
    result.status.should.equal(400)
    const text = await result.text()
    text.should.contain('Identifier must not')
  })
})

describe('Access Request Limit', () => {
  let server, url, port
  let previousHttpRateLimits

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    previousHttpRateLimits = process.env.HTTP_RATE_LIMITS
    process.env.HTTP_RATE_LIMITS = 'api=1000,loginStatus=1000'

    port = await freeport()
    url = `http://0.0.0.0:${port}`
    const securityConfig = {
      allowNewUserRegistration: true,
      allowDeviceAccessRequests: true
    }
    server = await startServerP(port, true, {}, securityConfig)
  })

  after(async function () {
    await server.stop()

    if (previousHttpRateLimits === undefined) {
      delete process.env.HTTP_RATE_LIMITS
    } else {
      process.env.HTTP_RATE_LIMITS = previousHttpRateLimits
    }
  })

  it('should limit pending access requests to 100', async function () {
    this.timeout(20000)
    const requests = []
    for (let i = 0; i < 100; i++) {
      requests.push(
        fetch(`${url}/signalk/v1/access/requests`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId: `device-${i}`,
            description: `Device ${i}`
          })
        })
      )
    }

    await Promise.all(requests)

    const res = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: 'device-101',
        description: 'Device 101'
      })
    })

    res.status.should.equal(503)
  })
})

describe('Access Request IP reporting', () => {
  let server, url, port
  let previousHttpRateLimits

  beforeEach(async function () {
    previousHttpRateLimits = process.env.HTTP_RATE_LIMITS
    process.env.HTTP_RATE_LIMITS = 'api=1000,loginStatus=1000'
    port = await freeport()
    url = `http://0.0.0.0:${port}`
  })

  afterEach(async function () {
    await server.stop()
    if (previousHttpRateLimits === undefined) {
      delete process.env.HTTP_RATE_LIMITS
    } else {
      process.env.HTTP_RATE_LIMITS = previousHttpRateLimits
    }
  })

  it('without trustProxy setting the ip address reported is not from x-forwarded-for', async function () {
    const securityConfig = {
      allowDeviceAccessRequests: true
    }
    server = await startServerP(port, true, {}, securityConfig)

    const res = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '1.2.3.4'
      },
      body: JSON.stringify({
        clientId: 'device-no-trust',
        description: 'Device No Trust'
      })
    })
    res.status.should.equal(202)
    const requestJson = await res.json()

    const requestRes = await fetch(`${url}${requestJson.href}`)
    const json = await requestRes.json()
    json.ip.should.not.equal('1.2.3.4')
  })

  it('with trustProxy: true the ip address reported is from x-forwarded-for', async function () {
    const securityConfig = {
      allowDeviceAccessRequests: true
    }
    server = await startServerP(
      port,
      true,
      { settings: { trustProxy: true } },
      securityConfig
    )

    const res = await fetch(`${url}/signalk/v1/access/requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '1.2.3.4'
      },
      body: JSON.stringify({
        clientId: 'device-trust',
        description: 'Device Trust'
      })
    })
    res.status.should.equal(202)
    const requestJson = await res.json()

    const requestRes = await fetch(`${url}${requestJson.href}`)
    const json = await requestRes.json()
    json.ip.should.equal('1.2.3.4')
  })
})

describe('WS Access Request IP reporting', () => {
  let server, port
  let previousHttpRateLimits

  beforeEach(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    previousHttpRateLimits = process.env.HTTP_RATE_LIMITS
    process.env.HTTP_RATE_LIMITS = 'api=1000,loginStatus=1000'
    port = await freeport()
  })

  afterEach(async function () {
    await server.stop()
    if (previousHttpRateLimits === undefined) {
      delete process.env.HTTP_RATE_LIMITS
    } else {
      process.env.HTTP_RATE_LIMITS = previousHttpRateLimits
    }
  })

  it('without trustProxy setting the ip address reported is not from x-forwarded-for', async function () {
    const securityConfig = {
      allowDeviceAccessRequests: true
    }
    server = await startServerP(port, true, {}, securityConfig)

    const response = await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://0.0.0.0:${port}/signalk/v1/stream?subscribe=none`,
        {
          headers: { 'X-Forwarded-For': '1.2.3.4' }
        }
      )
      ws.on('message', (msg) => {
        const msgStr = msg.toString()
        const data = JSON.parse(msgStr)
        if (data.requestId) {
          resolve(data)
          ws.close()
        } else if (data.name && data.version) {
          ws.send(
            JSON.stringify({
              accessRequest: {
                clientId: 'ws-device-no-trust',
                description: 'WS Device No Trust'
              }
            })
          )
        }
      })
      ws.on('error', reject)
    })

    response.ip.should.not.equal('1.2.3.4')
  })

  it('with trustProxy: true the ip address reported is from x-forwarded-for', async function () {
    const securityConfig = {
      allowDeviceAccessRequests: true
    }
    server = await startServerP(
      port,
      true,
      { settings: { trustProxy: true } },
      securityConfig
    )

    const response = await new Promise((resolve, reject) => {
      const ws = new WebSocket(
        `ws://0.0.0.0:${port}/signalk/v1/stream?subscribe=none`,
        {
          headers: { 'X-Forwarded-For': '1.2.3.4' }
        }
      )
      ws.on('message', (msg) => {
        const msgStr = msg.toString()
        const data = JSON.parse(msgStr)
        if (data.requestId) {
          resolve(data)
          ws.close()
        } else if (data.name && data.version) {
          ws.send(
            JSON.stringify({
              accessRequest: {
                clientId: 'ws-device-trust',
                description: 'WS Device Trust'
              }
            })
          )
        }
      })
      ws.on('error', reject)
    })

    response.ip.should.equal('1.2.3.4')
  })
})

describe('Plugin route permissions', () => {
  let server, url, port, readToken, writeToken, adminToken
  let previousHttpRateLimits

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    previousHttpRateLimits = process.env.HTTP_RATE_LIMITS
    process.env.HTTP_RATE_LIMITS = 'api=1000,loginStatus=1000,login=1000'

    port = await freeport()
    url = `http://0.0.0.0:${port}`

    server = await startServerP(
      port,
      true,
      {
        disableSchemaMetaDeltas: true,
        settings: { interfaces: { plugins: true } }
      },
      undefined,
      path.join(__dirname, 'plugin-test-config')
    )

    readToken = await getReadOnlyToken(server)
    writeToken = await getWriteToken(server)
    adminToken = await getAdminToken(server)
  })

  after(async function () {
    if (server) {
      await server.stop()
    }
    if (previousHttpRateLimits === undefined) {
      delete process.env.HTTP_RATE_LIMITS
    } else {
      process.env.HTTP_RATE_LIMITS = previousHttpRateLimits
    }
  })

  it('admin can access undeclared plugin route', async function () {
    const result = await fetch(`${url}/plugins/testplugin/demopluginGet`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })
    result.status.should.equal(200)
  })

  it('readwrite user is denied undeclared plugin route', async function () {
    const result = await fetch(`${url}/plugins/testplugin/demopluginGet`, {
      headers: { Authorization: `Bearer ${writeToken}` }
    })
    result.status.should.equal(401)
  })

  it('readonly user is denied undeclared plugin route', async function () {
    const result = await fetch(`${url}/plugins/testplugin/demopluginGet`, {
      headers: { Authorization: `Bearer ${readToken}` }
    })
    result.status.should.equal(401)
  })

  it('readonly user can access route declared as readonly', async function () {
    const result = await fetch(`${url}/plugins/testplugin/readonlyData`, {
      headers: { Authorization: `Bearer ${readToken}` }
    })
    result.status.should.equal(200)
    const body = await result.json()
    body.data.should.equal('readonly ok')
  })

  it('readwrite user can access route declared as readwrite', async function () {
    const result = await fetch(`${url}/plugins/testplugin/writeData`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${writeToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ value: 1 })
    })
    result.status.should.equal(200)
    const body = await result.json()
    body.data.should.equal('write ok')
  })

  it('readonly user is denied route declared as readwrite', async function () {
    const result = await fetch(`${url}/plugins/testplugin/writeData`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${readToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ value: 1 })
    })
    result.status.should.equal(401)
  })

  it('unauthenticated request is denied readonly plugin route', async function () {
    const result = await fetch(`${url}/plugins/testplugin/readonlyData`)
    result.status.should.equal(401)
  })

  it('readonly user can access parameterized route declared as readonly', async function () {
    const result = await fetch(
      `${url}/plugins/testplugin/sensorData/temperature`,
      { headers: { Authorization: `Bearer ${readToken}` } }
    )
    result.status.should.equal(200)
    const body = await result.json()
    body.sensor.should.equal('temperature')
  })

  it('admin-only route registered before a readonly pattern', async function () {
    const r = await fetch(`${url}/plugins/testplugin/sensorData/secret`, {
      headers: { Authorization: `Bearer ${readToken}` }
    })
    r.status.should.equal(401)
  })

  it('admin can still access an admin-only route registered before a readonly pattern', async function () {
    const r = await fetch(`${url}/plugins/testplugin/sensorData/secret`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })
    r.status.should.equal(200)
  })

  for (const [route, label] of [
    ['viaRoute', 'route()'],
    ['viaAll', 'all()'],
    ['viaRouteAll', 'route().all()'],
    ['partial', 'a handler list that throws part way']
  ]) {
    it(`admin-only route registered with ${label} stays admin-only`, async function () {
      const asReadonly = await fetch(
        `${url}/plugins/testplugin/sensorData/${route}`,
        { headers: { Authorization: `Bearer ${readToken}` } }
      )
      asReadonly.status.should.equal(401)
      const asAdmin = await fetch(
        `${url}/plugins/testplugin/sensorData/${route}`,
        { headers: { Authorization: `Bearer ${adminToken}` } }
      )
      asAdmin.status.should.equal(200)
    })
  }

  it('a registration without handlers does not make the path admin-only', async function () {
    const r = await fetch(`${url}/plugins/testplugin/sensorData/none`, {
      headers: { Authorization: `Bearer ${readToken}` }
    })
    r.status.should.equal(200)
    const body = await r.json()
    body.sensor.should.equal('none')
  })

  it('readonly pattern registered first still serves a path an admin-only route registers later', async function () {
    const r = await fetch(`${url}/plugins/testplugin/sensorData/late`, {
      headers: { Authorization: `Bearer ${readToken}` }
    })
    r.status.should.equal(200)
    const body = await r.json()
    body.sensor.should.equal('late')
  })

  it('reserved config route cannot be downgraded via access()', async function () {
    const asReadonly = await fetch(`${url}/plugins/testplugin/config`, {
      headers: { Authorization: `Bearer ${readToken}` }
    })
    asReadonly.status.should.equal(401)

    const asAdmin = await fetch(`${url}/plugins/testplugin/config`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    })
    asAdmin.status.should.equal(200)
  })
})
