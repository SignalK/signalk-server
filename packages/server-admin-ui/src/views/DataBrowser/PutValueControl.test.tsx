import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor, act } from '@testing-library/react'
import { useStore } from '../../store'
import PutValueControl from './PutValueControl'

const PATH = 'zigbee.main.sonoffAlert.alarmSoundType'
const PENCIL = { name: `Set value of ${PATH}` }
const INPUT_LABEL = `New value for ${PATH}`
const PUT_URL =
  '/signalk/v1/api/vessels/self/zigbee/main/sonoffAlert/alarmSoundType'

function loginAs(userLevel: string) {
  useStore.setState({
    loginStatus: {
      authenticationRequired: true,
      status: 'loggedIn',
      userLevel
    }
  })
}

function respond(status: number, body: object) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: '',
    text: async () => JSON.stringify(body)
  }
}

function completedFetch() {
  const fetchMock = vi.fn(async () =>
    respond(200, { state: 'COMPLETED', statusCode: 200 })
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function sentValue(fetchMock: ReturnType<typeof vi.fn>): unknown {
  const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
  return JSON.parse(init.body as string).value
}

describe('PutValueControl', () => {
  beforeEach(() => {
    loginAs('readwrite')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('offers nothing on a path without a PUT handler', () => {
    const { container } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="siren"
        meta={{ enum: ['siren'] }}
        units=""
      />
    )
    expect(container.firstChild).toBeNull()
  })

  it('offers nothing to a read-only user', () => {
    loginAs('readonly')
    const { container } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="siren"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    expect(container.firstChild).toBeNull()
  })

  it('offers nothing while the login status is still loading', () => {
    useStore.setState({ loginStatus: {} })
    const { container } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="siren"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    expect(container.firstChild).toBeNull()
  })

  it('offers nothing on another vessel or a notification', () => {
    const { container } = render(
      <>
        <PutValueControl
          context="vessels.urn:mrn:imo:mmsi:230099999"
          path={PATH}
          value="siren"
          meta={{ supportsPut: true }}
          units=""
        />
        <PutValueControl
          context="self"
          path={`notifications.${PATH}`}
          value="siren"
          meta={{ supportsPut: true }}
          units=""
        />
      </>
    )
    expect(container.firstChild).toBeNull()
  })

  it('offers the control to an admin and when security is off', () => {
    loginAs('admin')
    const props = {
      context: 'self',
      path: PATH,
      value: 'siren',
      meta: { supportsPut: true },
      units: ''
    }
    const { getByRole, unmount } = render(<PutValueControl {...props} />)
    expect(getByRole('button', PENCIL)).toBeInTheDocument()
    unmount()

    useStore.setState({ loginStatus: { authenticationRequired: false } })
    const second = render(<PutValueControl {...props} />)
    expect(second.getByRole('button', PENCIL)).toBeInTheDocument()
  })

  it('sends the id of the chosen listed value', async () => {
    const fetchMock = completedFetch()
    const { getByRole, getByLabelText, findByText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value={1}
        meta={{
          supportsPut: true,
          enum: [
            { id: 1, name: 'Chirp' },
            { id: 2, name: 'Emergency siren' }
          ]
        }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    const select = getByLabelText(INPUT_LABEL) as HTMLSelectElement
    expect(select.selectedOptions[0].textContent).toBe('Chirp')
    fireEvent.change(select, { target: { value: 'number:2' } })
    fireEvent.click(getByRole('button', { name: 'Set' }))

    expect(await findByText(/Done/)).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith(
      PUT_URL,
      expect.objectContaining({ method: 'PUT' })
    )
    expect(sentValue(fetchMock)).toBe(2)
    expect(getByRole('button', PENCIL)).toHaveFocus()
  })

  it('sends the chosen value after the list is reordered', async () => {
    const fetchMock = completedFetch()
    const props = { context: 'self', path: PATH, value: 'siren', units: '' }
    const { getByRole, getByLabelText, rerender } = render(
      <PutValueControl
        {...props}
        meta={{ supportsPut: true, enum: ['siren', 'chime'] }}
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.change(getByLabelText(INPUT_LABEL), {
      target: { value: 'string:chime' }
    })
    rerender(
      <PutValueControl
        {...props}
        meta={{ supportsPut: true, enum: ['chime', 'siren', 'doorbell'] }}
      />
    )
    fireEvent.click(getByRole('button', { name: 'Set' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sentValue(fetchMock)).toBe('chime')
  })

  it('ends the edit when the path loses its list', () => {
    const fetchMock = completedFetch()
    const props = { context: 'self', path: PATH, value: 'siren', units: '' }
    const { getByRole, getByLabelText, queryByLabelText, rerender } = render(
      <PutValueControl
        {...props}
        meta={{ supportsPut: true, enum: ['siren', 'chime'] }}
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.change(getByLabelText(INPUT_LABEL), {
      target: { value: 'string:chime' }
    })
    rerender(<PutValueControl {...props} meta={{ supportsPut: true }} />)

    expect(queryByLabelText(INPUT_LABEL)).toBeNull()
    expect(getByRole('button', PENCIL)).toBeInTheDocument()

    rerender(
      <PutValueControl
        {...props}
        meta={{ supportsPut: true, enum: ['siren', 'chime'] }}
      />
    )
    expect(queryByLabelText(INPUT_LABEL)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('asks for a choice again when the chosen value leaves the list', () => {
    completedFetch()
    const props = { context: 'self', path: PATH, value: 'siren', units: '' }
    const { getByRole, getByLabelText, rerender } = render(
      <PutValueControl
        {...props}
        meta={{ supportsPut: true, enum: ['siren', 'chime'] }}
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.change(getByLabelText(INPUT_LABEL), {
      target: { value: 'string:chime' }
    })
    rerender(
      <PutValueControl
        {...props}
        meta={{ supportsPut: true, enum: ['siren'] }}
      />
    )

    const select = getByLabelText(INPUT_LABEL) as HTMLSelectElement
    expect(select.selectedOptions[0].textContent).toBe('Choose a value')
    expect(getByRole('button', { name: 'Set' })).toBeDisabled()
  })

  it('asks for a choice when the current value is not listed', () => {
    completedFetch()
    const { getByRole, getByLabelText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="unknown"
        meta={{ supportsPut: true, enum: ['siren', 'chime'] }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    const select = getByLabelText(INPUT_LABEL) as HTMLSelectElement
    expect(select.selectedOptions[0].textContent).toBe('Choose a value')
    expect(getByRole('button', { name: 'Set' })).toBeDisabled()
  })

  it('sends a boolean as true or false', async () => {
    const fetchMock = completedFetch()
    const { getByRole, getByLabelText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value={true}
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.change(getByLabelText(INPUT_LABEL), {
      target: { value: 'false' }
    })
    fireEvent.click(getByRole('button', { name: 'Set' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sentValue(fetchMock)).toBe(false)
  })

  it('takes a number in the unit it is shown in and sends it in SI', async () => {
    const fetchMock = completedFetch()
    const { getByRole, getByLabelText, getByText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value={293.15}
        meta={{ supportsPut: true }}
        units="K"
        displayed={{
          value: 20.000000000000057,
          unit: '°C',
          toSI: (shown) => shown + 273
        }}
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    const input = getByLabelText(`${INPUT_LABEL} in °C`) as HTMLInputElement
    expect(input.value).toBe('20')
    expect(getByText('°C')).toBeInTheDocument()
    fireEvent.change(input, { target: { value: '25' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sentValue(fetchMock)).toBe(298)
  })

  it('takes a number in SI when its shown unit has no way back', async () => {
    const fetchMock = completedFetch()
    const { getByRole, getByLabelText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value={1733800000123}
        meta={{ supportsPut: true }}
        units="ms"
        displayed={{ value: 1733800000.123, unit: 's', toSI: () => NaN }}
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    const input = getByLabelText(`${INPUT_LABEL} in ms`) as HTMLInputElement
    expect(input.value).toBe('1733800000123')
    fireEvent.change(input, { target: { value: '1733800000456' } })
    fireEvent.click(getByRole('button', { name: 'Set' }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sentValue(fetchMock)).toBe(1733800000456)
  })

  it('keeps the unit a number is typed in when the shown unit changes', async () => {
    const fetchMock = completedFetch()
    const props = {
      context: 'self',
      path: PATH,
      value: 5,
      meta: { supportsPut: true },
      units: 'm/s'
    }
    const { getByRole, getByLabelText, rerender } = render(
      <PutValueControl {...props} />
    )
    fireEvent.click(getByRole('button', PENCIL))
    rerender(
      <PutValueControl
        {...props}
        displayed={{ value: 9.7, unit: 'kn', toSI: (kn) => kn / 2 }}
      />
    )
    const input = getByLabelText(`${INPUT_LABEL} in m/s`)
    fireEvent.change(input, { target: { value: '6' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sentValue(fetchMock)).toBe(6)
  })

  it('does not send an empty number', () => {
    completedFetch()
    const { getByRole, getByLabelText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value={1}
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.change(getByLabelText(INPUT_LABEL), { target: { value: '' } })
    expect(getByRole('button', { name: 'Set' })).toBeDisabled()
  })

  it('sends once when Enter is pressed twice', async () => {
    let finish: (value: unknown) => void = () => undefined
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    vi.stubGlobal('fetch', fetchMock)
    const { getByRole, getByLabelText, findByText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="auto"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    const input = getByLabelText(INPUT_LABEL)
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    finish(respond(200, { state: 'COMPLETED', statusCode: 200 }))

    expect(await findByText(/Done/)).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('does not send on Enter while text is being composed', () => {
    const fetchMock = completedFetch()
    const { getByRole, getByLabelText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="auto"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.keyDown(getByLabelText(INPUT_LABEL), {
      key: 'Enter',
      isComposing: true
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('leaves focus where the user moved it while a PUT was pending', async () => {
    let finish: (value: unknown) => void = () => undefined
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
    )
    const { getByRole, getByLabelText, findByText } = render(
      <>
        <input aria-label="Search" />
        <PutValueControl
          context="self"
          path={PATH}
          value="auto"
          meta={{ supportsPut: true }}
          units=""
        />
      </>
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.keyDown(getByLabelText(INPUT_LABEL), { key: 'Enter' })
    const search = getByLabelText('Search')
    search.focus()
    finish(respond(200, { state: 'COMPLETED', statusCode: 200 }))

    expect(await findByText(/Done/)).toBeInTheDocument()
    expect(search).toHaveFocus()
  })

  it('keeps the editor open and shows why a PUT failed', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(403, { state: 'COMPLETED', statusCode: 403 }))
    )
    const { getByRole, getByLabelText, findByRole } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="auto"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.click(getByRole('button', { name: 'Set' }))

    expect((await findByRole('alert')).textContent).toBe('Failed (403)')
    expect(getByLabelText(INPUT_LABEL)).toBeInTheDocument()
  })

  it('lets the user choose the handler when several serve the path', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        respond(400, {
          state: 'COMPLETED',
          statusCode: 400,
          message: 'there are multiple sources',
          sources: ['plugin-a', 'plugin-b']
        })
      )
      .mockResolvedValueOnce(
        respond(200, { state: 'COMPLETED', statusCode: 200 })
      )
    vi.stubGlobal('fetch', fetchMock)
    const { getByRole, getByLabelText, findByRole, findByText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="auto"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.click(getByRole('button', { name: 'Set' }))

    expect((await findByRole('alert')).textContent).toBe(
      'Several handlers serve this path: choose one'
    )
    expect(getByLabelText(`Handler for ${PATH}`)).toHaveFocus()
    expect(getByRole('button', { name: 'Set' })).toBeDisabled()
    fireEvent.change(getByLabelText(`Handler for ${PATH}`), {
      target: { value: 'plugin-b' }
    })
    fireEvent.click(getByRole('button', { name: 'Set' }))

    expect(await findByText(/Done/)).toBeInTheDocument()
    const [, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({
      value: 'auto',
      source: 'plugin-b'
    })
  })

  it('keeps the chosen handler when it fails, and forgets it on close', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        respond(400, {
          state: 'COMPLETED',
          statusCode: 400,
          sources: ['plugin-a', 'plugin-b']
        })
      )
      .mockResolvedValueOnce(
        respond(502, { state: 'COMPLETED', statusCode: 502 })
      )
      .mockResolvedValueOnce(
        respond(200, { state: 'COMPLETED', statusCode: 200 })
      )
    vi.stubGlobal('fetch', fetchMock)
    const { getByRole, getByLabelText, queryByLabelText, findByText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="auto"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.click(getByRole('button', { name: 'Set' }))
    await findByText(/Several handlers/)
    const handler = getByLabelText(`Handler for ${PATH}`)
    fireEvent.change(handler, { target: { value: 'plugin-b' } })
    fireEvent.click(getByRole('button', { name: 'Set' }))

    expect(await findByText('Failed (502)')).toBeInTheDocument()
    expect(
      (getByLabelText(`Handler for ${PATH}`) as HTMLSelectElement).value
    ).toBe('plugin-b')
    expect(getByRole('button', { name: 'Set' })).toBeEnabled()

    fireEvent.click(getByRole('button', { name: 'Cancel' }))
    fireEvent.click(getByRole('button', PENCIL))
    expect(queryByLabelText(`Handler for ${PATH}`)).toBeNull()
    fireEvent.click(getByRole('button', { name: 'Set' }))
    expect(await findByText(/Done/)).toBeInTheDocument()
    const [, init] = fetchMock.mock.calls[2] as [string, RequestInit]
    expect(JSON.parse(init.body as string)).toEqual({ value: 'auto' })
  })

  it('says when the handler has not answered yet', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        respond(202, {
          state: 'PENDING',
          statusCode: 202,
          href: '/signalk/v1/requests/abc'
        })
      )
    )
    const { getByRole, getByText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="auto"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.click(getByRole('button', { name: 'Set' }))
    await act(async () => {
      await vi.runAllTimersAsync()
    })

    expect(getByText('No answer yet')).toBeInTheDocument()
  })

  it('closes on Cancel or Escape without sending', () => {
    const fetchMock = completedFetch()
    const { getByRole, getByLabelText, queryByLabelText } = render(
      <PutValueControl
        context="self"
        path={PATH}
        value="auto"
        meta={{ supportsPut: true }}
        units=""
      />
    )
    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.keyDown(getByRole('button', { name: 'Cancel' }), {
      key: 'Enter'
    })
    fireEvent.click(getByRole('button', { name: 'Cancel' }))
    expect(queryByLabelText(INPUT_LABEL)).toBeNull()
    expect(getByRole('button', PENCIL)).toHaveFocus()

    fireEvent.click(getByRole('button', PENCIL))
    fireEvent.keyDown(getByLabelText(INPUT_LABEL), { key: 'Escape' })
    expect(queryByLabelText(INPUT_LABEL)).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
