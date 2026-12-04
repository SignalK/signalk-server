import { expect } from 'chai'
import http from 'http'
import net from 'net'
import { freeport, SERVER_START_TIMEOUT } from './ts-servertestutilities'
import { startServerP } from './servertestutilities'
import { hostWithoutPort } from '../dist/hostHeader'

const IPV6_HOST = '[2001:db8::5]'

function getWithHost(
  port: number,
  path: string,
  host: string
): Promise<{
  status: number
  headers: http.IncomingHttpHeaders
  body: string
}> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path, headers: { host } }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', (chunk: string) => {
          body += chunk
        })
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
        )
      })
      .on('error', reject)
  })
}

async function waitForPort(port: number) {
  const deadline = Date.now() + 5000
  for (;;) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.connect(port, '127.0.0.1')
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => resolve(false))
    })
    if (connected) {
      return
    }
    if (Date.now() > deadline) {
      throw new Error(`port ${port} never started listening`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

describe('hostWithoutPort', () => {
  it('drops the port of a name or an IPv4 address', () => {
    expect(hostWithoutPort('boat.local:3000')).to.equal('boat.local')
    expect(hostWithoutPort('192.168.1.5:3000')).to.equal('192.168.1.5')
    expect(hostWithoutPort('boat.local')).to.equal('boat.local')
  })

  it('keeps an IPv6 address whole and in brackets', () => {
    expect(hostWithoutPort('[2001:db8::5]:3000')).to.equal('[2001:db8::5]')
    expect(hostWithoutPort('[fe80::1]')).to.equal('[fe80::1]')
  })
})

describe('Requests to an IPv6 address', function () {
  this.timeout(SERVER_START_TIMEOUT)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let server: any

  afterEach(async function () {
    if (server) {
      await server.stop()
      server = null
    }
  })

  it('lists the TCP stream endpoint at that address', async function () {
    const port = await freeport()
    server = await startServerP(port)
    const tcpPort = server.app.interfaces.tcp?.data?.port
    if (tcpPort === undefined) {
      this.skip()
    }

    const res = await getWithHost(port, '/signalk', `${IPV6_HOST}:${port}`)
    const endpoints = JSON.parse(res.body).endpoints.v1
    expect(endpoints['signalk-tcp']).to.equal(`tcp://${IPV6_HOST}:${tcpPort}`)
    expect(endpoints['signalk-http']).to.equal(
      `http://${IPV6_HOST}:${port}/signalk/v1/api/`
    )
  })

  it('redirects from HTTP to HTTPS at that address', async function () {
    const port = await freeport()
    const sslPort = await freeport()
    server = await startServerP(port, false, {
      settings: { ssl: true, sslport: sslPort }
    })
    await waitForPort(port)

    const res = await getWithHost(port, '/signalk', `${IPV6_HOST}:${port}`)
    expect(res.status).to.equal(302)
    expect(res.headers.location).to.equal(
      `https://${IPV6_HOST}:${sslPort}/signalk`
    )
  })
})
