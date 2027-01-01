/**
 * Enables side-loading and installs a plugin or webapp from the latest
 * release of a GitHub repository.
 */
import React, { useEffect, useState } from 'react'
import Alert from 'react-bootstrap/Alert'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import Modal from 'react-bootstrap/Modal'

interface SideloadStatus {
  available: boolean
  enabled: boolean
}

interface SideloadModalProps {
  show: boolean
  onClose: () => void
  onInstalling: () => void
}

const url = (path: string) =>
  `${window.serverRoutesPrefix}/appstore/sideload${path}`

const send = (method: string, path: string, body: object) =>
  fetch(url(path), {
    method,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })

const SideloadModal: React.FC<SideloadModalProps> = ({
  show,
  onClose,
  onInstalling
}) => {
  const [status, setStatus] = useState<SideloadStatus>()
  const [repo, setRepo] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!show) return
    fetch(url(''), { credentials: 'include' })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Server answered ${response.status}`)
        setStatus(await response.json())
      })
      .catch((err: Error) => setError(err.message))
  }, [show])

  const setEnabled = (enabled: boolean) =>
    run(async () => {
      const response = await send('PUT', '/settings', { enabled })
      if (!response.ok) throw new Error((await response.json()).error)
      setStatus({ available: true, enabled })
    })

  const install = () =>
    run(async () => {
      const response = await send('POST', '/install', { repo: repo.trim() })
      if (!response.ok) throw new Error((await response.json()).error)
      setRepo('')
      onInstalling()
    })

  return (
    <Modal show={show} onHide={onClose}>
      <Modal.Header closeButton>
        <Modal.Title>Side-load from GitHub</Modal.Title>
      </Modal.Header>
      <Modal.Body>
        <Alert variant="warning">
          A plugin runs inside the server with all of its rights. Whoever can
          publish a release in the repository can run code on your boat once you
          install or update from it. Only side-load from repositories you trust.
        </Alert>
        {status && !status.available && (
          <p>Enable security on the server to use side-loading.</p>
        )}
        {status?.available && (
          <Form
            onSubmit={(e) => {
              e.preventDefault()
              install()
            }}
          >
            <Form.Check
              type="switch"
              id="sideload-enabled"
              label="Enable side-loading"
              checked={status.enabled}
              disabled={busy}
              onChange={(e) => setEnabled(e.target.checked)}
              className="mb-3"
            />
            {status.enabled && (
              <>
                <Form.Label htmlFor="sideload-repo">
                  Repository (owner/repo)
                </Form.Label>
                <div className="d-flex gap-2">
                  <Form.Control
                    id="sideload-repo"
                    value={repo}
                    autoComplete="off"
                    onChange={(e) => setRepo(e.target.value)}
                  />
                  <Button type="submit" disabled={busy || !repo.trim()}>
                    {busy ? 'Working…' : 'Install'}
                  </Button>
                </div>
              </>
            )}
          </Form>
        )}
        {error && (
          <Alert variant="danger" className="mt-3 mb-0">
            {error}
          </Alert>
        )}
      </Modal.Body>
    </Modal>
  )
}

export default SideloadModal
