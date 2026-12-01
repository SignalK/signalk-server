import { expect } from 'chai'
import { EventEmitter } from 'node:events'
import express from 'express'
import _ from 'lodash'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { wrapEmitter } = require('../dist/events.js')

const RESTARTS = 30

// The app and a plugin's copy of it, built the way the server builds them.
function appWithPluginCopy() {
  // Express mixes EventEmitter into the app.
  const app = express() as unknown as EventEmitter
  // Event names already in use when the plugin registers.
  for (const name of ['a', 'b', 'c']) app.on(name, () => undefined)
  const wrapped = wrapEmitter(app)
  app.emit = wrapped.emit
  app.on = wrapped.addListener
  app.addListener = wrapped.addListener
  const pluginApp = _.assign({}, app)
  _.assign(pluginApp, wrapped.bindMethodsById('plugin:test'))
  return { app, pluginApp, wrapped }
}

describe('a plugin listening on its copy of the app', () => {
  it('removes its listener with removeListener on every restart', () => {
    const { app, pluginApp } = appWithPluginCopy()
    const listener = () => undefined
    for (let i = 0; i < RESTARTS; i++) {
      pluginApp.on('nmea0183', listener)
      pluginApp.removeListener('nmea0183', listener)
    }
    expect(app.listenerCount('nmea0183')).to.equal(0)
  })

  it('removes its listener with off on every restart', () => {
    const { app, pluginApp } = appWithPluginCopy()
    const listener = () => undefined
    for (let i = 0; i < RESTARTS; i++) {
      pluginApp.on('nmea0183', listener)
      pluginApp.off('nmea0183', listener)
    }
    expect(app.listenerCount('nmea0183')).to.equal(0)
  })

  it('returns its copy of the app from removeListener and off, for chaining', () => {
    const { pluginApp } = appWithPluginCopy()
    const listener = () => undefined
    expect(pluginApp.removeListener('nmea0183', listener)).to.equal(pluginApp)
    expect(pluginApp.off('nmea0183', listener)).to.equal(pluginApp)
  })

  it('keeps its listeners in emitter order, so its cleanup removes them all', () => {
    const { app, pluginApp, wrapped } = appWithPluginCopy()
    const listener = () => undefined
    pluginApp.on('nmea0183', listener)
    pluginApp.once('nmea0183', listener)
    // Removes the last one in the emitter's order: the once wrapper.
    pluginApp.off('nmea0183', listener)
    // Prepended, the plain listener comes first and the wrapper is removed.
    pluginApp.once('ais', listener)
    pluginApp.prependListener('ais', listener)
    pluginApp.off('ais', listener)
    // The same listener added twice, removed at cleanup.
    pluginApp.on('n2k', listener)
    pluginApp.once('n2k', listener)
    wrapped.removeAllListenersById('plugin:test')
    expect(app.listenerCount('nmea0183')).to.equal(0)
    expect(app.listenerCount('ais')).to.equal(0)
    expect(app.listenerCount('n2k')).to.equal(0)
  })

  it('leaves the app its other listeners when it prepends and removes one', () => {
    const { app, pluginApp } = appWithPluginCopy()
    const listener = () => undefined
    for (let i = 0; i < RESTARTS; i++) {
      pluginApp.prependListener('nmea0183', listener)
      pluginApp.removeListener('nmea0183', listener)
      pluginApp.prependOnceListener('nmea0183', listener)
      app.emit('nmea0183', '!AIVDM')
    }
    expect(app.listenerCount('nmea0183')).to.equal(0)
    expect(app.listenerCount('a')).to.equal(1)
  })

  it('finishes its cleanup when a removal removes others of its listeners', () => {
    const { app, pluginApp, wrapped } = appWithPluginCopy()
    const first = () => undefined
    const second = () => undefined
    const last = () => undefined
    pluginApp.on('nmea0183', first)
    pluginApp.on('nmea0183', second)
    pluginApp.on('nmea0183', last)
    app.on('removeListener', (_event: string, removed: unknown) => {
      if (removed === last) {
        pluginApp.off('nmea0183', first)
        pluginApp.off('nmea0183', second)
      }
    })
    wrapped.removeAllListenersById('plugin:test')
    expect(app.listenerCount('nmea0183')).to.equal(0)
  })

  it('keeps tracking a listener that a removal observer adds again', () => {
    const { app, pluginApp, wrapped } = appWithPluginCopy()
    const listener = () => undefined
    let added = false
    app.on('removeListener', (_event: string, removed: unknown) => {
      if (!added && removed === listener) {
        added = true
        pluginApp.on('nmea0183', listener)
      }
    })
    pluginApp.once('nmea0183', listener)
    pluginApp.off('nmea0183', listener)
    wrapped.removeAllListenersById('plugin:test')
    expect(app.listenerCount('nmea0183')).to.equal(0)
  })

  it('untracks no other listener when a removal observer removes the same one', () => {
    const { app, pluginApp, wrapped } = appWithPluginCopy()
    const listener = () => undefined
    const other = () => undefined
    pluginApp.on('nmea0183', listener)
    pluginApp.on('nmea0183', other)
    let nested = false
    app.on('removeListener', (_event: string, removed: unknown) => {
      if (!nested && removed === listener) {
        nested = true
        pluginApp.off('nmea0183', listener)
      }
    })
    pluginApp.off('nmea0183', listener)
    wrapped.removeAllListenersById('plugin:test')
    expect(app.listenerCount('nmea0183')).to.equal(0)
  })

  it('has a once listener removed after it ran', () => {
    const { app, pluginApp } = appWithPluginCopy()
    let calls = 0
    for (let i = 0; i < RESTARTS; i++) {
      pluginApp.once('nmea0183', () => calls++)
      app.emit('nmea0183', '!AIVDM')
    }
    expect(calls).to.equal(RESTARTS)
    expect(app.listenerCount('nmea0183')).to.equal(0)
  })
})
