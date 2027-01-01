import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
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

    expect(
      await screen.findByText(/new token for device-a arrived after/)
    ).toBeInTheDocument()
    expect(screen.queryByDisplayValue('token-of-a')).toBeNull()
    expect(alertSpy).not.toHaveBeenCalled()
  })

  it('keeps the newer token when an earlier request answers last', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    askForToken()
    tokenRequests[1].resolve(tokenResponse('newer'))
    expect(await screen.findByDisplayValue('newer')).toBeInTheDocument()
    tokenRequests[0].resolve(tokenResponse('older'))

    expect(
      await screen.findByText(/new token for device-a arrived after/)
    ).toBeInTheDocument()
    expect(screen.getByDisplayValue('newer')).toBeInTheDocument()
    expect(screen.queryByDisplayValue('older')).toBeNull()
  })

  it('says the outcome is unknown when the answer is lost', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    tokenRequests[0].reject(new TypeError('Failed to fetch'))

    expect(
      await screen.findByText(/A new token may have been issued/)
    ).toBeInTheDocument()
    expect(alertSpy).not.toHaveBeenCalled()
  })

  it('says the outcome is unknown when the token body breaks off', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    tokenRequests[0].resolve(new Response('{"tok', { status: 200 }))

    expect(
      await screen.findByText(/A new token may have been issued/)
    ).toBeInTheDocument()
  })

  it('keeps reserved characters in the client ID of the token request', async () => {
    devices.push({
      clientId: 'device#c',
      description: 'Device C',
      permissions: 'readonly'
    })
    try {
      render(<Devices />)
      await openDevice('Device C')
      askForToken()

      expect(vi.mocked(fetch)).toHaveBeenCalledWith(
        '/skServer/security/devices/device%23c/token',
        expect.anything()
      )
    } finally {
      devices.pop()
    }
  })

  it('shows a refusal in the form, not in a popup', async () => {
    render(<Devices />)
    await openDevice('Device A')
    askForToken()
    tokenRequests[0].resolve(
      new Response(JSON.stringify({ error: 'Device access has expired' }), {
        status: 409
      })
    )

    expect(
      await screen.findByText('Device access has expired (device-a)')
    ).toBeInTheDocument()
    expect(alertSpy).not.toHaveBeenCalled()
  })
})
