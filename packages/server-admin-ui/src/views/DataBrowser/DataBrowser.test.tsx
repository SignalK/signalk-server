import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, act } from '@testing-library/react'
import { useStore } from '../../store'
import DataBrowser from './DataBrowser'

const sendMock = vi.fn()
const fakeSocket = { send: sendMock, readyState: 1 }
const skSelf = 'vessels.urn:mrn:imo:mmsi:123456789'

vi.mock('../../hooks/useWebSocket', () => ({
  useWebSocket: () => ({ ws: fakeSocket, isConnected: true, skSelf }),
  useDeltaMessages: () => {},
  getWebSocketService: () => ({ getSkSelf: () => skSelf })
}))

vi.mock('./VirtualizedDataTable', () => ({ default: () => null }))

const BACKGROUND_DELAY_MS = 60_000
const SUBSCRIBE_DEBOUNCE_MS = 350
const SHOWN_PATH = 'navigation.speedOverGround'

let hidden = false

const setHidden = (value: boolean) =>
  act(() => {
    hidden = value
    document.dispatchEvent(new Event('visibilitychange'))
  })

const sentMessages = () =>
  sendMock.mock.calls.map(([data]) => JSON.parse(data as string))

const isUnsubscribeAll = (msg: { unsubscribe?: Array<{ path: string }> }) =>
  msg.unsubscribe?.length === 1 && msg.unsubscribe[0].path === '*'

const isDiscovery = (msg: { subscribe?: unknown[] }) =>
  Array.isArray(msg.subscribe) && msg.subscribe.length === 0

const isSubscribeToShownPath = (msg: { subscribe?: Array<{ path: string }> }) =>
  msg.subscribe?.some(({ path }) => path === SHOWN_PATH) ?? false

describe('DataBrowser in a background tab', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hidden = false
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden
    })
    localStorage.clear()
    sendMock.mockClear()
    useStore.getState().clearData()
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ json: () => Promise.resolve({}) }))
    )
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete (document as { hidden?: boolean }).hidden
  })

  it('unsubscribes after the tab stays hidden and resubscribes on return', () => {
    useStore.getState().updatePath('self', `${SHOWN_PATH}$n2k.1`, {
      path: SHOWN_PATH,
      $source: 'n2k.1',
      value: 3.2
    })
    render(<DataBrowser />)
    expect(sentMessages().some(isDiscovery)).toBe(true)
    sendMock.mockClear()

    setHidden(true)
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_DELAY_MS)
    })
    expect(sentMessages().some(isUnsubscribeAll)).toBe(true)
    sendMock.mockClear()

    setHidden(false)
    expect(sentMessages().some(isDiscovery)).toBe(true)
    act(() => {
      vi.advanceTimersByTime(SUBSCRIBE_DEBOUNCE_MS)
    })
    expect(sentMessages().some(isSubscribeToShownPath)).toBe(true)
  })

  it('keeps streaming through a short tab switch', () => {
    render(<DataBrowser />)
    sendMock.mockClear()

    setHidden(true)
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_DELAY_MS - 1)
    })
    setHidden(false)
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_DELAY_MS)
    })

    expect(sentMessages()).toEqual([])
  })

  it('leaves the manual Pause setting alone', () => {
    render(<DataBrowser />)

    setHidden(true)
    act(() => {
      vi.advanceTimersByTime(BACKGROUND_DELAY_MS)
    })

    expect(screen.getByRole('checkbox', { name: 'Pause' })).not.toBeChecked()
    expect(localStorage.getItem('admin.v1.dataBrowser.v1.pause')).toBeNull()
  })
})
