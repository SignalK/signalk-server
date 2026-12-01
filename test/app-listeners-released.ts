import { expect } from 'chai'
import { EventEmitter } from 'node:events'
import { queryObjects } from 'node:v8'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { wrapEmitter } = require('../dist/events.js')

const PAIRS = 100

// What a listener's closure holds, as a WebSocket client's spark.
class Held {}

// In a function of its own, so that no frame still holds the last one.
function addAndRemove(app: EventEmitter) {
  for (let i = 0; i < PAIRS; i++) {
    const held = new Held()
    const listener = () => held
    app.on('serverlog', listener)
    app.removeListener('serverlog', listener)
  }
}

describe('a listener added to the app itself', () => {
  it('is released once the app removed it', () => {
    const app = new EventEmitter()
    const wrapped = wrapEmitter(app)
    app.on = wrapped.addListener
    addAndRemove(app)
    // queryObjects counts after a full garbage collection, while the app and
    // its wrapper, read below, are still in use.
    const held = queryObjects(Held)
    expect(app.listenerCount('serverlog')).to.equal(0)
    expect(wrapped.getEventRoutingData().events.length).to.be.above(0)
    expect(held).to.equal(0)
  })

  it('is still listed in the event routing data', () => {
    const app = new EventEmitter()
    const wrapped = wrapEmitter(app)
    app.on = wrapped.addListener
    app.on('serverlog', () => undefined)
    const routing = wrapped
      .getEventRoutingData()
      .events.find((e: { event: string }) => e.event === 'serverlog')
    expect(routing.listeners).to.deep.equal({ NO_LISTENER_ID: true })
  })

  it('is not listed when the app refuses it', () => {
    const app = new EventEmitter()
    const wrapped = wrapEmitter(app)
    app.on = wrapped.addListener
    expect(() =>
      app.on('serverlog', undefined as unknown as () => void)
    ).to.throw()
    const routing = wrapped
      .getEventRoutingData()
      .events.find((e: { event: string }) => e.event === 'serverlog')
    expect(routing).to.equal(undefined)
  })
})
