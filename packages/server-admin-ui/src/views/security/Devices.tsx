import {
  useState,
  useEffect,
  useRef,
  useCallback,
  ChangeEvent,
  FormEvent
} from 'react'
import { useLoginStatus } from '../../store'
import Alert from 'react-bootstrap/Alert'
import Badge from 'react-bootstrap/Badge'
import Button from 'react-bootstrap/Button'
import Card from 'react-bootstrap/Card'
import Col from 'react-bootstrap/Col'
import Form from 'react-bootstrap/Form'
import Row from 'react-bootstrap/Row'
import Table from 'react-bootstrap/Table'
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome'
import { faAlignJustify } from '@fortawesome/free-solid-svg-icons/faAlignJustify'
import { faBan } from '@fortawesome/free-solid-svg-icons/faBan'
import { faFloppyDisk } from '@fortawesome/free-solid-svg-icons/faFloppyDisk'
import EnableSecurity from './EnableSecurity'

type PermissionType = 'readonly' | 'readwrite' | 'admin'

interface Device {
  clientId: string
  description?: string
  permissions?: PermissionType
  requestedPermissions?: string
  tokenExpiry?: number
}

function convertPermissions(type: PermissionType | undefined): string {
  if (type === 'readonly') {
    return 'Read Only'
  } else if (type === 'readwrite') {
    return 'Read/Write'
  } else if (type === 'admin') {
    return 'Admin'
  }
  return ''
}

function isExpired(device: Device): boolean {
  return !!device.tokenExpiry && device.tokenExpiry * 1000 < Date.now()
}

function formatExpiry(device: Device): string {
  if (!device.tokenExpiry) {
    return 'NEVER'
  }
  const expiryMs = device.tokenExpiry * 1000
  const nowMs = Date.now()
  if (expiryMs < nowMs) {
    return 'Expired'
  }
  const diffMs = expiryMs - nowMs
  const days = Math.floor(diffMs / (1000 * 60 * 60 * 24))
  const hours = Math.floor((diffMs % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60))
  if (days > 0) {
    return `${days}d ${hours}h remaining`
  }
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60))
  if (hours > 0) {
    return `${hours}h ${minutes}m remaining`
  }
  return `${minutes}m remaining`
}

// The server may have issued the token before its answer was lost.
const lostAnswer = (clientId: string) =>
  `The answer to the new token for ${clientId} did not arrive. A new token may have been issued, and then the device's current token no longer works. Issue another token if the device cannot connect.`

export default function Devices() {
  const loginStatus = useLoginStatus()
  const [devices, setDevices] = useState<Device[]>([])
  const [selectedDevice, setSelectedDevice] = useState<Device | null>(null)
  const [newToken, setNewToken] = useState<{
    clientId: string
    token: string
  } | null>(null)
  // Bumped whenever the form moves on, so a token that arrives later is
  // never shown under another device or over a newer one.
  const tokenRequest = useRef(0)
  const [tokenNotice, setTokenNotice] = useState<string | null>(null)
  const selectedDeviceRef = useRef<HTMLDivElement>(null)

  const loadDevices = useCallback(async (): Promise<Device[]> => {
    const response = await fetch(
      `${window.serverRoutesPrefix}/security/devices`,
      {
        credentials: 'include'
      }
    )
    return response.json()
  }, [])

  const refreshDevices = useCallback(() => {
    loadDevices().then((data) => {
      setDevices(data)
    })
  }, [loadDevices])

  useEffect(() => {
    if (loginStatus.authenticationRequired) {
      loadDevices().then((data) => {
        setDevices(data)
      })
    }
  }, [loginStatus.authenticationRequired, loadDevices])

  const handleDeviceChange = (
    event: ChangeEvent<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >
  ) => {
    const target = event.target
    const value =
      target instanceof HTMLInputElement && target.type === 'checkbox'
        ? target.checked
        : target.value
    setSelectedDevice((prev) =>
      prev ? { ...prev, [target.name]: value } : null
    )
  }

  const handleApply = async (event: FormEvent) => {
    event.preventDefault()

    if (!selectedDevice) return

    const payload = {
      permissions: selectedDevice.permissions || 'readonly',
      description: selectedDevice.description
    }

    const response = await fetch(
      `${window.serverRoutesPrefix}/security/devices/${selectedDevice.clientId}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        credentials: 'include'
      }
    )
    const text = await response.text()
    setSelectedDevice(null)
    alert(text)
    refreshDevices()
  }

  const deleteDevice = async () => {
    if (!selectedDevice) return

    const response = await fetch(
      `${window.serverRoutesPrefix}/security/devices/${selectedDevice.clientId}`,
      {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json'
        },
        credentials: 'include'
      }
    )
    const text = await response.text()
    setSelectedDevice(null)
    alert(text)
    refreshDevices()
  }

  const handleNewToken = async () => {
    if (!selectedDevice) return
    if (
      !confirm(
        'Issue a new token? The device stops working with its current token until it is given the new one.'
      )
    ) {
      return
    }
    const { clientId } = selectedDevice
    const request = ++tokenRequest.current
    setNewToken(null)
    setTokenNotice(null)
    let response: Response
    try {
      response = await fetch(
        `${window.serverRoutesPrefix}/security/devices/${encodeURIComponent(clientId)}/token`,
        {
          method: 'POST',
          credentials: 'include'
        }
      )
    } catch {
      setTokenNotice(lostAnswer(clientId))
      return
    }
    const result = await response.json().catch(() => undefined)
    if (!response.ok) {
      setTokenNotice(
        `${result?.error ?? 'Unable to issue a new token'} (${clientId})`
      )
    } else if (typeof result?.token !== 'string') {
      // The token was issued, but its body broke off on the way.
      setTokenNotice(lostAnswer(clientId))
    } else if (request !== tokenRequest.current) {
      setTokenNotice(
        `The new token for ${clientId} arrived after the form moved on, so it is not shown, and the device's earlier token no longer works. Open the device and issue another one.`
      )
    } else {
      setNewToken({ clientId, token: result.token })
    }
  }

  const deviceClicked = (device: Device) => {
    tokenRequest.current++
    setNewToken(null)
    setSelectedDevice(structuredClone(device))
    setTimeout(() => {
      selectedDeviceRef.current?.scrollIntoView()
    }, 0)
  }

  const handleCancel = () => {
    tokenRequest.current++
    setNewToken(null)
    setSelectedDevice(null)
  }

  const tokenNoticeAlert = tokenNotice && (
    <Alert
      variant="warning"
      className="mt-2"
      dismissible
      onClose={() => setTokenNotice(null)}
    >
      {tokenNotice}
    </Alert>
  )

  return (
    <div className="animated fadeIn">
      {loginStatus.authenticationRequired === false && <EnableSecurity />}
      {loginStatus.authenticationRequired && (
        <div>
          <Card>
            <Card.Header>
              <FontAwesomeIcon icon={faAlignJustify} /> Devices
            </Card.Header>
            <Card.Body>
              {!selectedDevice && tokenNoticeAlert}
              <Table hover responsive bordered striped size="sm">
                <thead>
                  <tr>
                    <th>Client ID</th>
                    <th>Description</th>
                    <th>Type</th>
                    <th>Token Expiry</th>
                  </tr>
                </thead>
                <tbody>
                  {(devices || []).map((device) => {
                    return (
                      <tr
                        key={device.clientId}
                        onClick={() => deviceClicked(device)}
                      >
                        <td>{device.clientId}</td>
                        <td>{device.description}</td>
                        <td>{convertPermissions(device.permissions)}</td>
                        <td>
                          {isExpired(device) ? (
                            <Badge bg="danger">Expired</Badge>
                          ) : (
                            formatExpiry(device)
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </Table>
            </Card.Body>
            <Card.Footer></Card.Footer>
          </Card>

          {selectedDevice && (
            <div ref={selectedDeviceRef}>
              <Card>
                <Card.Header>
                  <FontAwesomeIcon icon={faAlignJustify} /> Device
                </Card.Header>
                <Card.Body>
                  <Form.Group as={Row}>
                    <Col md="2">
                      <Form.Label>Client ID</Form.Label>
                    </Col>
                    <Col xs="12" md="9">
                      <span className="form-control-plaintext">
                        {selectedDevice.clientId}
                      </span>
                    </Col>
                  </Form.Group>
                  <Form.Group as={Row}>
                    <Col md="2">
                      <Form.Label htmlFor="description">Description</Form.Label>
                    </Col>
                    <Col xs="12" md="9">
                      <Form.Control
                        htmlSize={60}
                        style={{ width: 'auto' }}
                        type="text"
                        id="description"
                        name="description"
                        autoComplete="off"
                        onChange={handleDeviceChange}
                        value={selectedDevice.description || ''}
                      />
                    </Col>
                  </Form.Group>
                  <Form.Group as={Row}>
                    <Col md="2">
                      <Form.Label htmlFor="permissions">Permissions</Form.Label>
                    </Col>
                    <Col xs="12" md="2">
                      {!selectedDevice.requestedPermissions && (
                        <Form.Select
                          id="permissions"
                          name="permissions"
                          value={selectedDevice.permissions || 'readonly'}
                          onChange={handleDeviceChange}
                        >
                          <option value="readonly">Read Only</option>
                          <option value="readwrite">Read/Write</option>
                          <option value="admin">Admin</option>
                        </Form.Select>
                      )}
                      {selectedDevice.requestedPermissions && (
                        <span className="form-control-plaintext">
                          {convertPermissions(selectedDevice.permissions)}
                        </span>
                      )}
                    </Col>
                  </Form.Group>
                  <Form.Group as={Row}>
                    <Col md="2">
                      <Form.Label>Token Expiry</Form.Label>
                    </Col>
                    <Col xs="12" md="9">
                      <span className="form-control-plaintext">
                        {isExpired(selectedDevice) ? (
                          <Badge bg="danger">Expired</Badge>
                        ) : (
                          formatExpiry(selectedDevice)
                        )}
                      </span>
                    </Col>
                  </Form.Group>
                </Card.Body>
                <Card.Footer>
                  <div className="d-flex flex-wrap gap-2">
                    <Button size="sm" variant="primary" onClick={handleApply}>
                      <FontAwesomeIcon icon={faFloppyDisk} /> Apply
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={handleCancel}
                    >
                      <FontAwesomeIcon icon={faBan} /> Cancel
                    </Button>
                    <Button
                      size="sm"
                      variant="outline-info"
                      onClick={handleNewToken}
                    >
                      New token
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      className="ms-auto"
                      onClick={deleteDevice}
                    >
                      <FontAwesomeIcon icon={faBan} /> Delete
                    </Button>
                  </div>
                  {tokenNoticeAlert}
                  {newToken?.clientId === selectedDevice.clientId && (
                    <Form.Group className="mt-2">
                      <Form.Label>
                        New token. It is shown only once; give it to the device
                        now.
                      </Form.Label>
                      <Form.Control
                        type="text"
                        readOnly
                        value={newToken.token}
                        onClick={(e) => (e.target as HTMLInputElement).select()}
                      />
                    </Form.Group>
                  )}
                </Card.Footer>
              </Card>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
