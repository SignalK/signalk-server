import { IRouter } from 'express'
import { SignalKMessageHub, WithConfig } from '../app'
import { WithSecurityStrategy } from '../security'
import { CourseApi, CourseApplication } from './course'
import { FeaturesApi } from './discovery'
import { ResourcesApi } from './resources'
import { WeatherApi } from './weather'
import { AutopilotApi } from './autopilot'
import { RadarApi } from './radar'
import { BLEApi } from './ble'
import { AlertsApiRegistry, AlertsApplication } from './alerts/registry'
import { initAlertsRoutes } from './alerts'
import { AlertDeltas, AlertDeltasApplication } from './alerts/deltas'
import { HistoryApiHttpRegistry, HistoryApplication } from './history'
import { TrackApiHttpRegistry, TrackApplication } from './tracks'
import { SignalKApiId, WithFeatures } from '@signalk/server-api'
import { NotificationApi, NotificationApplication } from './notifications'
import {
  GnssOffsetCorrector,
  GnssCorrectorApplication
} from './gnssOffsetCorrector'
import { SensorsApi, SensorsApplication } from './sensors'
import { binaryStreamManager, initializeBinaryStreams } from './streams'

export interface ApiResponse {
  state: 'FAILED' | 'COMPLETED' | 'PENDING'
  statusCode: number
  message: string
  requestId?: string
  href?: string
  token?: string
}

export const Responses = {
  ok: {
    state: 'COMPLETED',
    statusCode: 200,
    message: 'OK'
  },
  invalid: {
    state: 'FAILED',
    statusCode: 400,
    message: `Invalid Data supplied.`
  },
  unauthorised: {
    state: 'FAILED',
    statusCode: 403,
    message: 'Unauthorised'
  },
  notFound: {
    state: 'FAILED',
    statusCode: 404,
    message: 'Resource not found.'
  },
  notImplemented: {
    state: 'FAILED',
    statusCode: 500,
    message: 'Not implemented.'
  }
}

export const startApis = (
  app: SignalKMessageHub &
    WithSecurityStrategy &
    IRouter &
    WithConfig &
    WithFeatures
) => {
  const apiList: Array<SignalKApiId> = []

  // Initialize binary stream manager for WASM plugin streaming
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).binaryStreamManager = binaryStreamManager
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  initializeBinaryStreams(app as any)

  const resourcesApi = new ResourcesApi(app)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).resourcesApi = resourcesApi
  apiList.push('resources')

  const courseApi = new CourseApi(app as CourseApplication, resourcesApi)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).courseApi = courseApi
  apiList.push('course')

  const weatherApi = new WeatherApi(app)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).weatherApi = weatherApi
  apiList.push('weather')

  const autopilotApi = new AutopilotApi(app)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).autopilotApi = autopilotApi
  apiList.push('autopilot')

  const radarApi = new RadarApi(app)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).radarApi = radarApi
  apiList.push('radar')

  const bleApi = new BLEApi(app)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).bleApi = bleApi
  apiList.push('ble')

  const featuresApi = new FeaturesApi(app)

  const historyApiHttpRegistry = new HistoryApiHttpRegistry(
    app as HistoryApplication
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).historyApiHttpRegistry = historyApiHttpRegistry
  apiList.push('history')

  const alertsApiRegistry = new AlertsApiRegistry(
    app as typeof app & Pick<AlertsApplication, 'selfContext'>
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).alertsApiRegistry = alertsApiRegistry
  initAlertsRoutes(app, alertsApiRegistry)
  apiList.push('alerts')
  const alertDeltas = new AlertDeltas(
    app as typeof app & AlertDeltasApplication,
    alertsApiRegistry
  )
  alertDeltas.start()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).alertDeltas = alertDeltas

  const trackApiHttpRegistry = new TrackApiHttpRegistry(app as TrackApplication)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).trackApiHttpRegistry = trackApiHttpRegistry
  apiList.push('tracks')

  const notificationApi = new NotificationApi(app as NotificationApplication)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).notificationApi = notificationApi
  apiList.push('notifications')

  const gnssOffsetCorrector = new GnssOffsetCorrector(
    app as GnssCorrectorApplication
  )
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).gnssOffsetCorrector = gnssOffsetCorrector

  const sensorsApi = new SensorsApi(app as SensorsApplication)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ;(app as any).sensorsApi = sensorsApi
  apiList.push('sensors')

  Promise.all([
    resourcesApi.start(),
    courseApi.start(),
    weatherApi.start(),
    featuresApi.start(),
    autopilotApi.start(),
    radarApi.start(),
    historyApiHttpRegistry.start(),
    trackApiHttpRegistry.start(),
    notificationApi.start(),
    gnssOffsetCorrector.start(),
    sensorsApi.start(),
    bleApi.start()
  ])
  return apiList
}
