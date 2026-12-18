/* eslint-disable @typescript-eslint/no-explicit-any */
/*
 * Copyright 2015 Teppo Kurki <teppo.kurki@iki.fi>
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

import { createServer, Server, Socket } from 'net'
import split from 'split'
import { createDebug } from '../debug'
import { Interface, SignalKServer } from '../types'
import { Delta, Unsubscribes } from '@signalk/server-api'
import { UnknownSubscriptionIdError } from '../unsubscribe-message'
import {
  BackpressureManager,
  parseBackpressureThresholds
} from '../BackpressureManager'
import { SkPrincipal } from '../security'
const debug = createDebug('signalk-server:interfaces:tcp:signalk')

const thresholds = parseBackpressureThresholds()

// TCP clients cannot authenticate, so they get the same read access as
// anonymous HTTP and WebSocket clients when allow_readonly is on.
const ANONYMOUS_PRINCIPAL: SkPrincipal = {
  identifier: 'AUTO',
  permissions: 'readonly'
}

interface SocketWithId extends Socket {
  id?: number
  name?: string
}

module.exports = (app: SignalKServer) => {
  'use strict'
  let idSequence = 0
  let server: Server | null
  const port = Number(process.env.TCPSTREAMPORT) || 8375
  const api = new Interface()

  api.start = () => {
    if (!app.securityStrategy.allowReadOnly()) {
      debug('Not starting tcp interface because readOnly is false')
      return
    }
    debug('Starting tcp interface')
    debug(
      'Backpressure thresholds: enter=%d, exit=%d, max=%d, maxTime=%d',
      thresholds.enterThreshold,
      thresholds.exitThreshold,
      thresholds.maxBufferSize,
      thresholds.maxBufferCheckTime
    )

    server = createServer((socket: SocketWithId) => {
      socket.id = idSequence++
      socket.name = socket.remoteAddress + ':' + socket.remotePort
      debug('Connected:' + socket.id + ' ' + socket.name)

      const manager = new BackpressureManager(
        {
          get id() {
            return `TCP ${socket.name}`
          },
          getBufferLength() {
            return socket.writableLength
          },
          write(delta) {
            if (!socket.destroyed) {
              socket.write(`${JSON.stringify(delta)}\r\n`)
            }
          },
          destroy() {
            socket.destroy()
          }
        },
        thresholds
      )

      socket.on('error', (err: Error) => {
        debug('Error:' + err + ' ' + socket.id + ' ' + socket.name)
      })
      socket.on('close', (hadError) => {
        debug('Close:' + hadError + ' ' + socket.id + ' ' + socket.name)
      })

      socket.on('drain', () => manager.onDrain())

      const unsubscibes: Unsubscribes = []
      socket
        .pipe(
          split((s: string) => {
            if (s.length > 0) {
              try {
                return JSON.parse(s)
              } catch (e: any) {
                console.log(e)
              }
            }
          })
        )
        .on('data', socketMessageHandler(app, socket, unsubscibes, manager))
        .on('error', (err: Error) => {
          console.error(err)
        })
      socket.on('close', () => {
        unsubscibes.forEach((f) => f())
        manager.clear()
        debug('Closed:' + socket.id + ' ' + socket.name)
      })

      socket.write(JSON.stringify(app.getHello()) + '\r\n')
    })

    server.on('listening', () =>
      debug('Signal K tcp server listening on ' + port)
    )
    server.on('error', (e) => {
      console.error(`Signal K tcp server error: ${e.message}`)
    })

    if (process.env.TCPSTREAMADDRESS) {
      debug('Binding to ' + process.env.TCPSTREAMADDRESS)
      server.listen(port, process.env.TCPSTREAMADDRESS)
    } else {
      server.listen(port)
    }

    return {
      port
    }
  }

  api.stop = () => {
    if (server) {
      server.close()
      server = null
    }
  }

  api.mdns = {
    name: '_signalk-tcp',
    type: 'tcp',
    port
  }

  return api
}

function socketMessageHandler(
  app: SignalKServer,
  socket: SocketWithId,
  unsubscribes: Unsubscribes,
  manager: BackpressureManager
) {
  let lastUpdateErrorLogged = 0
  return (msg: any) => {
    if (msg.updates) {
      if (app.securityStrategy.isDummy()) {
        app.handleMessage('tcp', msg)
      } else {
        if (Date.now() - lastUpdateErrorLogged > 60 * 1000) {
          console.error(`Security is enabled, deltas over tcp ignored`)
          lastUpdateErrorLogged = Date.now()
        }
      }
    } else if (msg.subscribe) {
      debug.enabled && debug(`subscribe:${JSON.stringify(msg)}`)
      app.subscriptionmanager.subscribe(
        msg,
        unsubscribes,
        (err: any) => {
          console.error(`Subscribe  failed:${err}`)
        },
        (delta: Delta) => {
          const filtered = app.securityStrategy.filterReadDelta(
            ANONYMOUS_PRINCIPAL,
            delta
          )
          if (filtered) {
            manager.send(filtered)
          }
        },
        // the cache bootstrap filters with this principal; the public
        // SubscriptionManager type declares it as a string
        ANONYMOUS_PRINCIPAL as unknown as string
      )
    } else if (msg.unsubscribe) {
      debug.enabled && debug(`unsubscribe:${JSON.stringify(msg)}`)
      try {
        app.subscriptionmanager.unsubscribe(msg, unsubscribes)
      } catch (e: any) {
        if (e instanceof UnknownSubscriptionIdError) {
          socket.write(JSON.stringify(e.message) + '\r\n')
          return
        }
        console.error(e)
        socket.write(JSON.stringify(e.message))
        socket.end(() => {
          console.error(`Closed ${socket.name}`)
        })
      }
    }
  }
}

module.exports.socketMessageHandler = socketMessageHandler
