import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SideloadModal from './SideloadModal'

function answer(...responses: Response[]) {
  const fetchMock = vi.fn()
  responses.forEach((response) => fetchMock.mockResolvedValueOnce(response))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const status = (available: boolean, enabled: boolean) =>
  Response.json({ available, enabled })

function open(onInstalling = vi.fn()) {
  render(<SideloadModal show onClose={vi.fn()} onInstalling={onInstalling} />)
  return onInstalling
}

describe('SideloadModal', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('asks for security when the server has none', async () => {
    answer(status(false, false))
    open()

    expect(await screen.findByText(/Enable security/)).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })

  it('offers no install before side-loading is enabled', async () => {
    answer(status(true, false))
    open()

    expect(await screen.findByRole('checkbox')).not.toBeChecked()
    expect(screen.queryByLabelText(/Repository/)).not.toBeInTheDocument()
  })

  it('shows why an install was refused', async () => {
    answer(
      status(true, true),
      Response.json({ error: 'x is already installed' }, { status: 409 })
    )
    const onInstalling = open()

    await userEvent.type(await screen.findByLabelText(/Repository/), 'a/b')
    await userEvent.click(screen.getByRole('button', { name: 'Install' }))

    expect(
      await screen.findByText('x is already installed')
    ).toBeInTheDocument()
    expect(onInstalling).not.toHaveBeenCalled()
  })
})
