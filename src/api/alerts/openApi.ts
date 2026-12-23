import { OpenApiDescription } from '../swagger'
import { typeboxToOpenApiSchemas } from '../openApiSchemas'
import {
  AcknowledgeAlertRequestSchema,
  AlertClearReasonSchema,
  AlertConditionRequestSchema,
  AlertPrioritySchema,
  AlertSchema,
  AlertStateSchema,
  AlertsProviderStatusSchema,
  AlertsStatusSchema,
  ErrorResponseSchema,
  EscalateAlertRequestSchema,
  HistoryEntrySchema,
  HistoryEventTypeSchema,
  HistoryQueryResultSchema,
  IsoTimeSchema,
  MAX_ALERT_CONTEXT_LENGTH,
  OkResponseSchema,
  RaiseAlertRequestSchema,
  SilenceAlertRequestSchema,
  TransitionResultSchema
} from '@signalk/server-api/typebox'

const ALERTS_API_PATH = '/signalk/v2/api/alerts'

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
const response = (name: string) => ({ $ref: `#/components/responses/${name}` })
const json = (schema: object) => ({ 'application/json': { schema } })
const ok = (description: string, schemaName: string) => ({
  description,
  content: json(ref(schemaName))
})
const requestBody = (schemaName: string, required: boolean) => ({
  required,
  content: json(ref(schemaName))
})

/** The failures every route but `/status` shares. */
const commonFailures = {
  '503': response('ProviderUnavailable'),
  default: response('ErrorResponse')
}

const alertIdParameter = [{ $ref: '#/components/parameters/AlertId' }]

const alertsApiDoc = {
  openapi: '3.0.0',
  info: {
    version: '2.0.0',
    title: 'Signal K Alerts API',
    description:
      'Alert lifecycle management: one active alert per path, ' +
      'acknowledgment, silencing, escalation and an audit trail. The ' +
      'lifecycle runs in an alerts provider plugin; while none is ' +
      'registered every route except `/status` answers 503.',
    termsOfService: 'http://signalk.org/terms/',
    license: {
      name: 'Apache 2.0',
      url: 'http://www.apache.org/licenses/LICENSE-2.0.html'
    }
  },
  externalDocs: {
    url: 'http://signalk.org/specification/',
    description: 'Signal K specification.'
  },
  servers: [{ url: ALERTS_API_PATH }],
  tags: [
    { name: 'Alerts', description: 'The active alert set' },
    { name: 'Actions', description: 'Lifecycle actions on one alert' },
    { name: 'History', description: 'The audit trail' }
  ],
  components: {
    schemas: {
      ...typeboxToOpenApiSchemas([
        IsoTimeSchema,
        AlertPrioritySchema,
        AlertStateSchema,
        AlertClearReasonSchema,
        HistoryEventTypeSchema,
        AlertSchema,
        RaiseAlertRequestSchema,
        AcknowledgeAlertRequestSchema,
        SilenceAlertRequestSchema,
        EscalateAlertRequestSchema,
        AlertConditionRequestSchema,
        TransitionResultSchema,
        HistoryEntrySchema,
        HistoryQueryResultSchema,
        AlertsProviderStatusSchema,
        AlertsStatusSchema,
        OkResponseSchema,
        ErrorResponseSchema
      ])
    },
    responses: {
      ErrorResponse: {
        description: 'Failed operation',
        content: json(ref('ErrorResponse'))
      },
      BadRequest: {
        description: 'The request does not match its schema',
        content: json(ref('ErrorResponse'))
      },
      NotFound: {
        description: 'No alert with that id',
        content: json(ref('ErrorResponse'))
      },
      ProviderUnavailable: {
        description: 'No alerts provider plugin is registered',
        content: json(ref('ErrorResponse'))
      }
    },
    parameters: {
      AlertId: {
        name: 'id',
        in: 'path',
        required: true,
        schema: { type: 'string' }
      }
    }
  },
  paths: {
    '/': {
      get: {
        tags: ['Alerts'],
        summary: 'The active alert set, in the order an operator reads it.',
        parameters: [
          {
            name: 'state',
            in: 'query',
            description: 'Repeat to match any of several states.',
            schema: { type: 'array', items: ref('AlertState') },
            style: 'form',
            explode: true
          },
          {
            name: 'priority',
            in: 'query',
            description: 'Repeat to match any of several priorities.',
            schema: { type: 'array', items: ref('AlertPriority') },
            style: 'form',
            explode: true
          },
          { name: 'group', in: 'query', schema: { type: 'string' } },
          { name: 'stale', in: 'query', schema: { type: 'boolean' } }
        ],
        responses: {
          '200': {
            description: 'The active alerts',
            content: json({ type: 'array', items: ref('Alert') })
          },
          '400': response('BadRequest'),
          ...commonFailures
        }
      },
      post: {
        tags: ['Alerts'],
        summary: 'Raise an alert, or update the one already on that path.',
        requestBody: requestBody('RaiseAlertRequest', true),
        responses: {
          '201': ok('The alert', 'Alert'),
          '400': response('BadRequest'),
          '409': {
            description: 'The active alert limit is reached',
            content: json(ref('ErrorResponse'))
          },
          ...commonFailures
        }
      }
    },
    '/status': {
      get: {
        tags: ['Alerts'],
        summary:
          'Which plugin provides alerts, whether its store is healthy, and ' +
          'how many alert deltas were dropped while none was registered.',
        responses: {
          '200': ok('Alerts status', 'AlertsStatus'),
          default: response('ErrorResponse')
        }
      }
    },
    '/history': {
      get: {
        tags: ['History'],
        summary: 'The audit trail, newest first.',
        parameters: [
          {
            name: 'from',
            in: 'query',
            description: 'Any ISO 8601 instant with an offset.',
            schema: { type: 'string', format: 'date-time' }
          },
          {
            name: 'to',
            in: 'query',
            description: 'Any ISO 8601 instant with an offset.',
            schema: { type: 'string', format: 'date-time' }
          },
          { name: 'alertId', in: 'query', schema: { type: 'string' } },
          { name: 'path', in: 'query', schema: { type: 'string' } },
          {
            name: 'context',
            in: 'query',
            schema: { type: 'string', maxLength: MAX_ALERT_CONTEXT_LENGTH }
          },
          {
            name: 'eventType',
            in: 'query',
            description: 'Repeat to match any of several event types.',
            schema: { type: 'array', items: ref('HistoryEventType') },
            style: 'form',
            explode: true
          },
          {
            name: 'limit',
            in: 'query',
            schema: { type: 'integer', minimum: 0 }
          },
          {
            name: 'before',
            in: 'query',
            description:
              'Cursor from the `next` of the previous page; returns older entries',
            schema: { type: 'string' }
          }
        ],
        responses: {
          '200': ok(
            'One page of matching entries, newest first',
            'HistoryQueryResult'
          ),
          '400': response('BadRequest'),
          ...commonFailures
        }
      }
    },
    '/silence-all': {
      post: {
        tags: ['Actions'],
        summary:
          'Silence every alert waiting for acknowledgment that is not ' +
          'already silenced, each for its maximum duration.',
        responses: {
          '200': ok('Silenced', 'OkResponse'),
          ...commonFailures
        }
      }
    },
    '/{id}': {
      get: {
        tags: ['Alerts'],
        summary: 'One alert.',
        parameters: alertIdParameter,
        responses: {
          '200': ok('The alert', 'Alert'),
          '404': response('NotFound'),
          ...commonFailures
        }
      }
    },
    '/{id}/acknowledge': {
      post: {
        tags: ['Actions'],
        summary: 'Acknowledge an alert.',
        parameters: alertIdParameter,
        requestBody: requestBody('AcknowledgeAlertRequest', false),
        responses: {
          '200': ok('The transition', 'TransitionResult'),
          '400': response('BadRequest'),
          '404': response('NotFound'),
          '409': {
            description:
              'The alert moved on to a newer occurrence than the one given',
            content: json(ref('ErrorResponse'))
          },
          ...commonFailures
        }
      }
    },
    '/{id}/escalate': {
      post: {
        tags: ['Actions'],
        summary: 'Raise an alert to a higher priority.',
        parameters: alertIdParameter,
        requestBody: requestBody('EscalateAlertRequest', true),
        responses: {
          '200': ok('The escalated alert', 'Alert'),
          '400': {
            description: 'The priority is unknown or not above the current one',
            content: json(ref('ErrorResponse'))
          },
          '404': response('NotFound'),
          ...commonFailures
        }
      }
    },
    '/{id}/silence': {
      post: {
        tags: ['Actions'],
        summary: 'Silence one alert, for a while.',
        parameters: alertIdParameter,
        requestBody: requestBody('SilenceAlertRequest', false),
        responses: {
          '200': ok('The silenced alert', 'Alert'),
          '400': response('BadRequest'),
          '404': response('NotFound'),
          ...commonFailures
        }
      }
    },
    '/{id}/condition': {
      put: {
        tags: ['Actions'],
        summary: 'Report whether the condition is still present.',
        parameters: alertIdParameter,
        requestBody: requestBody('AlertConditionRequest', true),
        responses: {
          '200': ok('The transition', 'TransitionResult'),
          '400': response('BadRequest'),
          '404': response('NotFound'),
          ...commonFailures
        }
      }
    }
  }
}

export const alertsApiRecord = {
  name: 'alerts',
  path: ALERTS_API_PATH,
  apiDoc: alertsApiDoc as unknown as OpenApiDescription
}
