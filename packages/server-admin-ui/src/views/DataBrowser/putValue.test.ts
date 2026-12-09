import { describe, it, expect, afterEach, vi } from 'vitest'
import { putValue } from './putValue'

const HREF = '/signalk/v1/requests/abc'

function reply(status: number, body: unknown): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    text: async () => text
  } as unknown as Response
}

const pending = (status: number) =>
  reply(status, { state: 'PENDING', statusCode: 202, href: HREF })

describe('putValue', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('sends the value to the path of the own vessel', async () => {
    const fetchMock = vi.fn(async () =>
      reply(200, { state: 'COMPLETED', statusCode: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)

    expect(await putValue('zigbee.main.siren#1.sound', 'tone_chirp')).toEqual({
      result: 'completed'
    })
    expect(fetchMock).toHaveBeenCalledWith(
      '/signalk/v1/api/vessels/self/zigbee/main/siren%231/sound',
      expect.objectContaining({
        method: 'PUT',
        credentials: 'include',
        body: JSON.stringify({ value: 'tone_chirp' })
      })
    )
  })

  it('names the handler it is given', async () => {
    const fetchMock = vi.fn(async () =>
      reply(200, { state: 'COMPLETED', statusCode: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)

    await putValue('a.b', 1, 'plugin-b')
    expect(fetchMock).toHaveBeenCalledWith(
      '/signalk/v1/api/vessels/self/a/b',
      expect.objectContaining({
        body: JSON.stringify({ value: 1, source: 'plugin-b' })
      })
    )
  })

  it('passes on the handlers of a path that several serve', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply(400, {
          state: 'COMPLETED',
          statusCode: 400,
          message: 'there are multiple sources',
          sources: ['plugin-a', 'plugin-b']
        })
      )
    )
    expect(await putValue('a.b', 1)).toEqual({
      result: 'failed',
      statusCode: 400,
      message: 'there are multiple sources',
      sources: ['plugin-a', 'plugin-b']
    })
  })

  it('follows a pending request until it completes', async () => {
    vi.useFakeTimers()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(pending(202))
      .mockResolvedValueOnce(pending(200))
      .mockResolvedValueOnce(
        reply(200, { state: 'COMPLETED', statusCode: 200, href: HREF })
      )
    vi.stubGlobal('fetch', fetchMock)

    const outcome = putValue('electrical.switches.bank.1.state', true)
    await vi.runAllTimersAsync()
    expect(await outcome).toEqual({ result: 'completed' })
    expect(fetchMock).toHaveBeenLastCalledWith(
      HREF,
      expect.objectContaining({ credentials: 'include' })
    )
  })

  it('reports the status and message a handler fails with', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(pending(202))
        .mockResolvedValueOnce(
          reply(200, {
            state: 'COMPLETED',
            statusCode: 502,
            message: 'device offline',
            href: HREF
          })
        )
    )

    const outcome = putValue('a.b', 1)
    await vi.runAllTimersAsync()
    expect(await outcome).toEqual({
      result: 'failed',
      statusCode: 502,
      message: 'device offline'
    })
  })

  it('reports a PUT the server refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply(405, {
          state: 'COMPLETED',
          statusCode: 405,
          message: 'PUT not supported for a.b'
        })
      )
    )
    expect(await putValue('a.b', 1)).toEqual({
      result: 'failed',
      statusCode: 405,
      message: 'PUT not supported for a.b'
    })
  })

  it('reports a plain-text error without its markup', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply(
          401,
          "You do not have permission to view this resource, <a href='/admin/#/login'>Please Login</a>"
        )
      )
    )
    expect(await putValue('a.b', 1)).toEqual({
      result: 'failed',
      statusCode: 401,
      message: 'You do not have permission to view this resource, Please Login'
    })
  })

  it('keeps angle brackets that are not a link', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply(500, 'value < 5 or > 10'))
    )
    expect(await putValue('a.b', 1)).toEqual({
      result: 'failed',
      statusCode: 500,
      message: 'value < 5 or > 10'
    })
  })

  it('fails on an error reply that names no status of its own', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(pending(202))
        .mockResolvedValueOnce(reply(429, { message: 'Too many requests' }))
    )

    const outcome = putValue('a.b', 1)
    await vi.runAllTimersAsync()
    expect(await outcome).toEqual({
      result: 'failed',
      statusCode: 429,
      message: 'Too many requests'
    })
  })

  it('stops waiting for a request that stays pending', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => pending(202))
    )

    const outcome = putValue('a.b', 1)
    await vi.runAllTimersAsync()
    expect(await outcome).toEqual({ result: 'unanswered' })
  })

  it('stops waiting for a PUT response that never comes', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError'))
            )
          })
      )
    )

    const outcome = putValue('a.b', 1)
    await vi.runAllTimersAsync()
    expect(await outcome).toEqual({ result: 'unanswered' })
  })

  it('reports a request that does not reach the server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      })
    )
    expect(await putValue('a.b', 1)).toEqual({
      result: 'failed',
      message: 'Failed to fetch'
    })
  })
})
