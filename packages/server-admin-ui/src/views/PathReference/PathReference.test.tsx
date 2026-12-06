import { afterEach, describe, it, expect, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HashRouter } from 'react-router-dom'
import { ROUTER_FUTURE_FLAGS } from '../../routerFuture'
import PathReference from './PathReference'

const PATH_REFERENCE_URL = '/admin/#/documentation/paths'

const PATHS = {
  '/vessels/*/navigation/anchor/position': {
    description: 'Anchor position',
    updateContract: 'event'
  },
  '/vessels/*/navigation/speedOverGround': {
    description: 'Speed over ground',
    units: 'm/s',
    updateContract: 'periodic'
  },
  '/vessels/*/electrical/batteries/RegExp': {
    description: 'Battery shape'
  }
}

const FILTER_PATHS = {
  '/vessels/*/environment/water/temperature': {
    description: 'Water temperature',
    units: 'K'
  },
  '/vessels/*/navigation/speedOverGround': {
    description: 'Speed over ground',
    units: 'm/s'
  },
  '/vessels/*/navigation/temperature': {
    description: 'Navigation temperature',
    units: 'K'
  }
}

const renderReference = (
  staleness?: Record<string, unknown>,
  paths: Record<string, unknown> = PATHS
) => {
  vi.stubGlobal('serverRoutesPrefix', '/skServer')
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string) =>
      Promise.resolve(
        url.endsWith('/settings')
          ? staleness
            ? { ok: true, json: async () => ({ staleness }) }
            : { ok: false, status: 401, json: async () => ({}) }
          : { ok: true, json: async () => paths }
      )
    )
  )
  return render(
    <HashRouter future={ROUTER_FUTURE_FLAGS}>
      <PathReference />
    </HashRouter>
  )
}

const timeoutCell = (description: string) =>
  screen.getByText(description).closest('tr')!.querySelectorAll('td')[3]!

const initialUrl = window.location.href
const initialHistoryState = window.history.state

afterEach(() => {
  cleanup()
  window.history.replaceState(initialHistoryState, '', initialUrl)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('PathReference bookmarkable search', () => {
  it('restores a search and filters the paths from a deep link', async () => {
    window.history.replaceState(null, '', `${PATH_REFERENCE_URL}?q=m%2Fs`)
    renderReference()

    expect(await screen.findByRole('textbox', { name: 'Search' })).toHaveValue(
      'm/s'
    )
    expect(screen.getByText('Speed over ground')).toBeInTheDocument()
    expect(screen.queryByText('Anchor position')).not.toBeInTheDocument()
  })

  it('updates and clears the URL without adding history entries', async () => {
    window.history.replaceState(null, '', `${PATH_REFERENCE_URL}?keep=1`)
    const historyLength = window.history.length
    const user = userEvent.setup()
    renderReference()

    const input = await screen.findByRole('textbox', { name: 'Search' })
    await user.type(input, 'Anchor position')

    expect(input).toHaveValue('Anchor position')
    expect(window.location.hash).toBe(
      '#/documentation/paths?keep=1&q=Anchor+position'
    )
    await waitFor(() => {
      expect(screen.queryByText('Speed over ground')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Anchor position')).toBeInTheDocument()

    await user.clear(input)

    expect(window.location.hash).toBe('#/documentation/paths?keep=1')
    expect(await screen.findByText('Speed over ground')).toBeInTheDocument()
    expect(window.history.length).toBe(historyLength)
  })

  it('restores group and unit filters from a deep link', async () => {
    window.history.replaceState(
      null,
      '',
      `${PATH_REFERENCE_URL}?group=navigation&unit=K`
    )
    renderReference(undefined, FILTER_PATHS)

    expect(await screen.findByRole('combobox', { name: 'Group' })).toHaveValue(
      'navigation'
    )
    expect(screen.getByRole('combobox', { name: 'Units' })).toHaveValue('K')
    expect(screen.getByText('Navigation temperature')).toBeInTheDocument()
    expect(screen.queryByText('Speed over ground')).not.toBeInTheDocument()
    expect(screen.queryByText('Water temperature')).not.toBeInTheDocument()
  })

  it('stores group and unit selections in the URL', async () => {
    window.history.replaceState(null, '', PATH_REFERENCE_URL)
    const user = userEvent.setup()
    renderReference(undefined, FILTER_PATHS)

    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Group' }),
      'environment'
    )
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Units' }),
      'K'
    )

    expect(window.location.hash).toBe(
      '#/documentation/paths?group=environment&unit=K'
    )
    expect(screen.getByText('Water temperature')).toBeInTheDocument()
    expect(screen.queryByText('Navigation temperature')).not.toBeInTheDocument()

    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Group' }),
      'all'
    )
    expect(window.location.hash).toBe('#/documentation/paths?unit=K')
  })

  it('links each path to a search for that path', async () => {
    window.history.replaceState(null, '', `${PATH_REFERENCE_URL}?unit=K`)
    const user = userEvent.setup()
    renderReference(undefined, FILTER_PATHS)

    await user.click(
      await screen.findByRole('link', { name: 'environment.water.temperature' })
    )

    expect(window.location.hash).toBe(
      '#/documentation/paths?q=environment.water.temperature'
    )
    expect(screen.getByRole('textbox', { name: 'Search' })).toHaveValue(
      'environment.water.temperature'
    )
    expect(screen.getByText('Water temperature')).toBeInTheDocument()
    expect(screen.queryByText('Navigation temperature')).not.toBeInTheDocument()
    expect(screen.getByText('Water temperature').closest('tr')).toHaveAttribute(
      'aria-expanded',
      'false'
    )
  })

  it('filters by a unit clicked in the listing', async () => {
    window.history.replaceState(null, '', `${PATH_REFERENCE_URL}?q=temperature`)
    const historyLength = window.history.length
    const user = userEvent.setup()
    renderReference(undefined, FILTER_PATHS)

    await screen.findByText('Water temperature')
    await user.click(screen.getAllByRole('link', { name: 'K' })[0]!)

    expect(window.location.hash).toBe(
      '#/documentation/paths?q=temperature&unit=K'
    )
    expect(screen.getByRole('combobox', { name: 'Units' })).toHaveValue('K')
    expect(window.history.length).toBe(historyLength)
  })
})

describe('PathReference update contracts', () => {
  it('marks an event-driven path so its absence of updates reads as intended', async () => {
    renderReference()
    await waitFor(() => {
      expect(screen.getByText('Anchor position')).to.not.equal(null)
    })

    const badge = screen.getByText('event')
    expect(badge).to.not.equal(null)
    expect(badge.getAttribute('title')).to.contain('never marked stale')
  })

  it('labels a path declared periodic as periodic', async () => {
    renderReference()
    await waitFor(() => {
      expect(screen.getByText('Speed over ground')).to.not.equal(null)
    })

    expect(screen.queryAllByText('event')).to.have.lengthOf(1)
    expect(screen.queryAllByText('periodic')).to.have.lengthOf(1)
  })

  it('marks an entry with no contract as not applicable', async () => {
    // Container shapes and registry scaffolding are not paths that update,
    // so they must not be shown as periodic.
    renderReference()
    await waitFor(() => {
      expect(screen.getByText('Battery shape')).to.not.equal(null)
    })

    expect(screen.queryAllByText('periodic')).to.have.lengthOf(1)
    expect(screen.queryAllByTitle(/Not a path that updates/)).to.have.lengthOf(
      1
    )
  })

  it('links to the stale data detection documentation', async () => {
    renderReference()
    await waitFor(() => {
      expect(screen.getByText('Anchor position')).to.not.equal(null)
    })

    const link = screen.getByRole('link', { name: 'About update contracts' })
    expect(link.getAttribute('href')).to.contain('Stale_Data_Detection')
  })
})

describe('PathReference timeouts', () => {
  it('shows the configured global fallback for a periodic path', async () => {
    renderReference({
      enforceDataTimeouts: true,
      useDefaultTimeouts: true,
      defaultTimeout: 120
    })
    await waitFor(() => {
      expect(timeoutCell('Speed over ground').textContent).to.equal(
        '120 s (global fallback)'
      )
    })
  })

  it('uses the server default when no fallback is configured', async () => {
    renderReference({ enforceDataTimeouts: true })
    await waitFor(() => {
      expect(timeoutCell('Speed over ground').textContent).to.equal(
        '60 s (global fallback)'
      )
    })
  })

  it('shows a timeout defined for the path instead of the fallback', async () => {
    renderReference(
      { enforceDataTimeouts: true, defaultTimeout: 120 },
      {
        '/vessels/*/navigation/state': {
          description: 'Navigation state',
          updateContract: 'periodic',
          timeout: 900
        }
      }
    )
    await waitFor(() => {
      expect(timeoutCell('Navigation state').textContent).to.equal('900 s')
    })
  })

  it('shows a global fallback of 0 as never', async () => {
    renderReference({ enforceDataTimeouts: true, defaultTimeout: 0 })
    await waitFor(() => {
      expect(timeoutCell('Speed over ground').textContent).to.equal(
        'never (global fallback)'
      )
    })
  })

  it('shows no fallback when default timeouts are off', async () => {
    renderReference({ enforceDataTimeouts: true, useDefaultTimeouts: false })
    await waitFor(() => {
      expect(timeoutCell('Speed over ground').textContent).to.equal('none')
    })
  })

  it('never times out an event-driven path', async () => {
    renderReference({ enforceDataTimeouts: true })
    await waitFor(() => {
      expect(timeoutCell('Anchor position').textContent).to.equal('never')
    })
  })

  it('names the fallback without a value when settings are not readable', async () => {
    renderReference()
    await waitFor(() => {
      expect(timeoutCell('Speed over ground').textContent).to.equal(
        'global fallback'
      )
    })
  })

  it('says when stale data detection is off', async () => {
    renderReference({ enforceDataTimeouts: false })
    await waitFor(() => {
      expect(screen.getByText(/Stale data detection is off/)).to.not.equal(null)
    })
  })
})
