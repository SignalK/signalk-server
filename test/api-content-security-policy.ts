import { expect } from 'chai'
import path from 'path'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP } from './servertestutilities'

function directives(res: Response): string[] {
  return (res.headers.get('content-security-policy') ?? '')
    .split(';')
    .map((directive) => directive.trim())
    .filter((directive) => directive.length > 0)
}

describe('Content-Security-Policy of API responses', function () {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any
  let url: string

  before(async function () {
    this.timeout(SERVER_START_TIMEOUT)
    const port = await freeport()
    url = `http://localhost:${port}`
    server = await startServerP(
      port,
      false,
      { settings: { interfaces: { plugins: true } } },
      undefined,
      path.join(__dirname, 'plugin-test-config')
    )
  })

  after(async function () {
    if (server) {
      await server.stop()
    }
  })

  for (const route of [
    '/signalk',
    '/signalk/v1/api/',
    '/skServer/plugins',
    '/skServer/asyncapi/docsXYZ'
  ]) {
    it(`keeps ${route} from running as a page`, async function () {
      const res = await fetch(`${url}${route}`)
      expect(directives(res)).to.include.members([
        "default-src 'none'",
        'sandbox'
      ])
    })
  }

  for (const route of [
    '/skServer/asyncapi/docs',
    '/skServer/AsyncAPI/docs',
    '/skServer/asyncapi/docs/',
    '/skServer/plugins/testplugin/demopluginGet',
    '/plugins/testplugin/demopluginGet',
    '/admin/'
  ]) {
    it(`leaves the page or plugin route ${route} alone`, async function () {
      const res = await fetch(`${url}${route}`)
      expect(res.status).to.equal(200)
      expect(res.headers.has('content-security-policy')).to.equal(false)
    })
  }
})
