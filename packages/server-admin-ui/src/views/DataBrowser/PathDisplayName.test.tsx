import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor } from '@testing-library/react'
import { useStore } from '../../store'
import PathDisplayName from './PathDisplayName'

const PATH = 'tanks.freshWater.2.currentLevel'

function setMeta(meta: Record<string, Record<string, unknown>>) {
  useStore.setState({ signalkMeta: { self: meta } })
}

function asAdmin() {
  useStore.setState({
    loginStatus: {
      authenticationRequired: true,
      status: 'loggedIn',
      userLevel: 'admin'
    }
  })
}

function asReadonlyUser() {
  useStore.setState({
    loginStatus: {
      authenticationRequired: true,
      status: 'loggedIn',
      userLevel: 'readonly'
    }
  })
}

describe('PathDisplayName', () => {
  beforeEach(() => {
    useStore.setState({
      signalkMeta: {},
      loginStatus: {},
      labelSuggestions: {}
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows the displayName stored at the exact path', () => {
    setMeta({ [PATH]: { displayName: 'Freshwater STB' } })
    const { getByText } = render(<PathDisplayName context="self" path={PATH} />)
    expect(getByText('Freshwater STB')).toBeInTheDocument()
  })

  it('shows the mapped data-path name on a notifications row without a pencil', () => {
    asAdmin()
    setMeta({ [PATH]: { displayName: 'Freshwater STB' } })
    const { getByText, queryByRole } = render(
      <PathDisplayName context="self" path={`notifications.${PATH}`} />
    )
    expect(getByText('Freshwater STB')).toBeInTheDocument()
    expect(queryByRole('button')).toBeNull()
  })

  it('treats a whitespace-only displayName as no name', () => {
    asReadonlyUser()
    setMeta({ [PATH]: { displayName: ' ' } })
    const { container } = render(<PathDisplayName context="self" path={PATH} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing without a name for a non-editing user', () => {
    asReadonlyUser()
    const { container } = render(<PathDisplayName context="self" path={PATH} />)
    expect(container.firstChild).toBeNull()
  })

  it('keeps unnamed rows single-line: inline pencil, no block sub-line', () => {
    asAdmin()
    setMeta({})
    const { container, getByRole } = render(
      <PathDisplayName context="self" path={PATH} />
    )
    expect(container.querySelector('div.path-display-name')).toBeNull()
    expect(
      container.querySelector('span.path-display-name')
    ).toBeInTheDocument()
    expect(getByRole('button')).toBeInTheDocument()
  })

  it('renders the block sub-line only when a name is set', () => {
    asAdmin()
    setMeta({ [PATH]: { displayName: 'Freshwater STB' } })
    const { container } = render(<PathDisplayName context="self" path={PATH} />)
    expect(container.querySelector('div.path-display-name')).toBeInTheDocument()
  })

  it('hides the pencil on non-self contexts', () => {
    setMeta({})
    useStore.setState({
      signalkMeta: {
        'vessels.urn:mrn:imo:mmsi:230099999': {
          [PATH]: { displayName: 'Other boat tank' }
        }
      }
    })
    const { getByText, queryByRole } = render(
      <PathDisplayName
        context="vessels.urn:mrn:imo:mmsi:230099999"
        path={PATH}
      />
    )
    expect(getByText('Other boat tank')).toBeInTheDocument()
    expect(queryByRole('button')).toBeNull()
  })

  it('saves an edit via PUT and updates the store optimistically', async () => {
    asAdmin()
    setMeta({})
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const { getByRole } = render(<PathDisplayName context="self" path={PATH} />)
    fireEvent.click(getByRole('button'))
    const input = getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Freshwater STB' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(fetchMock).toHaveBeenCalledWith(
      '/signalk/v1/api/vessels/self/tanks/freshWater/2/currentLevel/meta/displayName',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ value: 'Freshwater STB' })
      })
    )
    expect(useStore.getState().signalkMeta['self'][PATH].displayName).toBe(
      'Freshwater STB'
    )
  })

  it('reverts the optimistic update and shows feedback when the PUT is rejected', async () => {
    asAdmin()
    setMeta({ [PATH]: { displayName: 'Old name' } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 401 }))
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { getByRole, findByText } = render(
      <PathDisplayName context="self" path={PATH} />
    )
    fireEvent.click(getByRole('button'))
    const input = getByRole('textbox')
    fireEvent.change(input, { target: { value: 'New name' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(useStore.getState().signalkMeta['self'][PATH].displayName).toBe(
        'Old name'
      )
    )
    expect(await findByText('Save failed')).toBeInTheDocument()
  })

  it('restores a blank stored displayName when the PUT is rejected', async () => {
    asAdmin()
    setMeta({ [PATH]: { displayName: ' ' } })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 401 }))
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { getByRole, findByText } = render(
      <PathDisplayName context="self" path={PATH} />
    )
    fireEvent.click(getByRole('button'))
    const input = getByRole('textbox')
    fireEvent.change(input, { target: { value: 'New name' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(await findByText('Save failed')).toBeInTheDocument()
    expect(useStore.getState().signalkMeta['self'][PATH].displayName).toBe(' ')
  })

  it('URL-encodes path segments in the PUT request', () => {
    asAdmin()
    setMeta({})
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const oddPath = 'environment.we#ird.1.value'

    const { getByRole } = render(
      <PathDisplayName context="self" path={oddPath} />
    )
    fireEvent.click(getByRole('button'))
    const input = getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Odd' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(fetchMock).toHaveBeenCalledWith(
      '/signalk/v1/api/vessels/self/environment/we%23ird/1/value/meta/displayName',
      expect.objectContaining({ method: 'PUT' })
    )
  })

  it('preserves other metadata fields through successful and rejected saves', async () => {
    asAdmin()
    setMeta({
      [PATH]: { displayName: 'Old', units: 'ratio', description: 'level' }
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200 }))
    )

    const { getByRole } = render(<PathDisplayName context="self" path={PATH} />)
    fireEvent.click(getByRole('button'))
    fireEvent.change(getByRole('textbox'), { target: { value: 'New' } })
    fireEvent.keyDown(getByRole('textbox'), { key: 'Enter' })

    let meta = useStore.getState().signalkMeta['self'][PATH]
    expect(meta).toMatchObject({
      displayName: 'New',
      units: 'ratio',
      description: 'level'
    })

    // Rejected save: revert must also merge, not replace.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: false, status: 500 }))
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    fireEvent.click(getByRole('button'))
    fireEvent.change(getByRole('textbox'), { target: { value: 'Newer' } })
    fireEvent.keyDown(getByRole('textbox'), { key: 'Enter' })

    await waitFor(() =>
      expect(useStore.getState().signalkMeta['self'][PATH].displayName).toBe(
        'New'
      )
    )
    meta = useStore.getState().signalkMeta['self'][PATH]
    expect(meta).toMatchObject({ units: 'ratio', description: 'level' })
  })

  it('ignores a stale rejection from a save started before a row remount', async () => {
    asAdmin()
    setMeta({})
    const settlers: Array<(res: { ok: boolean; status: number }) => void> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise((resolve) => {
            settlers.push(resolve as (typeof settlers)[number])
          })
      )
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    // Mount A: save 'First', then the virtualized row unmounts.
    const first = render(<PathDisplayName context="self" path={PATH} />)
    fireEvent.click(first.getByRole('button'))
    fireEvent.change(first.getByRole('textbox'), {
      target: { value: 'First' }
    })
    fireEvent.keyDown(first.getByRole('textbox'), { key: 'Enter' })
    first.unmount()

    // Mount B: save 'Second'.
    const second = render(<PathDisplayName context="self" path={PATH} />)
    fireEvent.click(second.getByRole('button'))
    fireEvent.change(second.getByRole('textbox'), {
      target: { value: 'Second' }
    })
    fireEvent.keyDown(second.getByRole('textbox'), { key: 'Enter' })

    expect(settlers.length).toBe(2)
    settlers[1]({ ok: true, status: 200 })
    settlers[0]({ ok: false, status: 500 })

    await waitFor(() =>
      expect(useStore.getState().signalkMeta['self'][PATH].displayName).toBe(
        'Second'
      )
    )
  })

  it('ignores a stale rejection settling after a newer save', async () => {
    asAdmin()
    setMeta({})
    // Manually settled responses so the first save can fail AFTER the
    // second one succeeded.
    const settlers: Array<(res: { ok: boolean; status: number }) => void> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise((resolve) => {
            settlers.push(resolve as (typeof settlers)[number])
          })
      )
    )
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const { getByRole, queryByText } = render(
      <PathDisplayName context="self" path={PATH} />
    )
    fireEvent.click(getByRole('button'))
    fireEvent.change(getByRole('textbox'), { target: { value: 'First' } })
    fireEvent.keyDown(getByRole('textbox'), { key: 'Enter' })

    fireEvent.click(getByRole('button'))
    fireEvent.change(getByRole('textbox'), { target: { value: 'Second' } })
    fireEvent.keyDown(getByRole('textbox'), { key: 'Enter' })

    expect(settlers.length).toBe(2)
    settlers[1]({ ok: true, status: 200 })
    settlers[0]({ ok: false, status: 500 })

    // The stale rejection must neither revert the newer value nor flag
    // a failure.
    await waitFor(() =>
      expect(useStore.getState().signalkMeta['self'][PATH].displayName).toBe(
        'Second'
      )
    )
    await waitFor(() => expect(queryByText('Save failed')).toBeNull())
  })

  it('cancels with Escape without saving', () => {
    asAdmin()
    setMeta({ [PATH]: { displayName: 'Freshwater STB' } })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const { getByRole, getByText } = render(
      <PathDisplayName context="self" path={PATH} />
    )
    fireEvent.click(getByRole('button'))
    const input = getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Changed' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(getByText('Freshwater STB')).toBeInTheDocument()
  })

  it('clears the name when saving an empty value', () => {
    asAdmin()
    setMeta({ [PATH]: { displayName: 'Freshwater STB' } })
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const { getByRole } = render(<PathDisplayName context="self" path={PATH} />)
    fireEvent.click(getByRole('button'))
    const input = getByRole('textbox')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ body: JSON.stringify({ value: null }) })
    )
    expect(useStore.getState().signalkMeta['self'][PATH].displayName).toBeNull()
  })

  describe('bus label suggestions', () => {
    const SWITCH = 'electrical.switches.bank.215.1.state'

    it('applies a suggestion with one click', () => {
      asAdmin()
      setMeta({})
      useStore.setState({
        labelSuggestions: { [SWITCH]: ['ER Port Highwater'] }
      })
      const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }))
      vi.stubGlobal('fetch', fetchMock)

      const { getByText } = render(
        <PathDisplayName context="self" path={SWITCH} />
      )
      fireEvent.click(getByText('ER Port Highwater'))

      expect(fetchMock).toHaveBeenCalledWith(
        '/signalk/v1/api/vessels/self/electrical/switches/bank/215/1/state/meta/displayName',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify({ value: 'ER Port Highwater' })
        })
      )
      expect(useStore.getState().signalkMeta['self'][SWITCH].displayName).toBe(
        'ER Port Highwater'
      )
    })

    it('offers nothing once the path has a name', () => {
      asAdmin()
      setMeta({ [SWITCH]: { displayName: 'Engine room bilge' } })
      useStore.setState({
        labelSuggestions: { [SWITCH]: ['ER Port Highwater'] }
      })
      const { getByText, queryByText } = render(
        <PathDisplayName context="self" path={SWITCH} />
      )
      expect(getByText('Engine room bilge')).toBeInTheDocument()
      expect(queryByText('ER Port Highwater')).toBeNull()
    })

    it('offers nothing to a user who cannot write meta', () => {
      asReadonlyUser()
      setMeta({})
      useStore.setState({
        labelSuggestions: { [SWITCH]: ['ER Port Highwater'] }
      })
      const { container } = render(
        <PathDisplayName context="self" path={SWITCH} />
      )
      expect(container.firstChild).toBeNull()
    })
  })
})
