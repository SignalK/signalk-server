import { strict as assert } from 'assert'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { Socket } from 'net'
import { Request, Response } from 'express'
import WebSocket from 'ws'
import { createCrossSiteGuard } from '../src/crossSite'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP } from './servertestutilities'

describe('cross-origin protection', function () {
  const socket = new Socket()

  it('compares the complete origin and rejects opaque origins', () => {
    const guard = createCrossSiteGuard(
      () => true,
      {},
      () => false
    )
    const request = (origin: string) => ({
      headers: { host: 'server.local:3000', origin },
      socket
    })
    assert.equal(
      guard.refusesCrossSite(request('http://server.local:3000')),
      false
    )
    assert.equal(
      guard.refusesCrossSite(request('https://server.local:3000')),
      true
    )
    assert.equal(
      guard.refusesCrossSite(request('http://server.local:3001')),
      true
    )
    assert.equal(guard.refusesCrossSite(request('null')), true)
    assert.equal(
      guard.refusesCrossSite(request('http://server.local:3000/path')),
      true
    )
  })

  it('uses forwarded protocol only from a trusted proxy', () => {
    const proxySocket = new Socket()
    Object.defineProperty(proxySocket, 'remoteAddress', { value: '127.0.0.1' })
    const request = {
      headers: {
        host: 'server.local',
        origin: 'https://server.local',
        'x-forwarded-proto': 'https'
      },
      socket: proxySocket
    }
    assert.equal(
      createCrossSiteGuard(
        () => true,
        {},
        () => false
      ).refusesCrossSite(request),
      true
    )
    assert.equal(
      createCrossSiteGuard(
        () => true,
        {},
        () => true
      ).refusesCrossSite(request),
      false
    )
  })

  it('honors explicit trusted origins and wildcard but not the default', () => {
    const request = {
      headers: { host: 'server.local', origin: 'https://other.example' },
      socket
    }
    assert.equal(
      createCrossSiteGuard(
        () => true,
        {},
        () => false
      ).refusesCrossSite(request),
      true
    )
    assert.equal(
      createCrossSiteGuard(
        () => true,
        { allowedCorsOrigins: ' https://other.example/ ' },
        () => false
      ).refusesCrossSite(request),
      false
    )
    assert.equal(
      createCrossSiteGuard(
        () => true,
        { allowedCorsOrigins: '*' },
        () => false
      ).refusesCrossSite(request),
      false
    )
    assert.equal(
      createCrossSiteGuard(
        () => false,
        {},
        () => false
      ).refusesCrossSite(request),
      false
    )
  })

  it('rejects browser requests with missing origin and cross-site fetch metadata', () => {
    const guard = createCrossSiteGuard(
      () => true,
      {},
      () => false
    )
    assert.equal(
      guard.refusesCrossSite({
        headers: { 'sec-fetch-site': 'cross-site' },
        socket
      }),
      true
    )
    assert.equal(guard.refusesCrossSite({ headers: {}, socket }), false)
  })

  describe('unsecured server', function () {
    let server: Awaited<ReturnType<typeof startServerP>>
    let url: string
    let configDir: string
    const originalConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR
    const originalDisableUpdates = process.env.SIGNALK_DISABLE_SERVER_UPDATES

    before(async function () {
      this.timeout(SERVER_START_TIMEOUT)
      configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-cross-site-'))
      fs.writeFileSync(
        path.join(configDir, 'security.json'),
        JSON.stringify({ allowedCorsOrigins: 'https://trusted.example' })
      )
      const port = await freeport()
      url = `http://127.0.0.1:${port}`
      server = await startServerP(port, false, {}, undefined, configDir)
      server.app.post('/cross-site-test', (req: Request, res: Response) =>
        res.json(req.body)
      )
    })

    after(async () => {
      if (server) await server.stop()
      fs.rmSync(configDir, { recursive: true, force: true })
      if (originalConfigDir === undefined)
        delete process.env.SIGNALK_NODE_CONFIG_DIR
      else process.env.SIGNALK_NODE_CONFIG_DIR = originalConfigDir
      if (originalDisableUpdates === undefined)
        delete process.env.SIGNALK_DISABLE_SERVER_UPDATES
      else process.env.SIGNALK_DISABLE_SERVER_UPDATES = originalDisableUpdates
    })

    it('refuses cross-origin forms on administrative routes', async () => {
      for (const route of ['/skServer/enableSecurity', '/skServer/providers']) {
        const response = await fetch(url + route, {
          method: 'POST',
          headers: {
            Origin: 'https://untrusted.example',
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: 'userId=attacker&password=attacker'
        })
        assert.equal(response.status, 403)
      }
      assert.equal(server.app.securityStrategy.isDummy(), true)
    })

    it('allows native clients, same-origin forms and configured origins', async () => {
      for (const origin of [undefined, url, 'https://trusted.example']) {
        const headers: Record<string, string> = {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
        if (origin) headers.Origin = origin
        const response = await fetch(url + '/cross-site-test', {
          method: 'POST',
          headers,
          body: 'value=hello'
        })
        assert.equal(response.status, 200)
        assert.deepEqual(await response.json(), { value: 'hello' })
      }
    })

    it('leaves cross-origin reads available', async () => {
      const response = await fetch(url + '/skServer/loginStatus', {
        headers: { Origin: 'https://untrusted.example' }
      })
      assert.equal(response.status, 200)
    })

    it('accepts native, same-origin and trusted WebSockets', async () => {
      for (const pathname of [
        '/signalk/v1/stream',
        '/signalk/v2/api/ble/gateway/ws',
        '/signalk/v2/api/vessels/self/ble/advertisements',
        '/signalk/v2/api/streams/test'
      ]) {
        for (const origin of [undefined, url, 'https://trusted.example']) {
          await new Promise<void>((resolve, reject) => {
            const ws = new WebSocket(url.replace('http:', 'ws:') + pathname, {
              origin
            })
            ws.on('open', () => ws.close())
            ws.on('close', () => resolve())
            ws.on('error', reject)
          })
        }
      }
    })
  })

  it('protects first-admin setup when the security strategy has no users', async function () {
    this.timeout(SERVER_START_TIMEOUT)
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-no-users-'))
    const originalConfigDir = process.env.SIGNALK_NODE_CONFIG_DIR
    const originalDisableUpdates = process.env.SIGNALK_DISABLE_SERVER_UPDATES
    const port = await freeport()
    let server: Awaited<ReturnType<typeof startServerP>> | undefined
    try {
      server = await startServerP(
        port,
        false,
        { settings: { security: { strategy: './tokensecurity' } } },
        undefined,
        configDir
      )
      const response = await fetch(
        `http://127.0.0.1:${port}/skServer/enableSecurity`,
        {
          method: 'POST',
          headers: {
            Origin: 'https://untrusted.example',
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          body: 'userId=attacker&password=attacker'
        }
      )
      assert.equal(response.status, 403)
      assert.equal(
        server.app.securityStrategy.getConfiguration().users.length,
        0
      )
    } finally {
      if (server) await server.stop()
      fs.rmSync(configDir, { recursive: true, force: true })
      if (originalConfigDir === undefined)
        delete process.env.SIGNALK_NODE_CONFIG_DIR
      else process.env.SIGNALK_NODE_CONFIG_DIR = originalConfigDir
      if (originalDisableUpdates === undefined)
        delete process.env.SIGNALK_DISABLE_SERVER_UPDATES
      else process.env.SIGNALK_DISABLE_SERVER_UPDATES = originalDisableUpdates
    }
  })
})
