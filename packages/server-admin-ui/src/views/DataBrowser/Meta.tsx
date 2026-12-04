import { faArrowDown } from '@fortawesome/free-solid-svg-icons/faArrowDown'
import { faArrowUp } from '@fortawesome/free-solid-svg-icons/faArrowUp'
import { faPencil } from '@fortawesome/free-solid-svg-icons/faPencil'
import { faPlusSquare } from '@fortawesome/free-solid-svg-icons/faPlusSquare'
import { faSave } from '@fortawesome/free-solid-svg-icons/faSave'
import { faTimes } from '@fortawesome/free-solid-svg-icons/faTimes'
import { faTrashCan } from '@fortawesome/free-solid-svg-icons/faTrashCan'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import React, { useState, useEffect, useRef, type JSX } from 'react'
import Badge from 'react-bootstrap/Badge'
import Button from 'react-bootstrap/Button'
import ButtonGroup from 'react-bootstrap/ButtonGroup'
import Card from 'react-bootstrap/Card'
import {
  useLoginStatus,
  usePresetDetails,
  useUnitDefinitions,
  useStore
} from '../../store'
import {
  convertFromSI,
  convertToSI,
  convertValue,
  getAvailableUnits
} from '../../utils/unitConversion'
import type { PresetDetails, UnitDefinitions } from '../../utils/unitConversion'
import Col from 'react-bootstrap/Col'
import Form from 'react-bootstrap/Form'
import Row from 'react-bootstrap/Row'
import { pathToUrlSegments } from './pathUtils'

// Imperative accessor — avoids subscribing Meta to every value change.
const getSignalkData = () => useStore.getState().signalkData

interface DisplayScaleValue {
  lower?: number
  upper?: number
  type?: string
  power?: number
}

interface DisplayUnits {
  category?: string
  targetUnit?: string
  displayFormat?: string
  formula?: string
  inverseFormula?: string
  symbol?: string
  override?: {
    targetUnit?: string
    displayFormat?: string
  }
}

interface MetaData {
  units?: string
  description?: string
  displayName?: string
  longName?: string
  shortName?: string
  timeout?: number
  updateContract?: string
  displayScale?: DisplayScaleValue
  displayUnits?: DisplayUnits
  zones?: Zone[]
  normalMethod?: string[]
  nominalMethod?: string[]
  alertMethod?: string[]
  warnMethod?: string[]
  alarmMethod?: string[]
  emergencyMethod?: string[]
  [key: string]: unknown
}

interface Zone {
  lower: number
  upper: number
  state: string
  message: string
  delay?: number
}

// Counter for generating unique zone IDs for stable React keys
let zoneIdCounter = 0
function generateZoneId(): string {
  return `zone-${++zoneIdCounter}`
}

interface MetaProps {
  meta: MetaData
  path: string
  context?: string
  showContext?: boolean
}

interface MetaFormRowProps {
  fieldKey: string
  value: unknown
  disabled: boolean
  setValue: (value: unknown) => void
  setKey: (key: string) => void
  deleteKey: () => void
  renderValue: React.FC<ValueRenderProps>
  idPrefix: string
  categories?: string[]
  siUnit?: string
  unitDefinitions?: UnitDefinitions | null
  presetDetails?: PresetDetails | null
  description?: string
}

interface ValueRenderProps {
  disabled: boolean
  value: unknown
  setValue: (value: unknown) => void
  inputId?: string
}

const UNITS: Record<string, string> = {
  A: 'Ampere',
  C: 'Coulomb',
  Hz: 'Hertz',
  'ISO-8601 (UTC)': 'Timestamp',
  J: 'Joule',
  K: 'Kelvin',
  Pa: 'Pascal',
  V: 'Volt',
  W: 'Watt',
  deg: 'Degree',
  kg: 'Kilogram',
  m: 'Meter',
  'm/s': 'Meters per second',
  m2: 'Square meter',
  m3: 'Cubic meter',
  'm3/s': 'Cubic meters per second',
  rad: 'Radian',
  'rad/s': 'Radians per second',
  ratio: 'Ratio',
  s: 'Second',
  bool: 'Boolean'
}

const METAFIELDS = [
  'units',
  'description',
  'displayName',
  'longName',
  'shortName',
  'timeout',
  'updateContract',
  'displayScale',
  'displayUnits',
  'zones',
  'normalMethod',
  'nominalMethod',
  'alertMethod',
  'warnMethod',
  'alarmMethod',
  'emergencyMethod'
]

const DISPLAYTYPES = ['linear', 'logarithmic', 'squareroot', 'power']

const STATES = ['nominal', 'alert', 'warn', 'alarm', 'emergency']

const STATE_COLORS: Record<string, string> = {
  nominal: '#28a745',
  alert: '#ffc107',
  warn: '#fd7e14',
  alarm: '#dc3545',
  emergency: '#6f42c1'
}

const DEFAULT_CATEGORIES = [
  'speed',
  'temperature',
  'pressure',
  'distance',
  'depth',
  'angle',
  'angleDegrees',
  'angularVelocity',
  'volume',
  'voltage',
  'current',
  'power',
  'percentage',
  'frequency',
  'time',
  'charge',
  'volumeRate',
  'length',
  'energy',
  'mass',
  'area',
  'dateTime',
  'epoch',
  'unitless',
  'boolean'
]

const CATEGORY_BADGE_COLORS: Record<string, string> = {
  speed: 'primary',
  temperature: 'danger',
  pressure: 'warning',
  voltage: 'info',
  current: 'info',
  power: 'success',
  distance: 'secondary',
  depth: 'secondary',
  angle: 'dark',
  time: 'light'
}

interface CategorySelectProps extends ValueRenderProps {
  categories?: string[]
  siUnit?: string
  unitDefinitions?: UnitDefinitions | null
  presetDetails?: PresetDetails | null
}

// Categories without their own target unit follow the active preset, so the
// server resolves the conversion; "custom" has no category to fall back on and
// carries its conversion explicitly.
export const CategorySelect: React.FC<CategorySelectProps> = ({
  disabled,
  value,
  setValue,
  inputId,
  categories,
  siUnit,
  unitDefinitions,
  presetDetails
}) => {
  const displayUnits = value as DisplayUnits | undefined
  const category = displayUnits?.category || ''
  const categoryList =
    categories !== undefined ? categories : DEFAULT_CATEGORIES
  const conversions =
    siUnit && unitDefinitions ? unitDefinitions[siUnit]?.conversions : undefined
  const isCustom = category === 'custom'
  const showTargetUnit = category !== '' && category !== 'base'

  const presetTargetUnit = isCustom
    ? undefined
    : presetDetails?.categories?.[category]?.targetUnit
  // A server that reports path-specific overrides settles which target unit
  // is an override. An older one does not, so a target unit that arrived with
  // the conversion and matches the preset is read as coming from the preset.
  const overrideTargetUnit = displayUnits?.override
    ? displayUnits.override.targetUnit
    : displayUnits?.formula !== undefined &&
        displayUnits.targetUnit === presetTargetUnit
      ? undefined
      : displayUnits?.targetUnit
  const presetTargetSymbol = presetTargetUnit
    ? conversions?.[presetTargetUnit]?.symbol || presetTargetUnit
    : undefined

  // A display format from a path-specific override outlives a unit edit; one
  // that comes from the preset is the preset's to change, and the server
  // reports which is which.
  const overrideFormat =
    displayUnits?.override?.displayFormat === undefined
      ? {}
      : { displayFormat: displayUnits.override.displayFormat }

  // Only the custom category carries its conversion, so that a unit outside
  // the server's definitions stays convertible. A named category leaves the
  // conversion for the server to resolve from the target unit.
  const displayUnitsFor = (
    category: string,
    targetUnit: string | undefined
  ): DisplayUnits => {
    if (targetUnit === undefined) {
      return { category, ...overrideFormat }
    }
    if (category !== 'custom') {
      return { category, targetUnit, ...overrideFormat }
    }
    const conv = conversions?.[targetUnit]
    return {
      category,
      targetUnit,
      ...overrideFormat,
      formula: conv?.formula,
      inverseFormula: conv?.inverseFormula,
      symbol: conv?.symbol || targetUnit
    }
  }

  const selectCategory = (nextCategory: string) => {
    const targetUnit = overrideTargetUnit
    const keepsTargetUnit =
      nextCategory !== '' &&
      nextCategory !== 'base' &&
      targetUnit !== undefined &&
      conversions?.[targetUnit] !== undefined
    setValue(
      displayUnitsFor(nextCategory, keepsTargetUnit ? targetUnit : undefined)
    )
  }

  const selectTargetUnit = (targetUnit: string) => {
    setValue(displayUnitsFor(category, targetUnit || undefined))
  }

  return (
    <>
      <Form.Select
        id={inputId}
        aria-label="Display unit category"
        disabled={disabled}
        value={category}
        size="sm"
        onChange={(e) => selectCategory(e.target.value)}
      >
        <option value="">-- No category --</option>
        {siUnit && <option value="base">base ({siUnit})</option>}
        {conversions && <option value="custom">custom unit</option>}
        {categoryList.map((cat) => (
          <option key={cat} value={cat}>
            {cat}
          </option>
        ))}
      </Form.Select>
      {showTargetUnit && conversions && (
        <Form.Select
          aria-label="Target unit"
          disabled={disabled}
          value={overrideTargetUnit || ''}
          size="sm"
          style={{ marginTop: '4px' }}
          onChange={(e) => selectTargetUnit(e.target.value)}
        >
          <option value="">
            {isCustom
              ? '-- Select unit --'
              : presetTargetSymbol
                ? `default (${presetTargetSymbol})`
                : 'default'}
          </option>
          {Object.entries(conversions).map(([unit, conv]) => (
            <option key={unit} value={unit}>
              {conv.symbol || unit}
              {conv.longName ? ` - ${conv.longName}` : ''}
            </option>
          ))}
        </Form.Select>
      )}
    </>
  )
}

const formatMetaValue = (v: unknown): string =>
  typeof v === 'number'
    ? Number.isInteger(v)
      ? String(v)
      : v.toFixed(2)
    : String(v)

export const UnitSelect: React.FC<ValueRenderProps> = ({
  disabled,
  value,
  setValue,
  inputId
}) => (
  <Form.Select
    id={inputId}
    disabled={disabled}
    value={value as string}
    size="sm"
    onChange={(e) => setValue(e.target.value)}
  >
    <option value="">-- No unit --</option>
    {typeof value === 'string' && value && !UNITS[value] && (
      <option value={value}>{value}</option>
    )}
    {Object.entries(UNITS).map(([unit, description]) => (
      <option key={unit} value={unit}>
        {unit}:{description}
      </option>
    ))}
  </Form.Select>
)

const UPDATE_CONTRACTS: Array<[string, string]> = [
  ['', 'Use the shipped classification'],
  ['periodic', 'periodic: regular updates expected'],
  ['event', 'event: emits only on change, never stale']
]

export const UpdateContractSelect: React.FC<ValueRenderProps> = ({
  disabled,
  value,
  setValue,
  inputId
}) => (
  <Form.Select
    id={inputId}
    disabled={disabled}
    value={(value as string) ?? ''}
    size="sm"
    onChange={(e) => setValue(e.target.value)}
  >
    {UPDATE_CONTRACTS.map(([contract, label]) => (
      <option key={contract || 'unset'} value={contract}>
        {label}
      </option>
    ))}
  </Form.Select>
)

const Text: React.FC<ValueRenderProps> = ({
  disabled,
  setValue,
  value,
  inputId
}) => (
  <Form.Control
    id={inputId}
    disabled={disabled}
    type="text"
    size="sm"
    onChange={(e) => setValue(e.target.value)}
    value={value as string}
  />
)

const NumberValue: React.FC<ValueRenderProps> = ({
  disabled,
  setValue,
  value,
  inputId
}) => (
  <Form.Control
    id={inputId}
    disabled={disabled}
    type="number"
    size="sm"
    onChange={(e) => {
      try {
        setValue(Number(e.target.value))
      } catch {
        setValue('')
      }
    }}
    value={value as number}
  />
)

const MethodSelect: React.FC<ValueRenderProps> = ({
  setValue,
  value,
  inputId
}) => {
  if (!Array.isArray(value)) {
    setValue([])
    return null
  }
  const baseId = inputId || 'meta-method'
  return (
    <>
      {['sound', 'visual'].map((method) => (
        <label
          key={method}
          className="switch switch-text switch-primary"
          htmlFor={`${baseId}-${method}`}
        >
          <input
            type="checkbox"
            id={`${baseId}-${method}`}
            className="switch-input"
            onChange={() => {
              const arr = value as string[]
              if (arr.indexOf(method) < 0) {
                arr.push(method)
                setValue([...arr])
              } else {
                const newArr = arr.filter((m) => m !== method)
                setValue(newArr)
              }
            }}
            checked={(value as string[]).indexOf(method) >= 0}
          />
          <span className="switch-label" data-on="Yes" data-off="No" />
          <span className="switch-handle" />
          {method}
        </label>
      ))}
    </>
  )
}

const DisplaySelect: React.FC<ValueRenderProps> = ({
  disabled,
  setValue,
  value,
  inputId
}) => {
  const displayValue = value as DisplayScaleValue
  const { lower, upper, type, power } = displayValue
  const baseId = inputId || 'display-scale'
  return (
    <>
      <label htmlFor={`${baseId}-type`} className="visually-hidden">
        Display type
      </label>
      <Form.Select
        id={`${baseId}-type`}
        disabled={disabled}
        value={type}
        size="sm"
        onChange={(e) =>
          setValue({
            ...displayValue,
            type: e.target.value
          })
        }
      >
        {DISPLAYTYPES.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </Form.Select>

      <label htmlFor={`${baseId}-lower`} className="visually-hidden">
        Lower bound
      </label>
      <Form.Control
        id={`${baseId}-lower`}
        disabled={disabled}
        type="number"
        size="sm"
        onChange={(e) => {
          try {
            setValue({
              ...displayValue,
              lower: Number(e.target.value)
            })
          } catch {
            setValue({
              ...displayValue,
              lower: undefined
            })
          }
        }}
        value={lower}
      />

      <label htmlFor={`${baseId}-upper`} className="visually-hidden">
        Upper bound
      </label>
      <Form.Control
        id={`${baseId}-upper`}
        disabled={disabled}
        type="number"
        size="sm"
        onChange={(e) => {
          try {
            setValue({
              ...displayValue,
              upper: Number(e.target.value)
            })
          } catch {
            setValue({
              ...displayValue,
              upper: undefined
            })
          }
        }}
        value={upper}
      />
      <label htmlFor={`${baseId}-power`} className="visually-hidden">
        Power
      </label>
      <Form.Control
        id={`${baseId}-power`}
        disabled={disabled || type !== 'power'}
        type="number"
        size="sm"
        onChange={(e) => {
          try {
            setValue({
              ...displayValue,
              power: Number(e.target.value)
            })
          } catch {
            setValue({
              ...displayValue,
              power: undefined
            })
          }
        }}
        value={power}
      />
    </>
  )
}

const DisplayUnitsView: React.FC<CategorySelectProps> = (props) => {
  const { disabled, categories, siUnit, unitDefinitions } = props
  if (disabled) {
    const displayUnits = props.value as DisplayUnits | undefined
    if (!displayUnits || !displayUnits.category) {
      return (
        <span className="text-muted" style={{ padding: '0.375rem 0' }}>
          No display unit category assigned
        </span>
      )
    }
    return (
      <div style={{ padding: '0.375rem 0' }}>
        <Badge
          bg={CATEGORY_BADGE_COLORS[displayUnits.category] || 'primary'}
          style={{ fontSize: '0.8rem', marginRight: '8px' }}
        >
          {displayUnits.category}
        </Badge>
        {displayUnits.targetUnit && (
          <span className="text-muted">
            target:{' '}
            <strong>{displayUnits.symbol || displayUnits.targetUnit}</strong>
          </span>
        )}
      </div>
    )
  }
  return (
    <CategorySelect
      {...props}
      categories={categories}
      siUnit={siUnit}
      unitDefinitions={unitDefinitions}
      presetDetails={props.presetDetails}
    />
  )
}

const METAFIELDRENDERERS: Record<
  string,
  (props: MetaFormRowProps) => JSX.Element
> = {
  units: (props) => (
    <MetaFormRow
      {...props}
      renderValue={UnitSelect}
      description="SI base unit for this path"
    />
  ),
  description: (props) => <MetaFormRow {...props} renderValue={Text} />,
  displayName: (props) => <MetaFormRow {...props} renderValue={Text} />,
  longName: (props) => <MetaFormRow {...props} renderValue={Text} />,
  shortName: (props) => <MetaFormRow {...props} renderValue={Text} />,
  timeout: (props) => <MetaFormRow {...props} renderValue={NumberValue} />,
  updateContract: (props) => (
    <MetaFormRow
      {...props}
      renderValue={UpdateContractSelect}
      description="Whether silence on this path means a failure (periodic) or simply no change (event)"
    />
  ),
  displayScale: (props) => (
    <MetaFormRow {...props} renderValue={DisplaySelect} />
  ),
  displayUnits: (props) => (
    <MetaFormRow
      {...props}
      renderValue={(p) => (
        <DisplayUnitsView
          {...p}
          categories={props.categories}
          siUnit={props.siUnit}
          unitDefinitions={props.unitDefinitions}
          presetDetails={props.presetDetails}
        />
      )}
      description={
        (props.value as DisplayUnits)?.category !== 'custom'
          ? 'Target category for unit conversion'
          : ''
      }
    />
  ),
  zones: () => <></>,
  normalMethod: (props) => (
    <MetaFormRow {...props} renderValue={MethodSelect} />
  ),
  nominalMethod: (props) => (
    <MetaFormRow {...props} renderValue={MethodSelect} />
  ),
  alertMethod: (props) => <MetaFormRow {...props} renderValue={MethodSelect} />,
  warnMethod: (props) => <MetaFormRow {...props} renderValue={MethodSelect} />,
  alarmMethod: (props) => <MetaFormRow {...props} renderValue={MethodSelect} />,
  emergencyMethod: (props) => (
    <MetaFormRow {...props} renderValue={MethodSelect} />
  )
}

// `Add Field` and the "Use the shipped classification" option both leave the
// key as an empty string, which keeps its row in the open editor. Only the
// two valid contracts are sent; anything else drops the key, so the shipped
// classification keeps applying and a contract saved earlier is cleared from
// the store.
const UPDATE_CONTRACT_VALUES = ['periodic', 'event']

// The Data Browser keys the server's own vessel as 'self'.
const SELF_CONTEXT = 'self'

export const normalizeMetaForSave = (meta: MetaData): MetaData => {
  if (meta.units === '') {
    const { units: _none, ...rest } = meta
    return normalizeMetaForSave(rest)
  }
  if (!('updateContract' in meta)) return meta
  if (
    meta.updateContract !== undefined &&
    UPDATE_CONTRACT_VALUES.includes(meta.updateContract)
  ) {
    return meta
  }
  const { updateContract: _dropped, ...rest } = meta
  return rest
}

const putMeta = async (path: string, meta: MetaData): Promise<boolean> => {
  const res = await fetch(
    `/signalk/v1/api/vessels/self/${pathToUrlSegments(path)}/meta`,
    {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: normalizeMetaForSave(meta) })
    }
  ).catch(() => null)
  return res?.ok ?? false
}

// The metadata PUT returns before the defaults file write completes, so two
// saves of one path can be persisted in the order the writes finish rather
// than the order they were sent — a later restore can land before an earlier
// clear and be undone by it. Queue per path so each save is sent only once
// the previous has settled, whether it succeeded or not.
const saveQueues = new Map<string, Promise<unknown>>()

export const saveMeta = (path: string, meta: MetaData): Promise<boolean> => {
  const run = () => putMeta(path, meta)
  const previous = saveQueues.get(path) ?? Promise.resolve()
  const done = previous.then(run, run)
  const queued = done.then(
    () => undefined,
    () => undefined
  )
  saveQueues.set(path, queued)
  // Drop the entry once it settles, but only if no later save has already
  // replaced it — otherwise the map grows one entry per path edited.
  void queued.then(() => {
    if (saveQueues.get(path) === queued) {
      saveQueues.delete(path)
    }
  })
  return done
}

const Meta: React.FC<MetaProps> = ({ meta, path, context, showContext }) => {
  const loginStatus = useLoginStatus()
  const presetDetails = usePresetDetails()
  const unitDefinitions = useUnitDefinitions()
  const [isExpanded, setIsExpanded] = useState(false)
  const [isEditing, setIsEditing] = useState(false)
  const saveGeneration = useRef(0)
  // Fields an accepted save cleared while a newer save was still pending.
  // The newer save supersedes them if it is accepted; if it fails, the
  // server still holds the older save, so they are dropped then.
  const supersededClears = useRef<Record<string, unknown> | undefined>(
    undefined
  )
  // Every field the pending saves sent. Their meta deltas may not have
  // reached `meta` yet when the next save starts, so a field one of them
  // added and the next save removes would otherwise be missing from its
  // clear.
  const pendingSent = useRef<MetaData | undefined>(undefined)
  const [localMeta, setLocalMeta] = useState<MetaData>(meta)
  const [categoryToBaseUnit, setCategoryToBaseUnit] = useState<
    Record<string, string>
  >({})

  // Fetch categories from server for SI unit filtering
  useEffect(() => {
    fetch('/signalk/v1/unitpreferences/categories', { credentials: 'include' })
      .then((res) => res.json())
      .then((data) => {
        setCategoryToBaseUnit(data.categoryToBaseUnit || {})
      })
      .catch(() => {})
  }, [])

  // Get current value — imperative read, no subscription to avoid re-renders on every delta.
  const ctxData = getSignalkData()[context || SELF_CONTEXT]
  let currentValue: unknown
  if (ctxData) {
    for (const entry of Object.values(ctxData)) {
      const e = entry as { path?: string; value?: unknown } | undefined
      if (e?.path === path) {
        currentValue = e.value
        break
      }
    }
  }

  const ctxPrefix = context ? context.replace(/[.:]/g, '-') + '-' : ''
  const idPrefix = `meta-${ctxPrefix}${path.replace(/\./g, '-')}`

  // The metadata PUT writes vessels.self only, so editing another context
  // would change self's metadata instead.
  const canEditMetadata =
    (context ?? SELF_CONTEXT) === SELF_CONTEXT &&
    (!loginStatus.authenticationRequired ||
      (loginStatus.status === 'loggedIn' && loginStatus.userLevel === 'admin'))

  // Get category and converted value for preview
  const category = localMeta.displayUnits?.category
  const siUnit = localMeta.units || ''
  const converted = convertValue(
    currentValue,
    siUnit,
    category,
    presetDetails,
    unitDefinitions,
    localMeta.displayUnits
  )

  const handleEdit = () => {
    setIsEditing(true)
    setIsExpanded(true)
  }

  const handleSave = () => {
    if (!canEditMetadata) return
    const saved = normalizeMetaForSave(localMeta)
    const known = { ...meta, ...pendingSent.current }
    const cleared = Object.fromEntries(
      Object.entries(known).filter(([key]) => !(key in saved))
    )
    pendingSent.current = { ...pendingSent.current, ...saved }
    // Editing reopens as soon as the request is sent, so a second save can
    // start while this one is pending. Saves of a path complete in order, and
    // only the newest one may prune the store, or an older callback would
    // drop a key the newer one restored.
    const generation = ++saveGeneration.current
    saveMeta(path, localMeta).then((ok) => {
      if (generation !== saveGeneration.current) {
        if (ok) supersededClears.current = cleared
        return
      }
      // The server drops a key the save omits, but its meta delta is merged
      // into the store rather than replacing the entry, so a cleared field
      // would linger in this session until a reload. Only drop it locally
      // once the server has accepted the save, or the two would disagree.
      const toRemove = ok ? cleared : supersededClears.current
      supersededClears.current = undefined
      pendingSent.current = undefined
      if (toRemove && Object.keys(toRemove).length > 0) {
        useStore.getState().removeMetaKeys(SELF_CONTEXT, path, toRemove)
      }
    })
    setIsEditing(false)
  }

  const handleCancel = () => {
    setLocalMeta(meta)
    setIsEditing(false)
    setIsExpanded(false)
  }

  const metaValues: Array<{ key: string; value: unknown }> = METAFIELDS.reduce(
    (acc: Array<{ key: string; value: unknown }>, key) => {
      if (localMeta[key] !== undefined) {
        acc.push({ key, value: localMeta[key] })
      }
      return acc
    },
    []
  )

  Object.keys(localMeta).reduce((acc, key) => {
    if (METAFIELDS.indexOf(key) < 0) {
      acc.push({ key, value: localMeta[key] })
    }
    return acc
  }, metaValues)

  const zonesMetaValue = metaValues.find(({ key }) => key === 'zones')
  const zones = zonesMetaValue ? (zonesMetaValue.value as Zone[]) : []

  // Filter categories by SI unit
  let filteredCategories: string[] = []
  if (siUnit) {
    const builtIn = Object.entries(categoryToBaseUnit)
      .filter(([, unit]) => unit === siUnit)
      .map(([cat]) => cat)

    const presetCats = presetDetails?.categories
      ? Object.entries(presetDetails.categories)
          .filter(
            ([, config]) =>
              (config as { baseUnit?: string }).baseUnit === siUnit
          )
          .map(([cat]) => cat)
      : []

    const merged = [...builtIn]
    presetCats.forEach((cat) => {
      if (!merged.includes(cat)) {
        merged.push(cat)
      }
    })
    filteredCategories = merged.sort()
  }

  return (
    <Card className="meta-card" style={{ marginBottom: '0.5rem' }}>
      <Card.Header
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          cursor: !isEditing ? 'pointer' : 'default',
          padding: '8px 15px'
        }}
        onClick={() => !isEditing && setIsExpanded(!isExpanded)}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            flex: 1
          }}
        >
          <strong style={{ fontFamily: 'monospace', fontSize: '0.9rem' }}>
            {showContext && context ? `${context}: ${path}` : path}
          </strong>
          {category && (
            <Badge
              bg={CATEGORY_BADGE_COLORS[category] || 'primary'}
              style={{ fontSize: '0.75rem' }}
            >
              {category}
            </Badge>
          )}
          {!isExpanded &&
            currentValue !== undefined &&
            typeof currentValue === 'number' && (
              <span style={{ color: '#6c757d', fontSize: '0.85rem' }}>
                {formatMetaValue(currentValue)} {siUnit}
                {converted && (
                  <span style={{ color: '#28a745' }}>
                    {' '}
                    → {formatMetaValue(converted.value)} {converted.unit}
                  </span>
                )}
              </span>
            )}
        </div>
        <div onClick={(e) => e.stopPropagation()}>
          {!isEditing && canEditMetadata && (
            <Button variant="info" size="sm" onClick={handleEdit}>
              <FontAwesomeIcon icon={faPencil} /> Edit
            </Button>
          )}
          {isEditing && (
            <ButtonGroup>
              <Button variant="success" size="sm" onClick={handleSave}>
                <FontAwesomeIcon icon={faSave} /> Save
              </Button>
              <Button variant="secondary" size="sm" onClick={handleCancel}>
                Cancel
              </Button>
            </ButtonGroup>
          )}
        </div>
      </Card.Header>
      {isExpanded && (
        <Card.Body>
          {currentValue !== undefined && typeof currentValue === 'number' && (
            <div
              style={{
                padding: '10px 15px',
                background: '#f8f9fa',
                borderRadius: '4px',
                marginBottom: '15px',
                display: 'flex',
                alignItems: 'center',
                gap: '15px'
              }}
            >
              <span style={{ color: '#495057' }}>
                <strong>Value:</strong> {formatMetaValue(currentValue)}{' '}
                {siUnit && <strong>{siUnit}</strong>}
              </span>
              {converted && (
                <span style={{ color: '#28a745', fontWeight: 'bold' }}>
                  → {formatMetaValue(converted.value)}{' '}
                  <strong>{converted.unit}</strong>
                </span>
              )}
            </div>
          )}

          <Form
            action=""
            method="post"
            encType="multipart/form-data"
            className="form-horizontal"
            onSubmit={(e) => e.preventDefault()}
          >
            {metaValues
              .filter(({ key }) => key !== 'zones')
              .map(({ key, value }) => {
                const renderer = METAFIELDRENDERERS[key]
                if (renderer) {
                  const props: MetaFormRowProps = {
                    fieldKey: key,
                    value,
                    disabled: !isEditing,
                    categories: filteredCategories,
                    siUnit,
                    unitDefinitions,
                    presetDetails,
                    setValue: (metaFieldValue) =>
                      setLocalMeta({ ...localMeta, [key]: metaFieldValue }),
                    setKey: (metaFieldKey) => {
                      const copy = { ...localMeta }
                      copy[metaFieldKey] = localMeta[key]
                      delete copy[key]
                      setLocalMeta(copy)
                    },
                    deleteKey: () => {
                      const copy = { ...localMeta }
                      delete copy[key]
                      setLocalMeta(copy)
                    },
                    renderValue: () => <></>,
                    idPrefix
                  }

                  return (
                    <React.Fragment key={key}>{renderer(props)}</React.Fragment>
                  )
                } else {
                  return (
                    <UnknownMetaFormRow key={key} metaKey={key} value={value} />
                  )
                }
              })}

            {isEditing && (
              <Button
                variant="info"
                size="sm"
                className="mt-2"
                onClick={() => {
                  const copy = { ...localMeta }
                  const firstNewMetaFieldKey = METAFIELDS.find(
                    (metaFieldName) => localMeta[metaFieldName] === undefined
                  )
                  if (firstNewMetaFieldKey) {
                    copy[firstNewMetaFieldKey] = ''
                    setLocalMeta(copy)
                  }
                }}
              >
                <FontAwesomeIcon icon={faPlusSquare} /> Add Field
              </Button>
            )}

            <Zones
              zones={zones !== undefined && zones !== null ? zones : []}
              isEditing={isEditing}
              setZones={(newZones) =>
                setLocalMeta({ ...localMeta, zones: newZones })
              }
              idPrefix={idPrefix}
              siUnit={siUnit}
              category={category}
              targetUnit={localMeta.displayUnits?.targetUnit}
              presetDetails={presetDetails}
              unitDefinitions={unitDefinitions}
            />
          </Form>
        </Card.Body>
      )}
    </Card>
  )
}

const MetaFormRow: React.FC<MetaFormRowProps> = (props) => {
  const {
    fieldKey,
    renderValue: V,
    disabled,
    setKey,
    deleteKey,
    description,
    idPrefix
  } = props
  const fieldSelectId = `${idPrefix}-field-${fieldKey}`
  const valueInputId = `${idPrefix}-value-${fieldKey}`
  return (
    <Form.Group
      as={Row}
      className="align-items-start"
      style={{ marginBottom: '10px' }}
    >
      <Col xs="3" md="2">
        <label htmlFor={fieldSelectId} className="visually-hidden">
          Field name
        </label>
        <Form.Select
          id={fieldSelectId}
          disabled={disabled}
          value={fieldKey}
          size="sm"
          onChange={(e) => setKey(e.target.value)}
        >
          {METAFIELDS.filter((fieldName) => fieldName !== 'zones').map(
            (fieldName) => (
              <option key={fieldName} value={fieldName}>
                {fieldName}
              </option>
            )
          )}
        </Form.Select>
      </Col>
      <Col xs="12" md="6">
        <label htmlFor={valueInputId} className="visually-hidden">
          {fieldKey} value
        </label>
        <V {...props} inputId={valueInputId} />
        {description && (
          <Form.Text muted style={{ fontSize: '0.75rem', fontStyle: 'italic' }}>
            {description}
          </Form.Text>
        )}
      </Col>
      <Col xs="1" md="1">
        {!disabled && (
          <Button
            variant="outline-danger"
            size="sm"
            onClick={deleteKey}
            aria-label={`Delete ${fieldKey}`}
          >
            <FontAwesomeIcon icon={faTrashCan} />
          </Button>
        )}
      </Col>
    </Form.Group>
  )
}

interface UnknownMetaFormRowProps {
  metaKey: string
  value: unknown
}

const UnknownMetaFormRow: React.FC<UnknownMetaFormRowProps> = ({
  metaKey,
  value
}) => {
  return (
    <Form.Group as={Row}>
      <Col xs="3" md="2" className={'col-form-label'}>
        {metaKey}
      </Col>
      <Col xs="12" md="9">
        <pre
          className="text-primary"
          style={{
            border: '1px solid #c8ced3',
            borderRadius: '0.25rem',
            padding: '0.375rem 0.75rem',
            backgroundColor: '#f0f3f5',
            margin: 0,
            whiteSpace: 'pre-wrap',
            wordWrap: 'break-word',
            overflowX: 'auto'
          }}
        >
          {JSON.stringify(value, null, 2)}
        </pre>
      </Col>
    </Form.Group>
  )
}

interface ZoneProps {
  zone: Zone
  isEditing: boolean
  showHint: boolean
  setZone: (zone: Zone) => void
  deleteZone: () => void
  moveUp: () => void
  moveDown: () => void
  canMoveUp: boolean
  canMoveDown: boolean
  idPrefix: string
  index: number
  displayUnit: string
  siUnit: string
  unitDefinitions: UnitDefinitions | null
}

const formatZoneValue = (v: number | null | undefined): string => {
  if (v === null || v === undefined) return ''
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}

const ZoneRow: React.FC<ZoneProps> = ({
  zone,
  isEditing,
  showHint,
  setZone,
  deleteZone,
  moveUp,
  moveDown,
  canMoveUp,
  canMoveDown,
  idPrefix,
  index,
  displayUnit,
  siUnit,
  unitDefinitions
}) => {
  const { state, lower, upper, message, delay } = zone
  const zoneId = `${idPrefix}-zone-${index}`
  const [lowerDraft, setLowerDraft] = useState<string | null>(null)
  const [upperDraft, setUpperDraft] = useState<string | null>(null)

  const hasConversion = displayUnit && displayUnit !== siUnit
  const displayLower = hasConversion
    ? convertFromSI(lower, siUnit, displayUnit, unitDefinitions)
    : lower
  const displayUpper = hasConversion
    ? convertFromSI(upper, siUnit, displayUnit, unitDefinitions)
    : upper

  const onLowerChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setLowerDraft(e.target.value)
    if (e.target.value === '') return
    const val = Number(e.target.value)
    if (hasConversion) {
      const si = convertToSI(val, siUnit, displayUnit, unitDefinitions)
      if (si !== null) setZone({ ...zone, lower: si })
    } else {
      setZone({ ...zone, lower: val })
    }
  }

  const onUpperChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setUpperDraft(e.target.value)
    if (e.target.value === '') return
    const val = Number(e.target.value)
    if (hasConversion) {
      const si = convertToSI(val, siUnit, displayUnit, unitDefinitions)
      if (si !== null) setZone({ ...zone, upper: si })
    } else {
      setZone({ ...zone, upper: val })
    }
  }

  return (
    <div
      style={{
        backgroundColor: 'aliceblue',
        padding: '10px',
        marginBottom: '5px',
        borderRadius: '4px',
        borderLeft: `4px solid ${STATE_COLORS[state] || '#6c757d'}`
      }}
    >
      <Row>
        <Col xs="3" md="3">
          {showHint && (
            <Form.Text muted style={{ fontSize: '0.7rem' }}>
              Lower
            </Form.Text>
          )}
          <Form.Control
            id={`${zoneId}-lower`}
            disabled={!isEditing}
            type="number"
            size="sm"
            onChange={onLowerChange}
            onBlur={() => setLowerDraft(null)}
            value={
              isEditing
                ? (lowerDraft ?? displayLower ?? lower)
                : formatZoneValue(displayLower ?? lower)
            }
          />
        </Col>
        <Col xs="3" md="3">
          {showHint && (
            <Form.Text muted style={{ fontSize: '0.7rem' }}>
              Upper
            </Form.Text>
          )}
          <Form.Control
            id={`${zoneId}-upper`}
            disabled={!isEditing}
            type="number"
            size="sm"
            onChange={onUpperChange}
            onBlur={() => setUpperDraft(null)}
            value={
              isEditing
                ? (upperDraft ?? displayUpper ?? upper)
                : formatZoneValue(displayUpper ?? upper)
            }
          />
        </Col>
        <Col xs="3" md="3">
          {showHint && (
            <Form.Text muted style={{ fontSize: '0.7rem' }}>
              State
            </Form.Text>
          )}
          <Form.Select
            id={`${zoneId}-state`}
            disabled={!isEditing}
            value={state}
            size="sm"
            onChange={(e) => setZone({ ...zone, state: e.target.value })}
          >
            {STATES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Form.Select>
        </Col>
        <Col xs="3" md="3">
          {showHint && (
            <Form.Text muted style={{ fontSize: '0.7rem' }}>
              Delay (s)
            </Form.Text>
          )}
          <Form.Control
            id={`${zoneId}-delay`}
            aria-label="Delay in seconds"
            title="Seconds before a move up to this zone raises its notification"
            disabled={!isEditing}
            type="number"
            min={0}
            size="sm"
            onChange={(e) =>
              setZone({
                ...zone,
                delay:
                  e.target.value === ''
                    ? undefined
                    : Math.max(0, Number(e.target.value))
              })
            }
            value={delay ?? ''}
          />
        </Col>
      </Row>
      <Row className="mt-1">
        <Col xs="10" md="10">
          {showHint && (
            <Form.Text muted style={{ fontSize: '0.7rem' }}>
              Message
            </Form.Text>
          )}
          <Form.Control
            id={`${zoneId}-message`}
            disabled={!isEditing}
            type="text"
            size="sm"
            onChange={(e) => setZone({ ...zone, message: e.target.value })}
            value={message}
          />
        </Col>
        <Col
          xs="2"
          md="2"
          className="d-flex align-items-end"
          style={showHint ? { paddingBottom: '1px' } : undefined}
        >
          {isEditing && (
            <ButtonGroup size="sm">
              <Button
                variant="outline-dark"
                disabled={!canMoveUp}
                onClick={moveUp}
                title="Move Up"
              >
                <FontAwesomeIcon icon={faArrowUp} />
              </Button>
              <Button
                variant="outline-dark"
                disabled={!canMoveDown}
                onClick={moveDown}
                title="Move Down"
              >
                <FontAwesomeIcon icon={faArrowDown} />
              </Button>
              <Button variant="danger" onClick={deleteZone} title="Remove">
                <FontAwesomeIcon icon={faTimes} />
              </Button>
            </ButtonGroup>
          )}
        </Col>
      </Row>
      {typeof lower === 'number' &&
        typeof upper === 'number' &&
        lower > upper && (
          <Form.Text
            className="text-danger"
            style={{ fontSize: '0.75rem' }}
            role="alert"
          >
            This zone never matches: its lower limit is above its upper limit.
          </Form.Text>
        )}
    </div>
  )
}

interface ZonesProps {
  zones: Zone[]
  isEditing: boolean
  setZones: (zones: Zone[]) => void
  idPrefix: string
  siUnit: string
  category: string | undefined
  targetUnit: string | undefined
  presetDetails: ReturnType<typeof usePresetDetails>
  unitDefinitions: UnitDefinitions | null
}

export function Zones({
  zones,
  isEditing,
  setZones,
  idPrefix,
  siUnit,
  category,
  targetUnit,
  presetDetails,
  unitDefinitions
}: ZonesProps) {
  const availableUnits = getAvailableUnits(siUnit, unitDefinitions)

  const preferredUnit =
    targetUnit ||
    (category ? (presetDetails?.categories?.[category]?.targetUnit ?? '') : '')
  const defaultUnit =
    preferredUnit && availableUnits.some((u) => u.unit === preferredUnit)
      ? preferredUnit
      : siUnit

  const [displayUnit, setDisplayUnit] = useState(defaultUnit)
  const prevDefaultUnit = useRef(defaultUnit)
  if (prevDefaultUnit.current !== defaultUnit) {
    prevDefaultUnit.current = defaultUnit
    setDisplayUnit(defaultUnit)
  }

  const displaySymbol =
    availableUnits.find((u) => u.unit === displayUnit)?.symbol || displayUnit

  const [zoneIds, setZoneIds] = useState<string[]>(() =>
    zones.map(() => generateZoneId())
  )

  const expectedLength = zones.length
  if (zoneIds.length !== expectedLength) {
    if (expectedLength > zoneIds.length) {
      const newIds = [...zoneIds]
      while (newIds.length < expectedLength) {
        newIds.push(generateZoneId())
      }
      setZoneIds(newIds)
    } else {
      setZoneIds(zoneIds.slice(0, expectedLength))
    }
  }

  const moveZone = (fromIndex: number, toIndex: number) => {
    const newZones = [...zones]
    const [moved] = newZones.splice(fromIndex, 1)
    newZones.splice(toIndex, 0, moved)
    const newIds = [...zoneIds]
    const [movedId] = newIds.splice(fromIndex, 1)
    newIds.splice(toIndex, 0, movedId)
    setZoneIds(newIds)
    setZones(newZones)
  }

  return (
    <div
      style={{
        marginTop: '20px',
        borderTop: '1px solid #dee2e6',
        paddingTop: '15px'
      }}
    >
      <Row>
        <Col md="2">
          <strong>Zones</strong>
          <Form.Text muted style={{ fontSize: '0.7rem' }}>
            Alert thresholds
          </Form.Text>
        </Col>
        <Col md="10">
          {availableUnits.length > 1 && (
            <div
              style={{
                marginBottom: '8px',
                display: 'flex',
                alignItems: 'center',
                gap: '6px'
              }}
            >
              <Form.Text muted style={{ fontSize: '0.75rem' }}>
                Unit:
              </Form.Text>
              <Form.Select
                aria-label="Zone unit"
                size="sm"
                style={{ width: 'auto', display: 'inline-block' }}
                value={displayUnit}
                onChange={(e) => setDisplayUnit(e.target.value)}
              >
                {availableUnits.map((u) => (
                  <option key={u.unit} value={u.unit}>
                    {u.symbol}
                  </option>
                ))}
              </Form.Select>
            </div>
          )}
          {(zones === undefined || zones.length === 0) && !isEditing && (
            <span style={{ color: '#6c757d', fontStyle: 'italic' }}>
              No zones defined
            </span>
          )}
          {zones.map((zone, i) => (
            <ZoneRow
              key={zoneIds[i] ?? `zone-fallback-${i}`}
              zone={zone}
              isEditing={isEditing}
              showHint={i === 0}
              setZone={(newZone) => {
                const newZones = [...zones]
                newZones[i] = newZone
                setZones(newZones)
              }}
              deleteZone={() => {
                setZoneIds((prev) => [
                  ...prev.slice(0, i),
                  ...prev.slice(i + 1)
                ])
                const newZones = zones.filter((_, index) => index !== i)
                setZones(newZones)
              }}
              moveUp={() => moveZone(i, i - 1)}
              moveDown={() => moveZone(i, i + 1)}
              canMoveUp={i > 0}
              canMoveDown={i < zones.length - 1}
              idPrefix={idPrefix}
              index={i}
              displayUnit={displayUnit}
              siUnit={siUnit}
              unitDefinitions={unitDefinitions}
            />
          ))}
          {isEditing && (
            <Button
              variant="outline-info"
              size="sm"
              style={{ marginTop: '10px' }}
              onClick={() => {
                const defaultLowerSI = convertToSI(
                  0,
                  siUnit,
                  displayUnit,
                  unitDefinitions
                )
                const defaultUpperSI = convertToSI(
                  100,
                  siUnit,
                  displayUnit,
                  unitDefinitions
                )
                setZones([
                  ...zones,
                  {
                    upper: defaultUpperSI ?? 1,
                    lower: defaultLowerSI ?? 0,
                    state: STATES[0],
                    message: ''
                  }
                ])
              }}
            >
              <FontAwesomeIcon icon={faPlusSquare} /> Add Zone{' '}
              {displaySymbol && `(${displaySymbol})`}
            </Button>
          )}
        </Col>
      </Row>
    </div>
  )
}

export default Meta
