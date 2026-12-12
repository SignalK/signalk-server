import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, fireEvent, waitFor } from '@testing-library/react'
import { useStore } from '../../store'
import DataRow from './DataRow'

const PATH = 'steering.autopilot.target.speed'
const KEY = `${PATH}$test`

describe('DataRow', () => {
  beforeEach(() => {
    useStore.setState({
      loginStatus: { authenticationRequired: false },
      signalkData: {
        self: {
          [KEY]: {
            path: PATH,
            value: 1,
            $source: 'test',
            timestamp: '2026-12-10T00:00:00.000Z'
          }
        }
      },
      signalkMeta: {
        self: {
          [PATH]: {
            units: 'm/s',
            supportsPut: true,
            displayUnits: { category: 'speed', targetUnit: 'kn' }
          }
        }
      },
      unitDefinitions: {
        'm/s': {
          conversions: {
            kn: {
              formula: 'value * 1.94384',
              inverseFormula: 'value * 0.514444',
              symbol: 'kn'
            }
          }
        }
      },
      presetDetails: null,
      defaultCategories: null
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sets a number entered in the unit the row shows it in', async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: '',
      text: async () => JSON.stringify({ state: 'COMPLETED', statusCode: 200 })
    }))
    vi.stubGlobal('fetch', fetchMock)
    const { getByRole, getByLabelText } = render(
      <DataRow
        path$SourceKey={KEY}
        context="self"
        index={0}
        raw={false}
        isPaused={false}
        showContext={false}
        sourceFilter={false}
        sourceCountsByPath={new Map()}
        sourcesData={null}
        configuredPriorityPaths={new Set()}
      />
    )
    fireEvent.click(getByRole('button', { name: `Set value of ${PATH}` }))
    const input = getByLabelText(
      `New value for ${PATH} in kn`
    ) as HTMLInputElement
    expect(input.value).toBe('1.94384')
    fireEvent.change(input, { target: { value: '20' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit
    ]
    expect(url).toBe(
      '/signalk/v1/api/vessels/self/steering/autopilot/target/speed'
    )
    expect(JSON.parse(init.body as string).value).toBeCloseTo(10.28888)
  })

  it('offers no control in the raw view', () => {
    const { queryByRole } = render(
      <DataRow
        path$SourceKey={KEY}
        context="self"
        index={0}
        raw={true}
        isPaused={false}
        showContext={false}
        sourceFilter={false}
        sourceCountsByPath={new Map()}
        sourcesData={null}
        configuredPriorityPaths={new Set()}
      />
    )
    expect(queryByRole('button', { name: `Set value of ${PATH}` })).toBeNull()
  })
})
