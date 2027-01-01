import { expect } from 'chai'
import {
  completeRequest,
  createRequest,
  queryRequest,
  resetRequests
} from '../dist/requestResponse'

describe('completeRequest', () => {
  const app = { intervals: [] as NodeJS.Timeout[] }

  afterEach(() => {
    app.intervals.forEach((interval) => clearInterval(interval))
    resetRequests()
  })

  it('keeps the result of a request pruned before it completed', async () => {
    const request = await createRequest(app, 'accessRequest', {
      requestId: 'pruned-request',
      accessRequest: { clientId: 'device', description: 'device' }
    })
    resetRequests()

    completeRequest(request, {
      statusCode: 200,
      data: { permission: 'APPROVED' }
    })

    const reply = await queryRequest('pruned-request')
    expect(reply.state).to.equal('COMPLETED')
    expect(reply.statusCode).to.equal(200)
  })

  it('leaves a newer request with the same id in place', async () => {
    const earlier = await createRequest(app, 'accessRequest', {
      requestId: 'reused-request',
      accessRequest: { clientId: 'device', description: 'first' }
    })
    resetRequests()
    await createRequest(app, 'accessRequest', {
      requestId: 'reused-request',
      accessRequest: { clientId: 'device', description: 'second' }
    })

    completeRequest(earlier, { statusCode: 200 })

    expect((await queryRequest('reused-request')).state).to.equal('PENDING')
  })
})
