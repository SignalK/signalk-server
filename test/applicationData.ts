import chai from 'chai'
// @ts-expect-error no type declarations available
import chaiThings from 'chai-things'
// @ts-expect-error no type declarations available
import chaiJsonEqual from 'chai-json-equal'
import { strict as assert } from 'assert'
import fs from 'fs'
import http from 'http'
import path from 'path'
import { rimraf } from 'rimraf'
import { freeport } from './ts-servertestutilities'
import {
  startServerP,
  getReadOnlyToken,
  getWriteToken,
  getAdminToken,
  getToken
} from './servertestutilities'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
;(chai as any).Should()
chai.use(chaiThings)
chai.use(chaiJsonEqual)

const APP_ID = 'testApplication'
const APP_VERSION = '1.0.0'

interface TestCase {
  appid: string
  version: string
  settings: { something: number; sometingElse: string }
}

const tests: TestCase[] = [
  {
    appid: 'testApplication',
    version: '1.0.0',
    settings: {
      something: 100,
      sometingElse: 'hello'
    }
  },
  {
    appid: 'testApplication',
    version: '1.1.1',
    settings: {
      something: 111,
      sometingElse: 'hello 111'
    }
  },
  {
    appid: 'anotherApplication',
    version: '2.0.0',
    settings: {
      something: 200,
      sometingElse: 'hello 200'
    }
  }
]

describe('Application Data', () => {
  let url: string
  let port: number
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any
  let adminToken: string
  let writeToken: string
  let readToken: string
  let readHeaders: Record<string, string>
  let writeHeaders: Record<string, string>
  let adminHeaders: Record<string, string>

  before(async function () {
    this.timeout(60000)
    port = await freeport()
    url = `http://0.0.0.0:${port}`

    server = await startServerP(port, true)
    readToken = await getReadOnlyToken(server)
    writeToken = await getWriteToken(server)
    adminToken = await getAdminToken(server)

    readHeaders = { Cookie: `JAUTHENTICATION=${readToken}` }
    writeHeaders = { Cookie: `JAUTHENTICATION=${writeToken}` }
    adminHeaders = { Cookie: `JAUTHENTICATION=${adminToken}` }
  })

  beforeEach(async () => {
    await rimraf(
      path.join(
        process.env.SIGNALK_NODE_CONFIG_DIR as string,
        'applicationData'
      )
    )
  })

  after(async () => {
    if (server) {
      await server.stop()
    }
  })

  const configDir = () =>
    path.resolve(process.env.SIGNALK_NODE_CONFIG_DIR as string)

  async function post(globalOrUser: boolean, token: string, expected: number) {
    for (const test of tests) {
      const reqUrl = globalOrUser
        ? `${url}/signalk/v1/applicationData/global/${test.appid}/${test.version}`
        : `${url}/signalk/v1/applicationData/user/${test.appid}/${test.version}`
      let result = await fetch(reqUrl, {
        method: 'POST',
        headers: {
          Cookie: `JAUTHENTICATION=${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(test.settings)
      })
      result.status.should.equal(expected)

      if (globalOrUser) {
        result = await fetch(reqUrl, {
          headers: {
            ...adminHeaders,
            'Content-Type': 'application/json'
          }
        })
        result.status.should.equal(200)
        const data = await result.json()
        if (expected !== 200) {
          data.should.not.jsonEqual(test.settings)
        } else {
          data.should.jsonEqual(test.settings)
        }
      }
    }
  }

  function readUserData(test: TestCase, userName: string) {
    const userPath = path.join(
      process.env.SIGNALK_NODE_CONFIG_DIR as string,
      'applicationData',
      'users',
      userName,
      test.appid,
      `${test.version}.json`
    )

    if (fs.existsSync(userPath)) {
      return JSON.parse(fs.readFileSync(userPath, 'utf8'))
    } else {
      return null
    }
  }

  // fetch normalizes dot segments in URLs, so encoded traversal needs a raw
  // http request to reach the server unchanged.
  function rawStatus(
    method: string,
    pathname: string,
    headers: Record<string, string>,
    body?: object
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path: pathname,
          headers: { ...headers, 'Content-Type': 'application/json' }
        },
        (response) => {
          response.resume()
          response.on('end', () => resolve(response.statusCode ?? 0))
        }
      )
      request.on('error', reject)
      request.end(body ? JSON.stringify(body) : undefined)
    })
  }

  it('invalid appid or version fails', async function () {
    async function fail(appid: string, version: string) {
      const result = await fetch(
        `${url}/signalk/v1/applicationData/global/${appid}/${version}`,
        { headers: readHeaders }
      )
      result.status.should.equal(400)
    }

    await fail(encodeURIComponent('foo/bar'), '1.0')
    await fail('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '1.0')
    await fail('validApp', 'a.b.c')

    const encodedTraversalStatus = await rawStatus(
      'GET',
      '/signalk/v1/applicationData/global/%2e%2e/1.0.0',
      readHeaders
    )
    encodedTraversalStatus.should.equal(400)

    const encodedListTraversalStatus = await rawStatus(
      'GET',
      '/signalk/v1/applicationData/global/%2e%2e',
      readHeaders
    )
    encodedListTraversalStatus.should.equal(400)
  })

  it('rejects encoded traversal in user appid', async function () {
    ;(
      await rawStatus(
        'POST',
        '/signalk/v1/applicationData/user/%2e%2e/1.0.0',
        writeHeaders,
        { a: 1 }
      )
    ).should.equal(400)
    ;(
      await rawStatus(
        'GET',
        '/signalk/v1/applicationData/user/%2e%2e',
        writeHeaders
      )
    ).should.equal(400)
    fs.existsSync(
      path.join(configDir(), 'applicationData', 'users', '1.0.0.json')
    ).should.equal(false)
  })

  it('rejects user identifiers that escape the users directory', async function () {
    // A sibling directory sharing the config directory's name as a prefix
    // must not pass a containment check.
    const siblingName = `${path.basename(configDir())}-sibling`
    const siblingDir = path.join(path.dirname(configDir()), siblingName)
    const userIds = [`../../../${siblingName}`, '../../..']
    const users = server.app.securityStrategy.securityConfig.users
    users.push(...userIds.map((username) => ({ username, type: 'readwrite' })))

    try {
      const siblingHeaders = {
        Cookie: `JAUTHENTICATION=${getToken(server, userIds[0])}`
      }
      ;(
        await rawStatus(
          'POST',
          '/signalk/v1/applicationData/user/app/1.0.0',
          siblingHeaders,
          { a: 1 }
        )
      ).should.equal(400)
      fs.existsSync(siblingDir).should.equal(false)

      const parentHeaders = {
        Cookie: `JAUTHENTICATION=${getToken(server, userIds[1])}`
      }
      ;(
        await rawStatus(
          'GET',
          `/signalk/v1/applicationData/user/${path.basename(configDir())}`,
          parentHeaders
        )
      ).should.equal(400)
    } finally {
      server.app.securityStrategy.securityConfig.users = users.filter(
        (user: { username: string }) => !userIds.includes(user.username)
      )
      fs.rmSync(siblingDir, { recursive: true, force: true })
    }
  })

  it('fetch global returns empty data', async function () {
    const result = await fetch(
      `${url}/signalk/v1/applicationData/global/${APP_ID}/:${APP_VERSION}`,
      { headers: readHeaders }
    )
    result.status.should.equal(200)
    const data = await result.json()
    data.should.jsonEqual({})
  })

  it('post global fails readonly user', async function () {
    await post(true, readToken, 401)
  })

  it('post global fails write user', async function () {
    await post(true, writeToken, 401)
  })

  it('post global works admin user', async function () {
    await post(true, adminToken, 200)
  })

  it('post user data fails readonly user', async function () {
    await post(false, readToken, 401)
    for (const test of tests) {
      const data = readUserData(test, 'testuser')
      assert(data === null)
    }
  })

  it('post user data works', async function () {
    await post(false, writeToken, 200)
    for (const test of tests) {
      const data = readUserData(test, 'writeuser')
      assert(data !== null)
      data.should.jsonEqual(test.settings)
    }
  })

  it('json patch works', async function () {
    for (const test of tests) {
      let result = await fetch(
        `${url}/signalk/v1/applicationData/user/${test.appid}/${test.version}`,
        {
          method: 'POST',
          headers: {
            ...writeHeaders,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify([
            { op: 'add', path: '/testing', value: test.settings.something }
          ])
        }
      )
      result.status.should.equal(200)

      result = await fetch(
        `${url}/signalk/v1/applicationData/user/${test.appid}/${test.version}/testing`,
        {
          headers: {
            ...writeHeaders,
            'Content-Type': 'application/json'
          }
        }
      )
      result.status.should.equal(200)
      const data = await result.json()
      data.should.equal(test.settings.something)
    }
  })

  describe('json patch that cannot apply', () => {
    const [test] = tests
    const userUrl = () =>
      `${url}/signalk/v1/applicationData/user/${test.appid}/${test.version}`

    const patch = (operations: object[]) =>
      fetch(userUrl(), {
        method: 'POST',
        headers: { ...writeHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(operations)
      })

    beforeEach(async () => {
      const result = await fetch(userUrl(), {
        method: 'POST',
        headers: { ...writeHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify(test.settings)
      })
      result.status.should.equal(200)
    })

    it('answers 409 to a failed test and changes nothing', async function () {
      const result = await patch([
        { op: 'test', path: '/something', value: test.settings.something + 1 },
        { op: 'replace', path: '/something', value: 0 }
      ])
      result.status.should.equal(409)
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })

    it('answers 409 to a missing target and changes nothing', async function () {
      const result = await patch([
        { op: 'replace', path: '/something', value: 0 },
        { op: 'remove', path: '/missing' }
      ])
      result.status.should.equal(409)
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })

    it('answers 400 to a malformed patch', async function () {
      const result = await patch([{ op: 'rename', path: '/something' }])
      result.status.should.equal(400)
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })

    it('answers 400 to an operation of the wrong shape', async function () {
      for (const operation of [
        null,
        { op: 'replace', path: 1, value: 0 },
        { op: 'copy', from: 1, path: '/copied' }
      ]) {
        const result = await patch([operation as object])
        result.status.should.equal(400)
      }
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })

    it('answers 400 to an operation json-patch does not support', async function () {
      for (const op of ['toString', 'constructor']) {
        const result = await patch([{ op, path: '/something' }])
        result.status.should.equal(400)
      }
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })

    it('answers 400 to a root document that is not an object', async function () {
      for (const value of [5, null, []]) {
        const result = await patch([{ op: 'replace', path: '', value }])
        result.status.should.equal(400)
      }
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })

    it('saves a whole document replaced at the root path', async function () {
      const replaced = { replaced: true }
      const result = await patch([{ op: 'replace', path: '', value: replaced }])
      result.status.should.equal(200)
      readUserData(test, 'writeuser').should.jsonEqual(replaced)
    })

    const save = async (document: object) => {
      const result = await patch(document as object[])
      result.status.should.equal(200)
    }

    // Case 1: a path through a number
    it('answers 409 to a path through a number', async function () {
      for (const operation of [
        { op: 'add', path: '/something/child', value: 1 },
        { op: 'remove', path: '/something/child' },
        { op: 'copy', from: '/something/child', path: '/copied' }
      ]) {
        const result = await patch([operation])
        result.status.should.equal(409)
      }
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })

    // Case 2: copy or move to the root path
    it('replaces the document on copy or move to the root', async function () {
      for (const op of ['copy', 'move']) {
        await save({ something: { a: 1 } })
        const result = await patch([{ op, from: '/something', path: '' }])
        result.status.should.equal(200)
        readUserData(test, 'writeuser').should.jsonEqual({ a: 1 })
      }
    })

    // Case 3: move into its own child
    it('answers 400 to a move into its own child', async function () {
      const document = { arr: [{ a: 1 }, { b: 2 }] }
      await save(document)
      const result = await patch([
        { op: 'move', from: '/arr/0', path: '/arr/0/x' }
      ])
      result.status.should.equal(400)
      readUserData(test, 'writeuser').should.jsonEqual(document)
    })

    // Case 4: invalid array index after a conflict
    it('answers 400 to an invalid index after a conflict', async function () {
      const document = { arr: [1, 2] }
      await save(document)
      const result = await patch([
        { op: 'test', path: '/arr/0', value: 99 },
        { op: 'add', path: '/arr/abc', value: 3 }
      ])
      result.status.should.equal(400)
      readUserData(test, 'writeuser').should.jsonEqual(document)
    })

    it('answers 400 to a copy or move that leaves no object', async function () {
      for (const op of ['copy', 'move']) {
        const result = await patch([{ op, from: '/something', path: '' }])
        result.status.should.equal(400)
      }
      readUserData(test, 'writeuser').should.jsonEqual(test.settings)
    })
  })

  it('rejects prototype pollution via path in add', async function () {
    const result = await fetch(
      `${url}/signalk/v1/applicationData/global/${APP_ID}/${APP_VERSION}`,
      {
        method: 'POST',
        headers: {
          ...adminHeaders,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify([
          { op: 'add', path: '/__proto__/polluted', value: 'hacked' }
        ])
      }
    )
    result.status.should.equal(400)
  })

  it('rejects prototype read via from in copy', async function () {
    const result = await fetch(
      `${url}/signalk/v1/applicationData/global/${APP_ID}/${APP_VERSION}`,
      {
        method: 'POST',
        headers: {
          ...adminHeaders,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify([
          { op: 'copy', from: '/__proto__/toString', path: '/stolen' }
        ])
      }
    )
    result.status.should.equal(400)
  })

  it('rejects prototype read via from in move', async function () {
    const result = await fetch(
      `${url}/signalk/v1/applicationData/global/${APP_ID}/${APP_VERSION}`,
      {
        method: 'POST',
        headers: {
          ...adminHeaders,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify([
          { op: 'move', from: '/__proto__/constructor', path: '/stolen' }
        ])
      }
    )
    result.status.should.equal(400)
  })
})
