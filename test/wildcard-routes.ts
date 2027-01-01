import { expect } from 'chai'
import express, { Express, RequestHandler } from 'express'
import { AddressInfo } from 'net'
import { wildcard, wildcardParams } from '../src/wildcardRoutes'

// express-5 is express 5 installed under an alias, so it has no types of its own
// eslint-disable-next-line @typescript-eslint/no-require-imports
const express5: typeof express = require('express-5')

type Register = (app: Express, record: (kind: string) => RequestHandler) => void

// What each matching layer sees, so routing under the RegExp can be
// compared with Express 4 routing under its own `<head>*` string.
async function routed(
  createApp: () => Express,
  register: Register,
  requests: [string, string][]
): Promise<string[]> {
  const app = createApp()
  const seen: string[] = []
  register(app, (kind) => (req, _res, next) => {
    seen.push(
      JSON.stringify([
        kind,
        req.method,
        req.originalUrl,
        req.baseUrl,
        req.url,
        req.path,
        kind === USE_WITHOUT_PARAMS ? null : { ...req.params }
      ])
    )
    next()
  })
  app.use((_req, res) => {
    res.end()
  })
  const server = app.listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  const { port } = server.address() as AddressInfo
  try {
    for (const [method, url] of requests) {
      await (await fetch(`http://127.0.0.1:${port}${url}`, { method })).text()
    }
  } finally {
    server.close()
  }
  return seen
}

// wildcardParams names params for the handlers of its own route only: each
// function given to use() is a layer of its own, which gets numbered params.
// The server's use() middlewares under such heads only check access.
const USE_WITHOUT_PARAMS = 'use, params not compared'

const heads = [
  '/signalk/v1/api/',
  '/signalk/v2/api/vessels/self/autopilots/',
  '/signalk/v2/api/resources/:resourceType/:resourceId/',
  '/signalk/v1/applicationData/user/:appid/:version/'
]

const urlsBelow = (head: string) => {
  const base = head.replace(/:\w+/g, (name) => `${name.slice(1)}1`)
  const bare = base.slice(0, -1)
  return [
    bare,
    base,
    `${base}a`,
    `${base}a/b/`,
    `${base}a/b?x=1`,
    `${base}a%2Fb`,
    base.toUpperCase() + 'A',
    `${bare}x/a`,
    `${base.replace('1/', '%2F1/')}a`,
    base.split('/').slice(0, -2).join('/') + '/a'
  ]
}

describe('wildcard routes', () => {
  heads.forEach((head) => {
    const requests = urlsBelow(head).flatMap((url): [string, string][] => [
      ['GET', url],
      ['PUT', url]
    ])
    const useKind = head.includes(':') ? USE_WITHOUT_PARAMS : 'use'
    const asString: Register = (app, record) => {
      app.use(`${head}*`, record(useKind))
      app.get(`${head}*`, record('get'))
      app.put([`${head}*`, head.slice(0, -1)], record('put'))
    }
    const asRegExp: Register = (app, record) => {
      app.use(wildcard(head), record(useKind))
      app.get(wildcard(head), wildcardParams(head), record('get'))
      app.put(
        [wildcard(head), head.slice(0, -1)],
        wildcardParams(head),
        record('put')
      )
    }

    it(`route ${head}* the same on Express 4 and 5`, async () => {
      const expected = await routed(express, asString, requests)
      expect(expected).to.not.be.empty
      expect(await routed(express, asRegExp, requests)).to.deep.equal(expected)
      expect(await routed(express5, asRegExp, requests)).to.deep.equal(expected)
    })
  })

  it('leaves params named by a string route alone', async () => {
    const head = '/data/:appid/:version/'
    const register: Register = (app, record) => {
      app.get(
        [wildcard(head), '/data/:appid/:version'],
        wildcardParams(head),
        record('get')
      )
    }
    const expected = [
      JSON.stringify([
        'get',
        'GET',
        '/data/app/1.0',
        '',
        '/data/app/1.0',
        '/data/app/1.0',
        { appid: 'app', version: '1.0' }
      ])
    ]
    for (const createApp of [express, express5]) {
      expect(
        await routed(createApp, register, [['GET', '/data/app/1.0']])
      ).to.deep.equal(expected)
    }
  })
})
