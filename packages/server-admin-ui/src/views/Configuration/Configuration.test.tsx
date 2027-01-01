import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, fireEvent, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import PluginConfigurationList from './Configuration'
import { useStore } from '../../store'

const schema = {
  type: 'object',
  properties: { host: { type: 'string', title: 'Host' } }
}

function plugin(id: string, data: Record<string, unknown>, state?: string) {
  return {
    id,
    state,
    name: `Name ${id}`,
    packageName: `pkg-${id}`,
    schema,
    data,
    bundled: true
  }
}

async function openCard(p: ReturnType<typeof plugin>, message: string) {
  ;(window as unknown as { serverRoutesPrefix: string }).serverRoutesPrefix =
    '/skServer'
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    const body = String(url).endsWith('/plugins') ? [p] : {}
    return new Response(JSON.stringify(body), { status: 200 })
  })
  useStore.setState({
    providerStatus: [{ id: p.id, message, type: 'error', statusType: 'plugin' }]
  } as never)
  render(
    <MemoryRouter>
      <PluginConfigurationList />
    </MemoryRouter>
  )
  fireEvent.click(await screen.findByText(p.name))
  await screen.findByText(p.packageName)
  return document.querySelector('.plugin-config-card') as HTMLElement
}

describe('plugin configuration card status', () => {
  beforeEach(() => {
    localStorage.clear()
    useStore.setState({ plugins: [], providerStatus: [] } as never)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('shows the status of a default-enabled plugin that has no saved configuration', async () => {
    const card = await openCard(
      plugin('a', { enabled: true }),
      'Connection refused'
    )
    expect(within(card).getAllByText(/Connection refused/)).toHaveLength(1)
    expect(
      within(card).getByText('Save configuration to enable this plugin')
    ).toBeTruthy()
  })

  it('shows the status once for a plugin with a saved configuration', async () => {
    const card = await openCard(
      plugin('b', { enabled: true, configuration: { host: 'h' } }),
      'Connection refused'
    )
    expect(within(card).getAllByText(/Connection refused/)).toHaveLength(1)
    expect(
      within(card).queryByText('Save configuration to enable this plugin')
    ).toBeNull()
  })

  it('shows no status for a plugin that is not enabled', async () => {
    const card = await openCard(
      plugin('c', { enabled: false }),
      'Connection refused'
    )
    expect(within(card).queryByText(/Connection refused/)).toBeNull()
  })

  it('shows the error of a disabled plugin that failed to load', async () => {
    const card = await openCard(
      plugin('d', { enabled: false }, 'error'),
      'Failed to load: missing import sk_x'
    )
    expect(within(card).getAllByText(/missing import sk_x/)).toHaveLength(1)
  })

  it('shows a load error that enabling a disabled plugin ran into', async () => {
    const p = plugin(
      'e',
      { enabled: false, configuration: { host: 'h' } },
      'stopped'
    )
    const failed = { ...p, state: 'error' }
    let listed = p
    ;(window as unknown as { serverRoutesPrefix: string }).serverRoutesPrefix =
      '/skServer'
    vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        listed = failed
        return new Response('{}', { status: 500 })
      }
      const body = String(url).endsWith('/plugins') ? [listed] : {}
      return new Response(JSON.stringify(body), { status: 200 })
    })
    useStore.setState({
      providerStatus: [
        {
          id: p.id,
          message: 'Failed to load: missing import sk_y',
          type: 'error',
          statusType: 'plugin'
        }
      ]
    } as never)
    render(
      <MemoryRouter>
        <PluginConfigurationList />
      </MemoryRouter>
    )
    fireEvent.click(await screen.findByText(p.name))
    await screen.findByText(p.packageName)
    const card = document.querySelector('.plugin-config-card') as HTMLElement
    expect(within(card).queryByText(/missing import sk_y/)).toBeNull()

    fireEvent.click(
      card.querySelector('input[name="enabled"]') as HTMLInputElement
    )

    expect(await within(card).findByText(/missing import sk_y/)).toBeTruthy()
  })

  it('keeps a later save when the refresh after a failed one comes in last', async () => {
    const p = plugin(
      'f',
      { enabled: true, configuration: { host: 'h' } },
      'running'
    )
    const stale = {
      ...p,
      state: 'error',
      data: { ...p.data, enabled: true }
    }
    let releaseRefresh: () => void = () => {}
    let staleRefreshHandled: () => void = () => {}
    const staleRefreshDone = new Promise<void>((resolve) => {
      staleRefreshHandled = resolve
    })
    let posts = 0
    let refreshes = 0
    ;(window as unknown as { serverRoutesPrefix: string }).serverRoutesPrefix =
      '/skServer'
    vi.spyOn(window, 'alert').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        posts++
        return new Response('{}', { status: posts === 1 ? 500 : 200 })
      }
      if (!String(url).endsWith('/plugins')) {
        return new Response('{}', { status: 200 })
      }
      if (posts === 0) {
        return new Response(JSON.stringify([p]), { status: 200 })
      }
      refreshes++
      await new Promise<void>((resolve) => {
        releaseRefresh = resolve
      })
      const response = new Response(JSON.stringify([stale]), { status: 200 })
      const readBody = response.json.bind(response)
      // The refresh handles the body in the microtasks after reading it,
      // which all run before this timer
      response.json = () =>
        readBody().then((body: unknown) => {
          setTimeout(staleRefreshHandled, 0)
          return body
        })
      return response
    })
    render(
      <MemoryRouter>
        <PluginConfigurationList />
      </MemoryRouter>
    )
    fireEvent.click(await screen.findByText(p.name))
    await screen.findByText(p.packageName)
    const card = document.querySelector('.plugin-config-card') as HTMLElement
    const enabled = () =>
      card.querySelector('input[name="enabled"]') as HTMLInputElement

    fireEvent.click(enabled())
    await vi.waitFor(() => expect(refreshes).toBe(1))
    fireEvent.click(enabled())
    await vi.waitFor(() => expect(posts).toBe(2))
    await vi.waitFor(() => expect(enabled().checked).toBe(false))

    await act(async () => {
      releaseRefresh()
      await staleRefreshDone
    })
    expect(enabled().checked).toBe(false)
  })

  it('shows the schema of a plugin once its binary has loaded', async () => {
    const stub = {
      ...plugin('g', { enabled: false }, 'error'),
      schema: {}
    }
    const recovered = plugin('g', { enabled: true }, 'started')
    let listed = stub
    ;(window as unknown as { serverRoutesPrefix: string }).serverRoutesPrefix =
      '/skServer'
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (init?.method === 'POST') {
        listed = recovered
        return new Response('{}', { status: 200 })
      }
      const body = String(url).endsWith('/plugins') ? [listed] : {}
      return new Response(JSON.stringify(body), { status: 200 })
    })
    render(
      <MemoryRouter>
        <PluginConfigurationList />
      </MemoryRouter>
    )
    fireEvent.click(await screen.findByText(stub.name))
    await screen.findByText(stub.packageName)
    const card = document.querySelector('.plugin-config-card') as HTMLElement
    expect(within(card).queryByText('Host')).toBeNull()

    fireEvent.click(
      card.querySelector('input[name="enabled"]') as HTMLInputElement
    )

    expect(await within(card).findByText('Host')).toBeTruthy()
  })
})
