import { afterEach, describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { useStore } from '../../store'
import VirtualizedMetaTable from './VirtualizedMetaTable'
import Meta, {
  CategorySelect,
  saveMeta,
  normalizeMetaForSave,
  UnitSelect,
  UpdateContractSelect,
  Zones
} from './Meta'
import type { PresetDetails, UnitDefinitions } from '../../utils/unitConversion'
import { useState, type ComponentProps } from 'react'

type ZoneValue = ComponentProps<typeof Zones>['zones'][number]

const DEFINITIONS: UnitDefinitions = {
  'm/s': {
    conversions: {
      'm/s': {
        formula: 'value * 1',
        inverseFormula: 'value * 1',
        symbol: 'm/s',
        longName: 'meters per second'
      },
      kn: {
        formula: 'value * 1.94384',
        inverseFormula: 'value * 0.514444',
        symbol: 'kn',
        longName: 'knots'
      }
    }
  }
}

const PRESET: PresetDetails = {
  categories: { speed: { targetUnit: 'kn' } }
}

const renderSelect = (
  value: unknown,
  setValue: (value: unknown) => void = () => {}
) =>
  render(
    <CategorySelect
      disabled={false}
      value={value}
      setValue={setValue}
      categories={['speed', 'windSpeed']}
      siUnit="m/s"
      unitDefinitions={DEFINITIONS}
      presetDetails={PRESET}
    />
  )

// What the server sends back for a path that follows the preset: the target
// unit comes with the conversion it resolved, and the override it reports is
// empty. An older server reports no override at all.
const RESOLVED_PRESET_UNITS = {
  category: 'speed',
  targetUnit: 'kn',
  formula: 'value * 1.94384',
  inverseFormula: 'value * 0.514444',
  symbol: 'kn'
}

const categorySelect = () => screen.getByLabelText('Display unit category')
const targetSelect = () => screen.queryByLabelText('Target unit')

describe('CategorySelect', () => {
  it('offers a target unit for a named category', () => {
    renderSelect({ category: 'speed' })
    expect(targetSelect()).toBeInTheDocument()
  })

  it('stores the target unit a named category was given', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'speed' }, setValue)
    fireEvent.change(targetSelect()!, { target: { value: 'm/s' } })
    expect(setValue).toHaveBeenCalledWith({
      category: 'speed',
      targetUnit: 'm/s'
    })
  })

  it('leaves the conversion for the server to resolve', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'speed' }, setValue)
    fireEvent.change(targetSelect()!, { target: { value: 'kn' } })
    expect(setValue.mock.calls[0][0]).not.toHaveProperty('formula')
    expect(setValue.mock.calls[0][0]).not.toHaveProperty('symbol')
  })

  it('drops the target unit when the default is chosen', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'speed', targetUnit: 'm/s' }, setValue)
    fireEvent.change(targetSelect()!, { target: { value: '' } })
    expect(setValue).toHaveBeenCalledWith({ category: 'speed' })
  })

  it('names the unit the default follows', () => {
    renderSelect({ category: 'speed' })
    expect(
      screen.getByRole('option', { name: 'default (kn)' })
    ).toBeInTheDocument()
  })

  it('offers the default unit as an explicit choice as well', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'speed' }, setValue)
    fireEvent.change(targetSelect()!, { target: { value: 'kn' } })
    expect(setValue).toHaveBeenCalledWith({
      category: 'speed',
      targetUnit: 'kn'
    })
  })

  it('shows the default as chosen for a path that follows the preset', () => {
    renderSelect(RESOLVED_PRESET_UNITS)
    expect(targetSelect()).toHaveValue('')
  })

  it('shows the target unit as chosen for a path that overrides the preset', () => {
    renderSelect({ category: 'speed', targetUnit: 'm/s' })
    expect(targetSelect()).toHaveValue('m/s')
  })

  it('shows the default as chosen when the reported override is empty', () => {
    renderSelect({ ...RESOLVED_PRESET_UNITS, override: {} })
    expect(targetSelect()).toHaveValue('')
  })

  it('shows an override unit as chosen even when the preset agrees with it', () => {
    renderSelect({ ...RESOLVED_PRESET_UNITS, override: { targetUnit: 'kn' } })
    expect(targetSelect()).toHaveValue('kn')
  })

  it('does not turn the preset unit into an override on a category change', () => {
    const setValue = vi.fn()
    renderSelect(RESOLVED_PRESET_UNITS, setValue)
    fireEvent.change(categorySelect(), { target: { value: 'windSpeed' } })
    expect(setValue).toHaveBeenCalledWith({ category: 'windSpeed' })
  })

  it('keeps a still valid target unit across a category change', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'speed', targetUnit: 'm/s' }, setValue)
    fireEvent.change(categorySelect(), { target: { value: 'windSpeed' } })
    expect(setValue).toHaveBeenCalledWith({
      category: 'windSpeed',
      targetUnit: 'm/s'
    })
  })

  it('drops the target unit when the base category is chosen', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'speed', targetUnit: 'kn' }, setValue)
    fireEvent.change(categorySelect(), { target: { value: 'base' } })
    expect(setValue).toHaveBeenCalledWith({ category: 'base' })
  })

  it('hides the target unit for the base category', () => {
    renderSelect({ category: 'base' })
    expect(targetSelect()).not.toBeInTheDocument()
  })

  it('stores the explicit conversion a custom unit carries', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'custom' }, setValue)
    fireEvent.change(targetSelect()!, { target: { value: 'kn' } })
    expect(setValue).toHaveBeenCalledWith({
      category: 'custom',
      targetUnit: 'kn',
      formula: 'value * 1.94384',
      inverseFormula: 'value * 0.514444',
      symbol: 'kn'
    })
  })

  it('keeps a display format from an override across a unit change', () => {
    const setValue = vi.fn()
    renderSelect(
      {
        ...RESOLVED_PRESET_UNITS,
        displayFormat: '0.0',
        override: { displayFormat: '0.0' }
      },
      setValue
    )
    fireEvent.change(targetSelect()!, { target: { value: 'm/s' } })
    expect(setValue).toHaveBeenCalledWith({
      category: 'speed',
      targetUnit: 'm/s',
      displayFormat: '0.0'
    })
  })

  it('drops a display format that comes from the preset', () => {
    const setValue = vi.fn()
    renderSelect(
      { ...RESOLVED_PRESET_UNITS, displayFormat: '0.0', override: {} },
      setValue
    )
    fireEvent.change(targetSelect()!, { target: { value: 'm/s' } })
    expect(setValue).toHaveBeenCalledWith({
      category: 'speed',
      targetUnit: 'm/s'
    })
  })

  it('gives a unit kept into the custom category its conversion', () => {
    const setValue = vi.fn()
    renderSelect({ category: 'speed', targetUnit: 'm/s' }, setValue)
    fireEvent.change(categorySelect(), { target: { value: 'custom' } })
    expect(setValue).toHaveBeenCalledWith({
      category: 'custom',
      targetUnit: 'm/s',
      formula: 'value * 1',
      inverseFormula: 'value * 1',
      symbol: 'm/s'
    })
  })
})

const renderZones = (
  targetUnit?: string,
  zones: ZoneValue[] = [],
  setZones: (zones: ZoneValue[]) => void = () => {}
) =>
  render(
    <Zones
      zones={zones}
      isEditing={true}
      setZones={setZones}
      idPrefix="test"
      siUnit="m/s"
      category="speed"
      targetUnit={targetUnit}
      presetDetails={PRESET}
      unitDefinitions={DEFINITIONS}
    />
  )

describe('Zones', () => {
  it.each([
    ['lower', 'm/s'],
    ['upper', 'm/s'],
    ['lower', 'kn'],
    ['upper', 'kn']
  ] as const)(
    'allows clearing and replacing the %s threshold in %s without saving zero',
    (boundary, targetUnit) => {
      const updates = vi.fn()
      const Editor = () => {
        const [zones, setZones] = useState<ZoneValue[]>([
          { lower: 10, upper: 20, state: 'alarm', message: 'High speed' }
        ])
        return (
          <Zones
            zones={zones}
            isEditing={true}
            setZones={(next) => {
              updates(next)
              setZones(next)
            }}
            idPrefix="test"
            category="speed"
            siUnit="m/s"
            targetUnit={targetUnit}
            unitDefinitions={DEFINITIONS}
            presetDetails={PRESET}
          />
        )
      }
      const { container } = render(<Editor />)
      const input = container.querySelector<HTMLInputElement>(
        `input[id$="-${boundary}"]`
      )!
      fireEvent.focus(input)
      fireEvent.change(input, { target: { value: '' } })
      expect(input).toHaveValue(null)
      expect(updates).not.toHaveBeenCalled()
      fireEvent.change(input, { target: { value: '15' } })
      expect(input).toHaveValue(15)
      expect(updates.mock.lastCall![0][0][boundary]).to.be.closeTo(
        targetUnit === 'kn' ? 15 * 0.514444 : 15,
        0.000001
      )
      fireEvent.blur(input)
      expect(Number(input.value)).to.be.closeTo(15, 0.0001)
    }
  )

  it('restores the unchanged threshold when leaving an empty field', () => {
    const { container } = renderZones('m/s', [
      { lower: 10, upper: 20, state: 'alarm', message: 'High speed' }
    ])
    const input = container.querySelector<HTMLInputElement>(
      'input[id$="-lower"]'
    )!
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: '' } })
    expect(input).toHaveValue(null)
    fireEvent.blur(input)
    expect(input).toHaveValue(10)
  })

  it('edits thresholds in the path-specific override unit', () => {
    renderZones('m/s')
    expect(screen.getByLabelText('Zone unit')).toHaveValue('m/s')
  })

  it('edits thresholds in the preset unit when there is no override', () => {
    renderZones()
    expect(screen.getByLabelText('Zone unit')).toHaveValue('kn')
  })

  it('flags a zone whose lower limit is above its upper one', () => {
    renderZones('m/s', [
      { lower: -400, upper: -1000, state: 'alarm', message: 'Current high' }
    ])
    expect(screen.getByRole('alert')).toHaveTextContent(
      /This zone never matches/
    )
  })

  it('does not flag a zone for a single value', () => {
    renderZones('m/s', [
      { lower: 1, upper: 1, state: 'alarm', message: 'Bilge pump on' }
    ])
    expect(screen.queryByText(/This zone never matches/)).toBeNull()
  })

  it('shows the delay of a zone', () => {
    renderZones('m/s', [
      { lower: 0, upper: 12, state: 'warn', message: 'Low', delay: 60 }
    ])
    expect(screen.getByLabelText('Delay in seconds')).toHaveValue(60)
  })

  it('stores a delay entered for a zone', () => {
    const setZones = vi.fn()
    renderZones(
      'm/s',
      [{ lower: 0, upper: 12, state: 'warn', message: 'Low' }],
      setZones
    )
    fireEvent.change(screen.getByLabelText('Delay in seconds'), {
      target: { value: '90' }
    })
    expect(setZones).toHaveBeenCalledWith([
      expect.objectContaining({ delay: 90 })
    ])
  })

  it('stores no negative delay', () => {
    const setZones = vi.fn()
    renderZones(
      'm/s',
      [{ lower: 0, upper: 12, state: 'warn', message: 'Low' }],
      setZones
    )
    fireEvent.change(screen.getByLabelText('Delay in seconds'), {
      target: { value: '-5' }
    })
    expect(setZones).toHaveBeenCalledWith([
      expect.objectContaining({ delay: 0 })
    ])
  })

  it('drops the delay of a zone when the field is cleared', () => {
    const setZones = vi.fn()
    renderZones(
      'm/s',
      [{ lower: 0, upper: 12, state: 'warn', message: 'Low', delay: 60 }],
      setZones
    )
    fireEvent.change(screen.getByLabelText('Delay in seconds'), {
      target: { value: '' }
    })
    expect(setZones.mock.calls[0][0][0].delay).toBeUndefined()
  })
})

describe('UnitSelect', () => {
  const unitSelect = (value: string) => {
    render(<UnitSelect disabled={false} value={value} setValue={() => {}} />)
    return screen.getByRole('combobox')
  }

  it('shows no unit when the path has none', () => {
    expect(unitSelect('')).toHaveDisplayValue('-- No unit --')
  })

  it('shows a unit that is not in the list', () => {
    expect(unitSelect('%')).toHaveDisplayValue('%')
  })
})

describe('UpdateContractSelect', () => {
  const renderContract = (
    value: unknown,
    setValue: (value: unknown) => void = () => {}
  ) =>
    render(
      <UpdateContractSelect
        disabled={false}
        value={value}
        setValue={setValue}
        inputId="contract"
      />
    )

  it('offers unset, periodic and event', () => {
    renderContract(undefined)
    const options = screen.getAllByRole('option').map((o) => o.textContent)
    expect(options).to.deep.equal([
      'Use the shipped classification',
      'periodic: regular updates expected',
      'event: emits only on change, never stale'
    ])
  })

  it('shows the unset option when the path has no contract', () => {
    renderContract(undefined)
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).to.equal(
      ''
    )
  })

  it('reflects a contract already set on the path', () => {
    renderContract('event')
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).to.equal(
      'event'
    )
  })

  it('reports a chosen contract to the editor', () => {
    const setValue = vi.fn()
    renderContract(undefined, setValue)
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'event' }
    })
    expect(setValue).toHaveBeenCalledWith('event')
  })

  it('keeps the field as an empty string when reset', () => {
    // undefined would drop the row from the open editor; '' keeps it, and
    // normalizeMetaForSave leaves it out of the save.
    const setValue = vi.fn()
    renderContract('event', setValue)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } })
    expect(setValue).toHaveBeenCalledWith('')
  })
})

describe('normalizeMetaForSave', () => {
  it('drops an empty unit', () => {
    expect(normalizeMetaForSave({ description: 'x', units: '' })).to.deep.equal(
      { description: 'x' }
    )
  })

  it('drops a contract the user never chose', () => {
    // Add Field seeds '' — saving without touching the select must not
    // persist that as the contract.
    expect(
      normalizeMetaForSave({ description: 'x', updateContract: '' })
    ).to.deep.equal({ description: 'x' })
  })

  it('keeps periodic and event', () => {
    expect(normalizeMetaForSave({ updateContract: 'periodic' })).to.deep.equal({
      updateContract: 'periodic'
    })
    expect(normalizeMetaForSave({ updateContract: 'event' })).to.deep.equal({
      updateContract: 'event'
    })
  })

  it('drops a contract reset to the shipped classification', () => {
    // A key left in place with no value must still be dropped, or
    // handleSave would not count it as cleared.
    expect(
      normalizeMetaForSave({ description: 'x', updateContract: undefined })
    ).to.deep.equal({ description: 'x' })
  })

  it('drops an unrecognised contract', () => {
    expect(normalizeMetaForSave({ updateContract: 'sometimes' })).to.deep.equal(
      {}
    )
  })

  it('leaves metadata without a contract untouched', () => {
    const meta = { description: 'x', timeout: 900 }
    expect(normalizeMetaForSave(meta)).to.equal(meta)
  })
})

describe('Meta save queue', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useStore.getState().clearData()
  })

  it('does not send a second PUT until the first has settled', async () => {
    // The server responds before its write lands, so overlapping PUTs could
    // otherwise be persisted out of order.
    let releaseFirst: (value: { ok: boolean }) => void = () => {}
    const first = new Promise<{ ok: boolean }>((resolve) => {
      releaseFirst = resolve
    })
    const fetchMock = vi
      .fn()
      .mockReturnValueOnce(first)
      .mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    const a = saveMeta('navigation.state', { updateContract: 'event' })
    const b = saveMeta('navigation.state', { updateContract: 'periodic' })
    await new Promise((r) => setTimeout(r, 0))

    expect(fetchMock.mock.calls).to.have.lengthOf(1)

    releaseFirst({ ok: true })
    await Promise.all([a, b])

    expect(fetchMock.mock.calls).to.have.lengthOf(2)
  })
})

describe('Meta save clears removed fields', () => {
  const path = 'navigation.state'
  const meta = { description: 'Navigational state', updateContract: 'event' }

  const renderMeta = () =>
    render(<Meta meta={meta} path={path} context="self" />)

  const openEditorAndDeleteContract = async () => {
    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    const selects = screen
      .getAllByRole('combobox')
      .filter((s) =>
        [...(s as HTMLSelectElement).options].some(
          (o) => o.value === 'description'
        )
      )
    const contractRow = selects.find(
      (s) => (s as HTMLSelectElement).value === 'updateContract'
    )
    expect(contractRow).to.not.equal(undefined)
    fireEvent.click(
      screen.getByRole('button', { name: 'Delete updateContract' })
    )
    fireEvent.click(screen.getByRole('button', { name: /save/i }))
  }

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useStore.getState().clearData()
  })

  it('keeps the field locally when the save is rejected', async () => {
    useStore.getState().updateMeta('self', path, meta)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: false, status: 500 })
    )

    renderMeta()
    await openEditorAndDeleteContract()
    await new Promise((r) => setTimeout(r, 0))

    expect(useStore.getState().getMeta('self', path)?.updateContract).to.equal(
      'event'
    )
  })

  it('drops the field when a newer save fails after it was accepted', async () => {
    useStore.getState().updateMeta('self', path, meta)
    let releaseFirst: (value: {
      ok: boolean
      status: number
    }) => void = () => {}
    const first = new Promise<{ ok: boolean; status: number }>((resolve) => {
      releaseFirst = resolve
    })
    const putResponses = [first, Promise.resolve({ ok: false, status: 500 })]
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        init?.method === 'PUT'
          ? putResponses.shift()
          : Promise.resolve({ ok: true, json: () => Promise.resolve({}) })
      )
    )

    renderMeta()
    await openEditorAndDeleteContract()
    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    fireEvent.click(screen.getByRole('button', { name: /save/i }))
    releaseFirst({ ok: true, status: 200 })

    await vi.waitFor(() =>
      expect(
        useStore.getState().getMeta('self', path)?.updateContract
      ).to.equal(undefined)
    )
  })

  it('keeps the contract row open when reset, and clears it on save', async () => {
    useStore.getState().updateMeta('self', path, meta)
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)

    renderMeta()
    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    const contractSelect = screen
      .getAllByRole('combobox')
      .find((s) => (s as HTMLSelectElement).value === 'event')
    expect(contractSelect).to.not.equal(undefined)
    fireEvent.change(contractSelect!, { target: { value: '' } })

    expect(
      screen.getByRole('button', { name: 'Delete updateContract' })
    ).to.not.equal(null)

    fireEvent.click(screen.getByRole('button', { name: /save/i }))
    await vi.waitFor(() =>
      expect(
        useStore.getState().getMeta('self', path)?.updateContract
      ).to.equal(undefined)
    )
    const put = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'PUT'
    )
    expect(JSON.parse(String((put![1] as RequestInit).body))).to.deep.equal({
      value: { description: 'Navigational state' }
    })
  })

  it('drops a field an earlier pending save added when a later one removes it', async () => {
    const initial = { units: 'm', description: 'Depth' }
    useStore.getState().updateMeta('self', path, initial)
    let releaseFirst: (value: {
      ok: boolean
      status: number
    }) => void = () => {}
    const first = new Promise<{ ok: boolean; status: number }>((resolve) => {
      releaseFirst = resolve
    })
    const putResponses = [
      first,
      Promise.resolve({ ok: true, status: 200 }),
      Promise.resolve({ ok: false, status: 500 })
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        init?.method === 'PUT'
          ? putResponses.shift()
          : Promise.resolve({ ok: true, json: () => Promise.resolve({}) })
      )
    )

    render(<Meta meta={initial} path={path} context="self" />)
    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    fireEvent.click(screen.getByRole('button', { name: /add field/i }))
    fireEvent.change(screen.getByLabelText('displayName value'), {
      target: { value: 'Bridge' }
    })
    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete displayName' }))
    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    fireEvent.click(screen.getByRole('button', { name: /save/i }))

    useStore.getState().updateMeta('self', path, { displayName: 'Bridge' })
    releaseFirst({ ok: true, status: 200 })

    await vi.waitFor(() => expect(putResponses).to.have.lengthOf(0))
    await new Promise((r) => setTimeout(r, 0))
    expect(useStore.getState().getMeta('self', path)?.displayName).to.equal(
      undefined
    )
  })

  it('drops the field locally once the save succeeds', async () => {
    useStore.getState().updateMeta('self', path, meta)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }))

    renderMeta()
    await openEditorAndDeleteContract()
    await new Promise((r) => setTimeout(r, 0))

    expect(useStore.getState().getMeta('self', path)?.updateContract).to.equal(
      undefined
    )
  })
})

describe('Meta editing scope', () => {
  it('offers no editing for a context other than self', () => {
    render(
      <Meta
        meta={{ description: 'Depth' }}
        path="environment.depth.belowTransducer"
        context="vessels.urn:mrn:imo:mmsi:123456789"
      />
    )
    expect(screen.queryByRole('button', { name: /edit/i })).to.equal(null)
  })

  it('offers editing for self', () => {
    render(
      <Meta
        meta={{ description: 'Depth' }}
        path="environment.depth.belowTransducer"
        context="self"
      />
    )
    expect(screen.getByRole('button', { name: /edit/i })).to.not.equal(null)
  })

  it('closes the editor and sends nothing when the context changes', () => {
    const path = 'environment.depth.belowTransducer'
    useStore.getState().updateMeta('self', path, { description: 'Depth' })
    useStore.getState().updateMeta('vessels.urn:mrn:imo:mmsi:123456789', path, {
      description: 'Depth'
    })
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)

    const { rerender } = render(
      <VirtualizedMetaTable paths={[path]} context="self" />
    )
    fireEvent.click(screen.getByRole('button', { name: /edit/i }))
    rerender(
      <VirtualizedMetaTable
        paths={[path]}
        context="vessels.urn:mrn:imo:mmsi:123456789"
      />
    )

    expect(screen.queryByRole('button', { name: /save/i })).to.equal(null)
    expect(
      fetchMock.mock.calls.filter(
        ([, init]) => (init as RequestInit | undefined)?.method === 'PUT'
      )
    ).to.have.lengthOf(0)
    vi.unstubAllGlobals()
    useStore.getState().clearData()
  })
})
