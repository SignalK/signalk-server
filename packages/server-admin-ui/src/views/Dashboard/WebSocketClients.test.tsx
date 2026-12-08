import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import WebSocketClients from './WebSocketClients'

const adminLogin = {
  status: 'loggedIn',
  authenticationRequired: true,
  username: 'admin',
  userLevel: 'admin'
}

const login = vi.hoisted(() => ({
  current: {} as Record<string, unknown>
}))

const pushed = vi.hoisted(() => ({ current: null as unknown }))

vi.mock('../../store', () => ({
  useLoginStatus: () => login.current,
  useWebsocketClients: () => pushed.current
}))

const spark = {
  id: 'spark-1',
  ip: '10.0.0.7',
  userAgent: 'ESP32 Websocket Client',
  connectedAt: '2026-10-29T18:00:00.000Z',
  serverEvents: false
}

function listResponse(clients: object[]): Partial<Response> {
  return { ok: true, json: async () => clients }
}

function mockFetch(response: Partial<Response>) {
  const fetchMock = vi.fn().mockResolvedValue(response)
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function renderClients(props: { open?: boolean } = {}) {
  const element = (p: typeof props) => (
    <WebSocketClients open={p.open ?? true} onToggle={() => {}} />
  )
  const result = render(element(props))
  return {
    ...result,
    rerender: (next: typeof props) => result.rerender(element(next)),
    push: (data: unknown, next: typeof props = props) => {
      pushed.current = data
      result.rerender(element(next))
    }
  }
}

function refresh() {
  fireEvent.click(
    screen.getByRole('button', { name: 'Refresh WebSocket Clients' })
  )
}

describe('WebSocketClients', () => {
  beforeEach(() => {
    login.current = { ...adminLogin }
    pushed.current = null
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('asks the server nothing while collapsed', () => {
    const fetchMock = mockFetch(listResponse([spark]))
    const { push } = renderClients({ open: false })
    push([spark])

    expect(screen.getByText('WebSocket Clients')).toBeDefined()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('toggles from its own button, apart from the refresh button', () => {
    mockFetch(listResponse([spark]))
    const onToggle = vi.fn()
    render(<WebSocketClients open={true} onToggle={onToggle} />)
    const toggle = screen.getByRole('button', {
      name: 'Hide WebSocket Clients'
    })
    expect(toggle.tagName).toBe('BUTTON')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')

    fireEvent.click(toggle)
    fireEvent.click(
      screen.getByRole('button', { name: 'Refresh WebSocket Clients' })
    )
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('lists each client with its User-Agent once opened', async () => {
    mockFetch(listResponse([spark]))
    const { rerender } = renderClients({ open: false })
    rerender({ open: true })

    expect(await screen.findByText('ESP32 Websocket Client')).toBeDefined()
    expect(screen.getByText('10.0.0.7')).toBeDefined()
    expect(screen.queryByText('Admin UI')).toBeNull()
  })

  it('marks the connections of the admin UI', async () => {
    mockFetch(listResponse([{ ...spark, serverEvents: true }]))
    renderClients()

    const badge = await screen.findByText('Admin UI')
    expect(badge.getAttribute('title')).toBe(
      'Receives server events, as the admin UI does'
    )
  })

  it('shows the list the server pushes without asking again', async () => {
    const fetchMock = mockFetch(listResponse([spark]))
    const { push } = renderClients()
    await screen.findByText('ESP32 Websocket Client')

    push([{ ...spark, id: 'spark-2', userAgent: 'KIP' }])

    expect(screen.getByText('KIP')).toBeDefined()
    expect(screen.queryByText('ESP32 Websocket Client')).toBeNull()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('ignores a list pushed before it opened', async () => {
    mockFetch(listResponse([spark]))
    const { push, rerender } = renderClients({ open: false })
    push([{ ...spark, userAgent: 'KIP' }], { open: false })

    rerender({ open: true })

    expect(await screen.findByText('ESP32 Websocket Client')).toBeDefined()
    expect(screen.queryByText('KIP')).toBeNull()
  })

  it('treats a pushed list with malformed entries as unavailable', async () => {
    mockFetch(listResponse([spark]))
    const { push } = renderClients()
    await screen.findByText('ESP32 Websocket Client')

    push([spark, null])

    expect(screen.getByText('The client list is not available.')).toBeDefined()
  })

  it('keeps a pushed list over the answer to an earlier request', async () => {
    const requests: ((response: Partial<Response>) => void)[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Partial<Response>>((resolve) => {
            requests.push(resolve)
          })
      )
    )
    const { push } = renderClients()
    push([{ ...spark, userAgent: 'KIP' }])

    await act(async () => requests[0](listResponse([spark])))

    expect(screen.getByText('KIP')).toBeDefined()
    expect(screen.queryByText('ESP32 Websocket Client')).toBeNull()
  })

  it('reloads the list from the refresh button', async () => {
    const fetchMock = mockFetch(listResponse([spark]))
    renderClients()
    await screen.findByText('ESP32 Websocket Client')

    refresh()

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  })

  it('keeps the pending request and reloads once it answers', async () => {
    const requests: {
      signal: AbortSignal
      answer: (response: Partial<Response>) => void
    }[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise<Partial<Response>>((resolve) => {
            requests.push({
              signal: init.signal as AbortSignal,
              answer: resolve
            })
          })
      )
    )
    renderClients()
    refresh()
    refresh()

    expect(requests).toHaveLength(1)
    expect(requests[0].signal.aborted).toBe(false)
    await act(async () => requests[0].answer(listResponse([spark])))
    expect(screen.getByText('ESP32 Websocket Client')).toBeDefined()

    expect(requests).toHaveLength(2)
    await act(async () =>
      requests[1].answer(listResponse([{ ...spark, userAgent: 'KIP' }]))
    )
    expect(screen.getByText('KIP')).toBeDefined()
  })

  it('gives up on a request that never answers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const fetchMock = vi
        .fn()
        .mockImplementationOnce(
          (_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener('abort', () =>
                reject(new DOMException('Aborted', 'AbortError'))
              )
            })
        )
        .mockResolvedValue(listResponse([spark]))
      vi.stubGlobal('fetch', fetchMock)
      renderClients()
      refresh()

      await act(() => vi.advanceTimersByTimeAsync(59000))
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await act(() => vi.advanceTimersByTimeAsync(1000))
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(await screen.findByText('ESP32 Websocket Client')).toBeDefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('says so when the server refuses the list', async () => {
    mockFetch(listResponse([spark]))
    renderClients()
    await screen.findByText('ESP32 Websocket Client')

    mockFetch({ ok: false })
    refresh()

    expect(
      await screen.findByText('The client list is not available.')
    ).toBeDefined()
    expect(screen.queryByText('ESP32 Websocket Client')).toBeNull()
  })

  it('treats an answer that is not a list as unavailable', async () => {
    mockFetch({ ok: true, json: async () => ({ error: 'portal' }) })
    renderClients()

    expect(
      await screen.findByText('The client list is not available.')
    ).toBeDefined()
  })

  it('treats a list with malformed entries as unavailable', async () => {
    mockFetch(listResponse([spark]))
    renderClients()
    await screen.findByText('ESP32 Websocket Client')

    mockFetch(listResponse([spark, null as unknown as object]))
    refresh()
    expect(
      await screen.findByText('The client list is not available.')
    ).toBeDefined()

    mockFetch(listResponse([spark]))
    refresh()
    await screen.findByText('ESP32 Websocket Client')

    mockFetch(listResponse([{ ...spark, userAgent: { name: 'x' } }]))
    refresh()
    expect(
      await screen.findByText('The client list is not available.')
    ).toBeDefined()
  })

  it('is not shown to users who are not admins', () => {
    const fetchMock = mockFetch(listResponse([spark]))
    login.current = { ...adminLogin, userLevel: 'readonly' }
    const { container } = renderClients()

    expect(container.textContent).toBe('')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('is shown to everyone when security is off', async () => {
    mockFetch(listResponse([spark]))
    login.current = { status: 'notLoggedIn', authenticationRequired: false }
    renderClients()

    expect(await screen.findByText('ESP32 Websocket Client')).toBeDefined()
  })

  it('hides the list from the next login before its own answer', async () => {
    mockFetch(listResponse([spark]))
    const { rerender } = renderClients()
    await screen.findByText('ESP32 Websocket Client')

    vi.stubGlobal('fetch', vi.fn().mockReturnValue(new Promise(() => {})))
    login.current = { ...adminLogin, username: 'bob' }
    rerender({})

    expect(screen.queryByText('ESP32 Websocket Client')).toBeNull()
  })

  it('aborts the pending request when it goes away', () => {
    const fetchMock = vi.fn().mockReturnValue(new Promise(() => {}))
    vi.stubGlobal('fetch', fetchMock)
    const { unmount } = renderClients()
    const { signal } = fetchMock.mock.calls[0][1] as RequestInit
    expect(signal?.aborted).toBe(false)

    unmount()
    expect(signal?.aborted).toBe(true)
  })
})
