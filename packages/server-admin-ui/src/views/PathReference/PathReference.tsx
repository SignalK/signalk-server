import {
  useState,
  useEffect,
  useMemo,
  useDeferredValue,
  useCallback,
  useOptimistic,
  startTransition
} from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { faCircleInfo } from '@fortawesome/free-solid-svg-icons/faCircleInfo'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import Badge from 'react-bootstrap/Badge'
import Button from 'react-bootstrap/Button'
import Card from 'react-bootstrap/Card'
import Col from 'react-bootstrap/Col'
import Form from 'react-bootstrap/Form'
import Row from 'react-bootstrap/Row'
import type { PathMetadataEntry } from '@signalk/path-metadata'

type AllMetadata = Record<string, PathMetadataEntry>

interface StalenessSettings {
  enforceDataTimeouts?: boolean
  useDefaultTimeouts?: boolean
  defaultTimeout?: number
}

// The server's values when the settings leave them unset (src/staleness.ts)
const SERVER_DEFAULT_TIMEOUT_SECONDS = 60

const STALENESS_DOCS_URL =
  '/admin/#/documentation/Configuration/Stale_Data_Detection.html'

// Path, Description, Update contract, Timeout, Units — the empty-state row
// spans them all, so it has to move whenever a column is added or removed.
const TABLE_COLUMN_COUNT = 5
const SEARCH_PARAM = 'q'
const GROUP_PARAM = 'group'
const UNIT_PARAM = 'unit'
const ALL_GROUPS = 'all'
const ALL_UNITS = 'all'

const GROUP_LABELS: Record<string, string> = {
  navigation: 'Navigation',
  environment: 'Environment',
  electrical: 'Electrical',
  tanks: 'Tanks',
  propulsion: 'Propulsion',
  performance: 'Performance',
  sails: 'Sails',
  steering: 'Steering',
  design: 'Design',
  registrations: 'Registrations',
  communication: 'Communication',
  sensors: 'Sensors',
  notifications: 'Notifications',
  resources: 'Resources'
}

function getGroup(path: string): string {
  if (path.startsWith('/resources/')) return 'resources'
  if (!path.startsWith('/vessels/*/')) return 'other'
  const parts = path.split('/')
  return (parts[3] || '').toLowerCase()
}

// The timeout a path is held to: its own, when its metadata carries one, or
// else the configurable global fallback, which applies to every periodic
// path alike.
function TimeoutCell({
  meta,
  staleness
}: {
  meta: PathMetadataEntry
  staleness: StalenessSettings | null
}) {
  if (!meta.updateContract) return <span className="text-muted">—</span>
  if (meta.updateContract === 'event') {
    return <span title="Event-driven paths are never timed out">never</span>
  }
  const own = (meta as { timeout?: unknown }).timeout
  if (own === 0) return <span title="Set for this path">never</span>
  if (typeof own === 'number') {
    return <span title="Set for this path">{own} s</span>
  }
  if (own === 'auto') {
    return <span title="Derived from the observed update rate">auto</span>
  }
  if (!staleness) return <span className="text-muted">global fallback</span>
  if (staleness.useDefaultTimeouts === false) {
    return (
      <span
        className="text-muted"
        title="Use default timeouts is off, so paths without their own timeout are not timed out"
      >
        none
      </span>
    )
  }
  const fallback = staleness.defaultTimeout ?? SERVER_DEFAULT_TIMEOUT_SECONDS
  return (
    <span title="The global fallback from Server Settings; no timeout is defined for this path">
      {fallback === 0 ? 'never' : `${fallback} s`}{' '}
      <span className="text-muted small">(global fallback)</span>
    </span>
  )
}

function toDotPath(slashPath: string): string {
  // /vessels/*/navigation/speedOverGround → vessels.*.navigation.speedOverGround
  return slashPath.replace(/^\//, '').replace(/\//g, '.')
}

export default function PathReference() {
  const [allMeta, setAllMeta] = useState<AllMetadata | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [searchParams, setSearchParams] = useSearchParams()
  const [search, setOptimisticSearch] = useOptimistic(
    searchParams.get(SEARCH_PARAM) ?? ''
  )
  const deferredSearch = useDeferredValue(search)
  const [groupParam, setOptimisticGroup] = useOptimistic(
    searchParams.get(GROUP_PARAM) ?? ALL_GROUPS
  )
  const [unitParam, setOptimisticUnit] = useOptimistic(
    searchParams.get(UNIT_PARAM) ?? ALL_UNITS
  )
  const [expandedPath, setExpandedPath] = useState<string | null>(null)
  const [staleness, setStaleness] = useState<StalenessSettings | null>(null)

  const updateParam = (
    name: string,
    value: string,
    defaultValue: string,
    setOptimisticValue: (value: string) => void
  ) => {
    startTransition(() => {
      // Keep the controls responsive while the router transitions to the new URL.
      setOptimisticValue(value)
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (value === defaultValue) next.delete(name)
          else next.set(name, value)
          return next
        },
        { replace: true }
      )
    })
  }

  // Settings are admin-only; without them the fallback is named but not sized
  useEffect(() => {
    const controller = new AbortController()
    fetch(`${window.serverRoutesPrefix}/settings`, {
      credentials: 'include',
      signal: controller.signal
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { staleness?: StalenessSettings } | null) => {
        if (data?.staleness) setStaleness(data.staleness)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [])

  const loadMeta = useCallback((signal?: AbortSignal) => {
    setError(null)
    return fetch(`${window.serverRoutesPrefix}/paths`, {
      credentials: 'include',
      signal
    })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        return res.json()
      })
      .then((data: AllMetadata) => setAllMeta(data))
      .catch((err) => {
        if (err.name === 'AbortError') return
        setError(err.message)
      })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    // loadMeta clears the previous error synchronously before fetching.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadMeta(controller.signal)
    return () => controller.abort()
  }, [loadMeta])

  // Show /vessels/* paths plus the root-level entries the registry
  // currently carries (/self, /version, /resources/*). The same vessel
  // metadata also applies to /aircraft/*, /aton/*, /sar/* contexts but
  // those are documented under /vessels/*/ in the registry; the
  // explicit allow-list keeps unknown path families out.
  const vesselPaths = useMemo(() => {
    if (!allMeta) return []
    return Object.entries(allMeta)
      .filter(
        ([key]) =>
          key.startsWith('/vessels/*/') ||
          key.startsWith('/resources/') ||
          key === '/self' ||
          key === '/version'
      )
      .sort(([a], [b]) => a.localeCompare(b))
  }, [allMeta])

  const groups = useMemo(() => {
    const groupSet = new Set<string>()
    for (const [key] of vesselPaths) {
      const g = getGroup(key)
      if (g) groupSet.add(g)
    }
    return Array.from(groupSet).sort()
  }, [vesselPaths])

  const groupFilter = groups.includes(groupParam) ? groupParam : ALL_GROUPS

  const units = useMemo(() => {
    const unitSet = new Set<string>()
    for (const [, meta] of vesselPaths) {
      if (meta.units) unitSet.add(meta.units)
    }
    return Array.from(unitSet).sort()
  }, [vesselPaths])

  const unitFilter = units.includes(unitParam) ? unitParam : ALL_UNITS

  const unitFilterSearch = (unit: string) => {
    const next = new URLSearchParams(searchParams)
    next.set(UNIT_PARAM, unit)
    return `?${next}`
  }

  const filtered = useMemo(() => {
    const lowerSearch = deferredSearch.toLowerCase()
    return vesselPaths.filter(([key, meta]) => {
      if (groupFilter !== ALL_GROUPS && getGroup(key) !== groupFilter)
        return false
      if (unitFilter !== ALL_UNITS && meta.units !== unitFilter) return false
      if (!lowerSearch) return true
      const dotPath = toDotPath(key)
      return (
        dotPath.toLowerCase().includes(lowerSearch) ||
        meta.description?.toLowerCase().includes(lowerSearch) ||
        meta.units?.toLowerCase().includes(lowerSearch)
      )
    })
  }, [vesselPaths, deferredSearch, groupFilter, unitFilter])

  if (error) {
    return (
      <Card>
        <Card.Header>
          <i className="icon-list" /> Path Reference
        </Card.Header>
        <Card.Body>
          <p style={{ color: '#e74c3c' }}>
            Failed to load path metadata: {error}
          </p>
          <Button variant="primary" size="sm" onClick={() => loadMeta()}>
            Retry
          </Button>
        </Card.Body>
      </Card>
    )
  }

  if (!allMeta) {
    return (
      <Card>
        <Card.Header>
          <i className="icon-list" /> Path Reference
        </Card.Header>
        <Card.Body>Loading path metadata...</Card.Body>
      </Card>
    )
  }

  return (
    <Card>
      <Card.Header>
        <i className="icon-list" /> Path Reference
        <Badge bg="secondary" className="ms-2">
          {filtered.length} / {vesselPaths.length} paths
        </Badge>
      </Card.Header>
      <Card.Body>
        <p className="text-muted small mb-2">
          Vessel paths also apply to <code>/aircraft/*</code>,{' '}
          <code>/aton/*</code>, and <code>/sar/*</code> contexts.
        </p>
        {staleness && staleness.enforceDataTimeouts !== true && (
          <p className="text-muted small mb-2">
            Stale data detection is off; the timeouts below apply once it is
            enabled in Server Settings.
          </p>
        )}
        <Row className="mb-3">
          <Col md={6}>
            <Form.Group>
              <Form.Label htmlFor="pathSearch">Search</Form.Label>
              <Form.Control
                id="pathSearch"
                type="text"
                placeholder="Search paths, descriptions, or units..."
                value={search}
                onChange={(e) =>
                  updateParam(
                    SEARCH_PARAM,
                    e.target.value,
                    '',
                    setOptimisticSearch
                  )
                }
              />
            </Form.Group>
          </Col>
          <Col md={3}>
            <Form.Group>
              <Form.Label htmlFor="groupFilter">Group</Form.Label>
              <Form.Select
                id="groupFilter"
                value={groupFilter}
                onChange={(e) =>
                  updateParam(
                    GROUP_PARAM,
                    e.target.value,
                    ALL_GROUPS,
                    setOptimisticGroup
                  )
                }
              >
                <option value={ALL_GROUPS}>All groups</option>
                {groups.map((g) => (
                  <option key={g} value={g}>
                    {GROUP_LABELS[g] || g}
                  </option>
                ))}
              </Form.Select>
            </Form.Group>
          </Col>
          <Col md={3}>
            <Form.Group>
              <Form.Label htmlFor="unitFilter">Units</Form.Label>
              <Form.Select
                id="unitFilter"
                value={unitFilter}
                onChange={(e) =>
                  updateParam(
                    UNIT_PARAM,
                    e.target.value,
                    ALL_UNITS,
                    setOptimisticUnit
                  )
                }
              >
                <option value={ALL_UNITS}>All units</option>
                {units.map((unit) => (
                  <option key={unit} value={unit}>
                    {unit}
                  </option>
                ))}
              </Form.Select>
            </Form.Group>
          </Col>
        </Row>

        <div
          style={{
            maxHeight: 'calc(100vh - 280px)',
            overflowY: 'auto'
          }}
        >
          <table className="table table-sm table-striped">
            <thead
              style={{
                position: 'sticky',
                top: 0,
                backgroundColor: 'var(--bs-body-bg, #fff)',
                zIndex: 1
              }}
            >
              <tr>
                <th style={{ width: '32%' }}>Path</th>
                <th style={{ width: '31%' }}>Description</th>
                <th style={{ width: '13%' }}>
                  Update contract{' '}
                  <a
                    href={STALENESS_DOCS_URL}
                    title="What update contracts mean for stale data detection"
                    aria-label="About update contracts"
                  >
                    <FontAwesomeIcon icon={faCircleInfo} />
                  </a>
                </th>
                <th style={{ width: '12%' }}>Timeout</th>
                <th style={{ width: '12%' }}>Units</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(([key, meta]) => {
                const dotPath = toDotPath(key)
                // Show relative path: strip vessels.*.
                const displayPath = dotPath.replace(/^vessels\.\*\./, '')
                const isExpanded = expandedPath === key
                return (
                  <tr
                    key={key}
                    onClick={() => setExpandedPath(isExpanded ? null : key)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setExpandedPath(isExpanded ? null : key)
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    style={{ cursor: 'pointer' }}
                  >
                    <td>
                      <Link
                        to={{
                          search: `?${new URLSearchParams({
                            [SEARCH_PARAM]: displayPath
                          })}`
                        }}
                        title="Show only this path"
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => e.stopPropagation()}
                      >
                        <code style={{ fontSize: '0.85em' }}>
                          {displayPath}
                        </code>
                      </Link>
                    </td>
                    <td>
                      <span>{meta.description}</span>
                      {isExpanded && meta.enum && (
                        <div className="mt-2">
                          <strong>Enum values:</strong>
                          <ul className="mb-0" style={{ fontSize: '0.85em' }}>
                            {meta.enum.map((e) => (
                              <li
                                key={
                                  typeof e === 'string'
                                    ? `str:${e}`
                                    : `id:${e.id}`
                                }
                              >
                                {typeof e === 'string'
                                  ? e
                                  : `${e.id}: ${e.name}`}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                      {isExpanded && meta.properties && (
                        <div className="mt-2">
                          <strong>Properties:</strong>
                          <ul className="mb-0" style={{ fontSize: '0.85em' }}>
                            {Object.entries(meta.properties).map(
                              ([propName, prop]) => (
                                <li key={propName}>
                                  <code>{propName}</code>
                                  {prop.type && (
                                    <span className="text-muted">
                                      {' '}
                                      ({prop.type})
                                    </span>
                                  )}
                                  {prop.description && (
                                    <span> — {prop.description}</span>
                                  )}
                                  {prop.units && (
                                    <Badge bg="info" className="ms-1">
                                      {prop.units}
                                    </Badge>
                                  )}
                                </li>
                              )
                            )}
                          </ul>
                        </div>
                      )}
                    </td>
                    <td>
                      {meta.updateContract === 'event' && (
                        <Badge
                          bg="secondary"
                          title="Emitted only when it changes, so silence means unchanged and it is never marked stale"
                        >
                          event
                        </Badge>
                      )}
                      {meta.updateContract === 'periodic' && (
                        <Badge
                          bg="light"
                          text="dark"
                          title="Regular updates expected, so silence past the timeout marks the value stale"
                        >
                          periodic
                        </Badge>
                      )}
                      {!meta.updateContract && (
                        <span
                          className="text-muted"
                          title="Not a path that updates — a container shape or registry entry"
                        >
                          —
                        </span>
                      )}
                    </td>
                    <td>
                      <TimeoutCell meta={meta} staleness={staleness} />
                    </td>
                    <td>
                      {meta.units && (
                        <Link
                          to={{ search: unitFilterSearch(meta.units) }}
                          replace
                          title={`Show only paths in ${meta.units}`}
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                        >
                          <Badge bg="info">{meta.units}</Badge>
                        </Link>
                      )}
                    </td>
                  </tr>
                )
              })}
              {filtered.length === 0 && (
                <tr>
                  <td
                    colSpan={TABLE_COLUMN_COUNT}
                    className="text-center text-muted py-4"
                  >
                    No paths match your search
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </Card.Body>
    </Card>
  )
}
