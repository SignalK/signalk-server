import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { LoginStatus } from '../../store/types'
import Devices from './Devices'

const store = vi.hoisted(() => ({
  loginStatus: {
    status: 'loggedIn',
    authenticationRequired: true
  } as LoginStatus
}))

vi.mock('../../store', () => ({
  useLoginStatus: () => store.loginStatus
}))

const devices = [
  { clientId: 'device-a', description: 'Device A', permissions: 'readonly' },
  { clientId: 'device-b', description: 'Device B', permissions: 'readonly' }
]

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const tokenResponse = (token: string) =>
  new Response(JSON.stringify({ token }), { status: 200 })

describe('Devices: new token', () => {
  let tokenRequests: Array<ReturnType<typeof deferred<Response>>>
  let alertSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    tokenRequests = []
    alertSpy = vi.fn()
    vi.stubGlobal('alert', alertSpy)
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true)
    )
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (init?.method === 'POST' && url.endsWith('/token')) {
          const request = deferred<Response>()
          tokenRequests.push(request)
          return request.promise
        }
        return Promise.resolve(
          new Response(JSON.stringify(devices), { status: 200 })
        )
      })
    )
    window.serverRoutesPrefix = '/skServer'
    // jsdom does not lay out pages
    Element.prototype.scrollIntoView = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function openDevice(description: string) {
    fireEvent.click(await screen.findByText(description))
  }

  const askForToken = () =>
    fireEvent.click(screen.getByRole('button', { name: 'New token' }))

  it('shows the token under the device it was issued for', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    tokenRequests[0].resolve(tokenResponse('token-of-a'))

    expect(await screen.findByDisplayValue('token-of-a')).toBeInTheDocument()
  })

  it('does not show a token under a device opened while it was issued', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    await openDevice('Device B')
    tokenRequests[0].resolve(tokenResponse('token-of-a'))

    await waitFor(() => expect(alertSpy).toHaveBeenCalled())
    expect(alertSpy.mock.calls[0][0]).toContain('device-a')
    expect(screen.queryByDisplayValue('token-of-a')).toBeNull()
  })

  it('keeps the newer token when an earlier request answers last', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    askForToken()
    tokenRequests[1].resolve(tokenResponse('newer'))
    expect(await screen.findByDisplayValue('newer')).toBeInTheDocument()
    tokenRequests[0].resolve(tokenResponse('older'))

    await waitFor(() => expect(alertSpy).toHaveBeenCalled())
    expect(screen.getByDisplayValue('newer')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('older')).toBeNull()
  })

  it('says so when the server cannot be reached', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    tokenRequests[0].reject(new TypeError('Failed to fetch'))

    await waitFor(() =>
      expect(alertSpy).toHaveBeenCalledWith(
        'Unable to reach the server; no new token was issued'
      )
    )
  })
})
