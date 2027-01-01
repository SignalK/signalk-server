import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, screen, within, act } from '@testing-library/react'
import BLEManager from './BLEManager'
import { useStore } from '../../store'
import type { BleDevice, BleGateway } from '../../store/slices/bleSlice'

const MAC_ID = '02:00:5E:10:4F:2A'

function gateway(overrides: Partial<BleGateway>): BleGateway {
  return {
    gatewayId: MAC_ID,
    providerId: `ble:gateway:${MAC_ID}`,
    online: true,
    ipAddress: '10.0.0.20',
    gattSlots: { total: 3, available: 3 },
    deviceCount: 1,
    ...overrides
  }
}

const DEVICE: BleDevice = {
  mac: 'AA:BB:CC:DD:EE:FF',
  name: 'Ruuvi',
  rssi: -48,
  lastSeen: Date.now(),
  connectable: false,
  seenBy: [
    { providerId: `ble:gateway:${MAC_ID}`, rssi: -48, lastSeen: Date.now() },
    { providerId: 'ble:local:hci0', rssi: -70, lastSeen: Date.now() }
  ]
}

const original = useStore.getState()

function renderWith(gateways: BleGateway[], devices: BleDevice[] = []) {
  act(() =>
    useStore.setState({
      bleGateways: gateways,
      bleDevices: devices,
      startBleManagerPolling: () => undefined,
      stopBleManagerPolling: () => undefined,
      connectBleAdvertisements: () => undefined,
      closeBleAdvertisements: () => undefined
    })
  )
  return render(<BLEManager />)
}

function gatewayCell(): HTMLElement {
  const table = screen.getByText('IP Address').closest('table')
  if (!table) throw new Error('gateway table not rendered')
  const firstRow = table.querySelector('tbody tr')
  if (!(firstRow instanceof HTMLElement)) throw new Error('no gateway row')
  const cell = firstRow.querySelector('td')
  if (!(cell instanceof HTMLElement)) throw new Error('no hostname cell')
  return cell
}

describe('BLEManager gateway names', () => {
  beforeEach(() => {
    useStore.setState(original, true)
  })

  afterEach(() => {
    useStore.setState(original, true)
  })

  it('shows the hostname with the gateway id beneath it', () => {
    renderWith([gateway({ hostname: 'engine-room' })])
    const cell = gatewayCell()
    expect(within(cell).getByText('engine-room')).toBeTruthy()
    expect(within(cell).getByText(MAC_ID)).toBeTruthy()
  })

  it('shows the gateway id alone when there is no hostname', () => {
    renderWith([gateway({ hostname: null })])
    expect(gatewayCell().textContent).toBe(MAC_ID)
  })

  it('shows the gateway id once when the hostname equals it', () => {
    renderWith([gateway({ hostname: MAC_ID })])
    expect(gatewayCell().textContent).toBe(MAC_ID)
  })

  it('names gateways by hostname in Seen By and keeps other providers', () => {
    renderWith([gateway({ hostname: 'engine-room' })], [DEVICE])
    expect(screen.getByText('engine-room (-48)')).toBeTruthy()
    expect(screen.getByText('ble:local:hci0 (-70)')).toBeTruthy()
  })

  it('finds the gateway by its id when the server sends no providerId', () => {
    renderWith(
      [gateway({ hostname: 'engine-room', providerId: undefined })],
      [DEVICE]
    )
    expect(screen.getByText('engine-room (-48)')).toBeTruthy()
  })
})
