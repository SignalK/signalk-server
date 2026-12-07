import { expect } from 'chai'
import type { Context } from '@signalk/server-api'
import { initAlertsRoutes } from '../../../src/api/alerts'
import { alertsApiRecord } from '../../../src/api/alerts/openApi'
import { AlertsApiRegistry } from '../../../src/api/alerts/registry'
import { FakeRouter } from './helpers/fakeRouter'

/** Only the parts of the document these tests read. */
interface AlertsOpenApiDoc {
  servers: { url: string }[]
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>
  components: {
    schemas: Record<string, { required?: string[] }>
    responses: Record<string, unknown>
    parameters: Record<string, unknown>
  }
}

const doc = alertsApiRecord.apiDoc as unknown as AlertsOpenApiDoc

/** Every `$ref` anywhere in the document. */
function refs(node: unknown): string[] {
  if (Array.isArray(node)) {
    return node.flatMap(refs)
  }
  if (typeof node !== 'object' || node === null) {
    return []
  }
  return Object.entries(node).flatMap(([key, value]) =>
    key === '$ref' && typeof value === 'string' ? [value] : refs(value)
  )
}

function operations() {
  return Object.entries(doc.paths).flatMap(([url, ops]) =>
    Object.entries(ops).map(([method, op]) => ({ url, method, op }))
  )
}

describe('alerts OpenAPI document', () => {
  it('serves under the path it documents', () => {
    expect(alertsApiRecord.name).to.equal('alerts')
    expect(doc.servers[0].url).to.equal(alertsApiRecord.path)
  })

  it('documents every route the API registers, and no others', () => {
    const router = new FakeRouter()
    const registry = new AlertsApiRegistry({
      selfContext: 'vessels.self' as Context,
      handleMessage: () => {},
      emit: () => true
    })
    initAlertsRoutes(router.asRouter(), registry)
    registry.stop()

    const served = Array.from(router.routes.keys())
      .map((route) => {
        const [method, url] = route.split(' ')
        const relative = url.slice(alertsApiRecord.path.length) || '/'
        return `${method} ${relative.replace(':id', '{id}')}`
      })
      .sort()
    const documented = operations()
      .map(({ url, method }) => `${method.toUpperCase()} ${url}`)
      .sort()

    expect(documented).to.deep.equal(served)
  })

  it('resolves every reference it makes', () => {
    const sections: Record<string, Record<string, unknown>> = {
      schemas: doc.components.schemas,
      responses: doc.components.responses,
      parameters: doc.components.parameters
    }
    const dangling = refs(doc).filter((ref) => {
      const [, , section, name] = ref.split('/')
      return sections[section]?.[name] === undefined
    })

    expect(dangling).to.deep.equal([])
  })

  it('documents the status the routes answer without a provider', () => {
    const missing = operations()
      .filter(({ url }) => url !== '/status')
      .filter(({ op }) => op.responses['503'] === undefined)
      .map(({ url, method }) => `${method} ${url}`)

    expect(missing).to.deep.equal([])
  })

  it('documents the occurrence conflict on acknowledge', () => {
    expect(doc.paths['/{id}/acknowledge'].post.responses).to.have.property(
      '409'
    )
  })

  it('describes the status as the server reports it', () => {
    expect(doc.components.schemas.AlertsStatus.required).to.have.members([
      'provider',
      'droppedWhileUnavailable'
    ])
  })

  it('describes what a failed request returns', () => {
    expect(doc.components.schemas.ErrorResponse.required).to.have.members([
      'state',
      'statusCode',
      'message'
    ])
  })

  it('states exclusive bounds in the OpenAPI 3.0 form', () => {
    const silence = doc.components.schemas.SilenceAlertRequest as {
      properties: { duration: Record<string, unknown> }
    }
    expect(silence.properties.duration).to.include({
      minimum: 0,
      exclusiveMinimum: true
    })
  })
})
