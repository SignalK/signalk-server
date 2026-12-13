import { NextFunction, Request, Response } from 'express'
import { IncomingHttpHeaders } from 'http'
import { Socket } from 'net'
import { Duplex } from 'stream'
import { SecurityConfig } from './security'

interface BrowserRequest {
  headers: IncomingHttpHeaders
  socket: Socket
}

export interface WithCrossSiteGuard {
  refusesCrossSite: (request: BrowserRequest) => boolean
}

export function createCrossSiteGuard(
  isUnsecured: () => boolean,
  config: Pick<SecurityConfig, 'allowedCorsOrigins'> | undefined,
  trustProxy: (address: string, hop: number) => boolean
) {
  const allowed = new Set(
    (config?.allowedCorsOrigins ?? '')
      .split(',')
      .map((origin) => origin.trim().replace(/\/*$/, ''))
      .filter(Boolean)
  )

  const refusesCrossSite = ({ headers, socket }: BrowserRequest): boolean => {
    if (!isUnsecured()) {
      return false
    }

    const origin = headers.origin
    if (origin === undefined) {
      return (
        headers['sec-fetch-site'] === 'cross-site' ||
        headers['sec-fetch-site'] === 'same-site'
      )
    }
    if (allowed.has('*') || allowed.has(origin)) {
      return false
    }

    let protocol =
      'encrypted' in socket && socket.encrypted === true ? 'https' : 'http'
    if (socket.remoteAddress && trustProxy(socket.remoteAddress, 0)) {
      const forwarded = headers['x-forwarded-proto']
      if (typeof forwarded === 'string') {
        protocol = forwarded.split(',')[0].trim().toLowerCase()
      }
    }

    try {
      const source = new URL(origin)
      const target = new URL(`${protocol}://${headers.host}`)
      return (
        source.origin !== origin ||
        !['http:', 'https:'].includes(source.protocol) ||
        source.origin !== target.origin
      )
    } catch {
      return true
    }
  }

  return {
    refusesCrossSite,
    middleware(req: Request, res: Response, next: NextFunction) {
      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        req.method !== 'OPTIONS' &&
        refusesCrossSite(req)
      ) {
        res
          .status(403)
          .send('Cross-origin requests require security or an allowed origin')
        return
      }
      next()
    }
  }
}

export function rejectCrossSiteWebSocket(
  app: WithCrossSiteGuard,
  request: BrowserRequest,
  socket: Duplex
): boolean {
  if (!app.refusesCrossSite(request)) {
    return false
  }
  socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
  return true
}
