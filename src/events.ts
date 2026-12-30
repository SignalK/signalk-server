/* eslint-disable @typescript-eslint/no-explicit-any */
import { EventEmitter } from 'node:events'
import { createDebug } from './debug'
import { Debugger } from 'debug'
import { Brand } from '@signalk/server-api'

interface EventsSpark {
  request: unknown
  onDisconnects: Array<() => void>
  write: (data: unknown) => void
}

export function startEvents(
  app: any,
  spark: EventsSpark,
  onEvent: (data: any) => void,
  eventsFromQuery = ''
) {
  if (
    !app.securityStrategy.isDummy() &&
    !app.securityStrategy.hasAdminAccess?.(spark.request)
  ) {
    return
  }
  const events = eventsFromQuery.split(',')
  events.forEach((event) => {
    const listener = (data: any) => onEvent({ event, data })
    app.on(event, listener)
    spark.onDisconnects.push(() => app.removeListener(event, listener))
  })
}

/**
 * Server event types a non-admin connection may receive.
 *
 * The admin UI renders these for every logged-in user: VESSEL_INFO in the
 * footer on every page, SERVERSTATISTICS and PROVIDERSTATUS on the dashboard,
 * POSITION_SOURCES and GNSS_SENSORS on the read-only GNSS preferences, and
 * RECEIVE_LOGIN_STATUS drives the login state itself (the equivalent REST
 * route is deliberately public too). ALERTSPROVIDER tells a display client
 * whether alerts can be shown at all, as `GET /alerts/status` does for any
 * user allowed to read.
 *
 * Everything else - server configuration, source and priority state, debug
 * settings, plugin and appstore activity - is admin-only. An allowlist rather
 * than a denylist so a newly introduced event type is withheld by default.
 */
const NON_ADMIN_SERVER_EVENTS = new Set([
  'VESSEL_INFO',
  'SERVERSTATISTICS',
  'PROVIDERSTATUS',
  'POSITION_SOURCES',
  'GNSS_SENSORS',
  'RECEIVE_LOGIN_STATUS',
  'ALERTSPROVIDER'
])

export function startServerEvents(
  app: any,
  spark: EventsSpark,
  onServerEvent: any
) {
  const isAdmin =
    app.securityStrategy.isDummy() ||
    app.securityStrategy.hasAdminAccess?.(spark.request) === true

  const writeIfAllowed = (event: any) => {
    if (isAdmin || NON_ADMIN_SERVER_EVENTS.has(event?.type)) {
      spark.write(event)
    }
  }

  const onAllowedServerEvent = isAdmin
    ? onServerEvent
    : (event: any) => {
        if (NON_ADMIN_SERVER_EVENTS.has(event?.type)) {
          onServerEvent(event)
        }
      }

  app.on('serverevent', onAllowedServerEvent)
  spark.onDisconnects.push(() => {
    app.removeListener('serverevent', onAllowedServerEvent)
  })

  if (isAdmin) {
    app.on('serverAdminEvent', onServerEvent)
    spark.onDisconnects.push(() => {
      app.removeListener('serverAdminEvent', onServerEvent)
    })
  }
  try {
    writeIfAllowed({
      type: 'VESSEL_INFO',
      data: {
        name: app.config.vesselName,
        mmsi: app.config.vesselMMSI,
        uuid: app.config.vesselUUID
      }
    })
  } catch (e: any) {
    if (e.code !== 'ENOENT') {
      console.error(e)
    }
  }
  Object.keys(app.lastServerEvents).forEach((propName) => {
    writeIfAllowed(app.lastServerEvents[propName])
  })
  writeIfAllowed({
    type: 'DEBUG_SETTINGS',
    data: app.logging.getDebugSettings()
  })
  if (app.securityStrategy.canAuthorizeWS()) {
    writeIfAllowed({
      type: 'RECEIVE_LOGIN_STATUS',
      data: app.securityStrategy.getLoginStatus(spark.request)
    })
  }
  writeIfAllowed({
    type: 'PRIORITYOVERRIDES',
    data: app.config.settings.priorityOverrides || {}
  })
  writeIfAllowed({
    type: 'SOURCEALIASES',
    data: app.config.settings.sourceAliases || {}
  })
  writeIfAllowed({
    type: 'PRIORITYGROUPS',
    data: app.config.settings.priorityGroups || []
  })
  writeIfAllowed({
    type: 'PRIORITYDEFAULTS',
    data: app.config.settings.priorityDefaults || {}
  })
  writeIfAllowed({
    type: 'MULTISOURCEPATHS',
    data: app.deltaCache?.getMultiSourcePaths?.() || {}
  })
  writeIfAllowed({
    type: 'RECONCILEDGROUPS',
    data: app.deltaCache?.getReconciledGroups?.() || []
  })
}

type Handler = (...args: any[]) => void
interface EventMap {
  [k: string]: Handler | Handler[] | undefined
}

function safeApply<T, A extends any[]>(
  handler: (this: T, ..._args: A) => void,
  context: T,
  args: A
): void {
  try {
    Reflect.apply(handler, context, args)
  } catch (err) {
    // Throw error after timeout so as not to interrupt the stack
    setTimeout(() => {
      throw err
    })
  }
}

function arrayClone<T>(arr: T[]): T[] {
  const n = arr.length
  const copy = new Array(n)
  for (let i = 0; i < n; i += 1) {
    copy[i] = arr[i]
  }
  return copy
}

export type EventName = Brand<string, 'eventname'>
export type EmitterId = Brand<string, 'emitterId'>
export type ListenerId = Brand<string, 'listenerid'>
export type EventsActorId = EmitterId & ListenerId

export interface WrappedEmitter {
  getEmittedCount: () => number
  getEventRoutingData: () => {
    events: {
      event: string
      emitters: any
      listeners: any
    }[]
  }

  emit: (this: any, eventName: string, ...args: any[]) => boolean
  addListener: (
    eventName: EventName,
    listener: (...args: any[]) => void
  ) => EventEmitter

  bindMethodsById: (eventsId: EventsActorId) => {
    emit: (this: any, eventName: string, ...args: any[]) => boolean
    addListener: (
      eventName: EventName,
      listener: (...args: any[]) => void
    ) => void
    on: (eventName: EventName, listener: (...args: any[]) => void) => void
    removeListener: <T>(
      this: T,
      eventName: EventName,
      listener: (...args: any[]) => void
    ) => T
    off: <T>(
      this: T,
      eventName: EventName,
      listener: (...args: any[]) => void
    ) => T
    prependListener: <T>(
      this: T,
      eventName: EventName,
      listener: (...args: any[]) => void
    ) => T
  }

  removeAllListenersById: (actorId: EventsActorId) => void
}

export interface WithWrappedEmitter {
  wrappedEmitter: WrappedEmitter
}

export function wrapEmitter(targetEmitter: EventEmitter): WrappedEmitter {
  const targetAddListener = targetEmitter.addListener.bind(targetEmitter)
  const targetRemoveListener = targetEmitter.removeListener.bind(targetEmitter)
  const targetPrependListener =
    targetEmitter.prependListener.bind(targetEmitter)

  const listenersByActorId: {
    [actorId: string]: {
      eventName: string
      listener: (...args: any[]) => void
    }[]
  } = {}

  const eventDebugs: { [key: string]: Debugger } = {}
  const eventsData: {
    [eventName: EventName]: {
      emitters: {
        [emitterId: EmitterId]: number
      }
      listeners: {
        [listenerId: ListenerId]: boolean
      }
    }
  } = {}

  let emittedCount = 0

  function safeEmit(
    this: any,
    eventName: string,
    originalEventName: string,
    ...args: any[]
  ): boolean {
    if (originalEventName !== 'serverlog') {
      let eventDebug = eventDebugs[eventName]
      if (!eventDebug) {
        eventDebugs[eventName] = eventDebug = createDebug(
          `signalk-server:events:${eventName}`
        )
      }
      if (eventDebug.enabled) {
        //there is ever only one rest argument, outputting args results in a 1 element array
        eventDebug(args[0])
      }
    }

    // from https://github.com/MetaMask/safe-event-emitter/blob/main/index.t
    let doError = eventName === 'error'

    const events: EventMap = (targetEmitter as any)._events
    if (events !== undefined) {
      doError = doError && events.error === undefined
    } else if (!doError) {
      return false
    }

    // If there is no 'error' event listener then throw.
    if (doError) {
      let er
      if (args.length > 0) {
        ;[er] = args
      }
      if (er instanceof Error) {
        // Note: The comments on the `throw` lines are intentional, they show
        // up in Node's output if this results in an unhandled exception.
        throw er // Unhandled 'error' event
      }
      // At least give some kind of context to the user
      const err = new Error(`Unhandled error.${er ? ` (${er.message})` : ''}`)

      ;(err as any).context = er
      throw err // Unhandled 'error' event
    }

    const handler = events[eventName]

    if (handler === undefined) {
      return false
    }

    emittedCount++
    if (typeof handler === 'function') {
      safeApply(handler, this, args)
    } else {
      const len = handler.length
      const listeners = arrayClone(handler)
      for (let i = 0; i < len; i += 1) {
        safeApply(listeners[i], this, args)
      }
    }

    return true
  }

  function emitWithEmitterId(
    emitterId: EmitterId,
    eventName: EventName,
    ...args: any[]
  ) {
    const emittersForEvent = (
      eventsData[eventName] ??
      (eventsData[eventName] = { emitters: {}, listeners: {} })
    ).emitters
    if (!emittersForEvent[emitterId]) {
      emittersForEvent[emitterId] = 0
    }
    emittersForEvent[emitterId]++
    safeEmit(`${emitterId}:${eventName}`, eventName, ...args)
    return safeEmit(eventName, eventName, ...args)
  }

  // Kept in the emitter's order, which its removal follows.
  const trackListener = function (
    listenerId: ListenerId,
    eventName: EventName,
    listener: (...args: any[]) => void,
    prepend = false
  ) {
    noteListener(listenerId, eventName)
    if (!listenersByActorId[listenerId]) {
      listenersByActorId[listenerId] = []
    }
    const tracked = listenersByActorId[listenerId]
    if (prepend) {
      tracked.unshift({ eventName, listener })
    } else {
      tracked.push({ eventName, listener })
    }
  }

  function noteListener(listenerId: ListenerId, eventName: EventName) {
    const listenersForEvent = (
      eventsData[eventName] ??
      (eventsData[eventName] = { emitters: {}, listeners: {} })
    ).listeners
    if (!listenersForEvent[listenerId]) {
      listenersForEvent[listenerId] = true
    }
  }

  const addListenerWithId = function (
    listenerId: ListenerId,
    eventName: EventName,
    listener: (...args: any[]) => void
  ) {
    const emitter = targetAddListener(eventName, listener)
    trackListener(listenerId, eventName, listener)
    return emitter
  }

  const removeListenerWithId = function (
    listenerId: ListenerId,
    eventName: EventName,
    listener: (...args: any[]) => void
  ) {
    // The entry EventEmitter removes: the last one in its order, also as a
    // once wrapper, which holds the listener it wraps. Chosen before its
    // removeListener observers run, as they may add the listener again, and
    // untracked after, as an invalid listener throws.
    const tracked = listenersByActorId[listenerId] ?? []
    let removed: (typeof tracked)[number] | undefined
    for (let i = tracked.length - 1; i >= 0 && removed === undefined; i--) {
      const entry = tracked[i]
      if (
        entry.eventName === eventName &&
        (entry.listener === listener ||
          (entry.listener as { listener?: unknown }).listener === listener)
      ) {
        removed = entry
      }
    }
    targetRemoveListener(eventName, listener)
    // An observer may have removed it from tracking meanwhile.
    const index = removed === undefined ? -1 : tracked.indexOf(removed)
    if (index !== -1) {
      tracked.splice(index, 1)
    }
  }

  function removeAllListenersById(actorId: EventsActorId) {
    const tracked = listenersByActorId[actorId]
    if (tracked) {
      // Last first: removeListener removes the last match, and a listener
      // also matches its once wrapper. A removeListener observer may remove
      // others of the actor meanwhile.
      for (const entry of [...tracked].reverse()) {
        if (tracked.includes(entry)) {
          targetRemoveListener(entry.eventName, entry.listener)
        }
      }
      delete listenersByActorId[actorId]
    }
  }

  return {
    getEmittedCount: () => emittedCount,
    getEventRoutingData: () => ({
      events: Object.entries(eventsData).map(([event, data]) => ({
        event,
        ...data
      }))
    }),

    emit: function (this: any, eventName: string, ...args: any[]): boolean {
      return emitWithEmitterId(
        'NO_EMITTER_ID' as EmitterId,
        eventName as EventName,
        ...args
      )
    },
    // A listener added to the app itself belongs to no actor whose listeners
    // are removed together, and the app's own removeListener would leave a
    // tracked one reachable for good.
    addListener: (eventName: EventName, listener: (...args: any[]) => void) => {
      const emitter = targetAddListener(eventName, listener)
      noteListener('NO_LISTENER_ID' as ListenerId, eventName)
      return emitter
    },

    bindMethodsById: (actorId: EventsActorId) => {
      const addListener = (
        eventName: EventName,
        listener: (...args: any[]) => void
      ) => addListenerWithId(actorId, eventName, listener)
      // Bound like on: an actor's shallow copy of the app shares the
      // emitter's listeners but not its listener count, which EventEmitter's
      // own methods would keep on the copy.
      const removeListener = function <T>(
        this: T,
        eventName: EventName,
        listener: (...args: any[]) => void
      ): T {
        removeListenerWithId(actorId, eventName, listener)
        return this
      }
      const prependListener = function <T>(
        this: T,
        eventName: EventName,
        listener: (...args: any[]) => void
      ): T {
        targetPrependListener(eventName, listener)
        trackListener(actorId, eventName, listener, true)
        return this
      }
      return {
        emit: function (this: any, eventName: string, ...args: any[]): boolean {
          return emitWithEmitterId(actorId, eventName as EventName, ...args)
        },
        addListener,
        on: addListener,
        removeListener,
        off: removeListener,
        prependListener
      }
    },

    removeAllListenersById
  }
}
