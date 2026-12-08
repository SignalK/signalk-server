import { ResourceProviderError } from '@signalk/server-api'
import chai from 'chai'
import { v4 as uuidv4 } from 'uuid'
import { startServer } from './ts-servertestutilities'
chai.should()

const RESOURCE_TYPE = 'testThings'
const PROVIDER_ID = 'rejecting-provider'
const REJECTION = 'field "x" is not allowed'

interface FailedResponse {
  state: string
  statusCode: number
  message: string
}

describe('Resources API provider errors', () => {
  let running: Awaited<ReturnType<typeof startServer>>
  let rejection: unknown

  before(async () => {
    running = await startServer()
    running.server.app.resourcesApi.register(PROVIDER_ID, {
      type: RESOURCE_TYPE,
      methods: {
        listResources: () => Promise.reject(rejection),
        getResource: () => Promise.resolve({}),
        setResource: () => Promise.reject(rejection),
        deleteResource: () => Promise.reject(rejection)
      }
    })
  })

  after(async () => {
    await running?.stop()
  })

  beforeEach(() => {
    rejection = new Error(REJECTION)
  })

  const expectFailure = async (
    response: Response,
    status: number,
    text?: string
  ) => {
    response.status.should.equal(status)
    const body = (await response.json()) as FailedResponse
    body.state.should.equal('FAILED')
    body.statusCode.should.equal(status)
    if (text) {
      body.message.should.contain(text)
    }
    return body
  }

  it('returns the provider message with 400 when a create is rejected', async () => {
    await expectFailure(
      await running.post(`/resources/${RESOURCE_TYPE}`, {}),
      400,
      REJECTION
    )
  })

  it('returns the provider message with 400 when an update is rejected', async () => {
    await expectFailure(
      await running.put(`/resources/${RESOURCE_TYPE}/${uuidv4()}`, {}),
      400,
      REJECTION
    )
  })

  it('returns the provider message with 400 when a delete is rejected', async () => {
    await expectFailure(
      await running.del(`/resources/${RESOURCE_TYPE}/${uuidv4()}`),
      400,
      REJECTION
    )
  })

  it('answers a ResourceProviderError with its statusCode', async () => {
    rejection = new ResourceProviderError(REJECTION, 409)
    await expectFailure(
      await running.put(`/resources/${RESOURCE_TYPE}/${uuidv4()}`, {}),
      409,
      REJECTION
    )
  })

  it('answers 400 for a ResourceProviderError without a status', async () => {
    rejection = new ResourceProviderError(REJECTION)
    await expectFailure(
      await running.put(`/resources/${RESOURCE_TYPE}/${uuidv4()}`, {}),
      400,
      REJECTION
    )
  })

  it('reads a statusCode from an error that is not a ResourceProviderError', async () => {
    rejection = Object.assign(new Error(REJECTION), { statusCode: 503 })
    await expectFailure(
      await running.del(`/resources/${RESOURCE_TYPE}/${uuidv4()}`),
      503,
      REJECTION
    )
  })

  it('ignores a statusCode that is not an error status', async () => {
    rejection = new ResourceProviderError(REJECTION, 200)
    await expectFailure(
      await running.put(`/resources/${RESOURCE_TYPE}/${uuidv4()}`, {}),
      400,
      REJECTION
    )
  })

  it('keeps answering 404 when a provider refuses a list', async () => {
    await expectFailure(
      await running.get(`/resources/${RESOURCE_TYPE}?provider=${PROVIDER_ID}`),
      404
    )
  })
})
