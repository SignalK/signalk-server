import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ROUTER_FUTURE_FLAGS } from '../../../routerFuture'
import PluginCard from './PluginCard'
import type { AppInfo } from '../../../store/types'

function renderCard(app: Partial<AppInfo>) {
  const merged: AppInfo = {
    name: 'signalk-example',
    version: '1.0.0',
    description: 'A plugin',
    author: 'Jane',
    ...app
  }
  return render(
    <MemoryRouter future={ROUTER_FUTURE_FLAGS}>
      <PluginCard app={merged} />
    </MemoryRouter>
  )
}

describe('PluginCard', () => {
  it('renders plugin name when displayName missing', () => {
    renderCard({})
    expect(screen.getByText('signalk-example')).toBeDefined()
  })

  it('prefers displayName when present', () => {
    renderCard({ displayName: 'Example Plugin' })
    expect(screen.getByText('Example Plugin')).toBeDefined()
  })

  it('renders OFFICIAL badge when official', () => {
    renderCard({ official: true })
    expect(screen.getByText('OFFICIAL')).toBeDefined()
  })

  it('renders WASM badge for WASM plugins', () => {
    renderCard({ isWasm: true })
    expect(screen.getByText('WASM')).toBeDefined()
  })

  it('hides DEPRECATED badge on non-installed deprecated plugins', () => {
    renderCard({ deprecated: true })
    expect(screen.queryByText('DEPRECATED')).toBeNull()
  })

  it('shows DEPRECATED badge when deprecated and installed', () => {
    renderCard({ deprecated: true, installedVersion: '1.0.0' })
    expect(screen.getByText('DEPRECATED')).toBeDefined()
  })

  it('links to detail page', () => {
    renderCard({})
    // The whole card body is a single clickable link to the detail
    // page; query by its aria-label so a markup tweak inside the card
    // doesn't silently retarget the assertion.
    const link = screen.getByRole('link', {
      name: 'View details for signalk-example'
    })
    expect(link.getAttribute('href')).toContain(
      '/apps/store/plugin/signalk-example'
    )
  })

  it('renders without crashing when every optional field is missing', () => {
    renderCard({ description: undefined, author: undefined })
    expect(screen.getByText('signalk-example')).toBeDefined()
  })

  it('renders categories as badges', () => {
    renderCard({ categories: ['Weather', 'Utility'] })
    expect(screen.getByText('Weather')).toBeDefined()
    expect(screen.getByText('Utility')).toBeDefined()
  })

  it('shows the just-installed version, not the still-running one', () => {
    renderCard({
      installedVersion: '1.0.0',
      pendingVersion: '2.0.0',
      installing: true
    })
    expect(screen.getByText('v2.0.0 (pending restart)')).toBeDefined()
    expect(screen.queryByText('Installed v1.0.0')).toBeNull()
  })

  it('keeps the busy pill while the install is still running', () => {
    renderCard({
      installedVersion: '1.0.0',
      pendingVersion: '2.0.0',
      installing: true,
      isInstalling: true
    })
    expect(screen.getByText('Installing')).toBeDefined()
    expect(screen.queryByText('v2.0.0 (pending restart)')).toBeNull()
  })

  it('keeps the queued pill while the install is still waiting', () => {
    renderCard({
      installedVersion: '1.0.0',
      pendingVersion: '2.0.0',
      installing: true,
      isWaiting: true
    })
    expect(screen.getByText('Waiting')).toBeDefined()
    expect(screen.queryByText(/pending restart/)).toBeNull()
  })

  it('keeps the failure pill instead of claiming a pending version', () => {
    renderCard({
      installedVersion: '1.0.0',
      pendingVersion: '2.0.0',
      installing: true,
      installFailed: true
    })
    expect(screen.getByText('Install failed')).toBeDefined()
    expect(screen.queryByText(/pending restart/)).toBeNull()
  })

  it('shows a finished removal as removed, not as installed', () => {
    renderCard({
      installedVersion: '1.0.0',
      pendingVersion: '1.0.0',
      installing: true,
      isRemove: true
    })
    expect(screen.getByText('Removed (pending restart)')).toBeDefined()
    expect(screen.queryByText('Installed v1.0.0')).toBeNull()
    expect(screen.queryByText('v1.0.0 (pending restart)')).toBeNull()
  })

  it('shows a finished removal as removed when an update was available', () => {
    renderCard({
      installedVersion: '1.0.0',
      newVersion: '2.0.0',
      installing: true,
      isRemove: true
    })
    expect(screen.getByText('Removed (pending restart)')).toBeDefined()
    expect(screen.queryByText('v1.0.0 → v2.0.0')).toBeNull()
  })

  it('falls back to the installed version when nothing is pending', () => {
    renderCard({ installedVersion: '1.0.0' })
    expect(screen.getByText('Installed v1.0.0')).toBeDefined()
  })
})
