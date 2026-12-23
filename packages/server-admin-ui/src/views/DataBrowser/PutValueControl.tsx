import React, { useLayoutEffect, useRef, useState } from 'react'
import Button from 'react-bootstrap/Button'
import Form from 'react-bootstrap/Form'
import { useLoginStatus } from '../../store'
import type { MetaData } from '../../store'
import { putEditorFor, type PutEditor } from './putEditor'
import { putValue, type PutOutcome } from './putValue'

export interface DisplayedNumber {
  value: number
  unit: string
  toSI: (value: number) => number | null
}

interface PutValueControlProps {
  context: string
  path: string
  value: unknown
  meta: MetaData | null
  units: string
  displayed?: DisplayedNumber
}

const WRITE_LEVELS: ReadonlySet<unknown> = new Set(['readwrite', 'admin'])
// A converted value carries float noise such as 11.000000000000057.
const CONVERTED_PRECISION = 10
const SMALL_FONT_SIZE = '0.85em'
const ITEM_GAP = '4px'
const EDITOR_MIN_WIDTH = '8em'
const PENCIL_OPACITY = 0.4

function isNotificationPath(path: string): boolean {
  return path === 'notifications' || path.startsWith('notifications.')
}

function choiceKey(value: unknown): string {
  return `${typeof value}:${String(value)}`
}

function toFiniteSI(unit: DisplayedNumber, shown: number): number | undefined {
  const si = unit.toSI(shown)
  return typeof si === 'number' && Number.isFinite(si) ? si : undefined
}

function initialDraft(
  editor: PutEditor,
  value: unknown,
  entryUnit: DisplayedNumber | undefined
): string {
  switch (editor.kind) {
    case 'choice':
      return editor.choices.some((c) => c.value === value)
        ? choiceKey(value)
        : ''
    case 'boolean':
      return String(value === true)
    case 'number':
      return entryUnit
        ? String(Number(entryUnit.value.toPrecision(CONVERTED_PRECISION)))
        : String(value)
    case 'string':
      return typeof value === 'string' ? value : ''
  }
}

function valueToSend(
  editor: PutEditor,
  draft: string,
  entryUnit: DisplayedNumber | undefined
): unknown {
  switch (editor.kind) {
    case 'choice':
      return editor.choices.find((c) => choiceKey(c.value) === draft)?.value
    case 'boolean':
      return draft === 'true'
    case 'number': {
      const entered = draft.trim() === '' ? NaN : Number(draft)
      if (!Number.isFinite(entered)) return undefined
      return entryUnit ? toFiniteSI(entryUnit, entered) : entered
    }
    case 'string':
      return draft
  }
}

function OutcomeNote({ outcome }: { outcome: PutOutcome }) {
  switch (outcome.result) {
    case 'completed':
      return (
        <span
          role="status"
          className="text-success"
          style={{ fontSize: SMALL_FONT_SIZE }}
          title="The PUT request completed"
        >
          &#10003; Done
        </span>
      )
    case 'unanswered':
      return (
        <span
          role="status"
          className="text-muted"
          style={{ fontSize: SMALL_FONT_SIZE }}
          title="The handler has not reported an outcome. The value shows here once the source reports it."
        >
          No answer yet
        </span>
      )
    case 'failed':
      return (
        <span
          role="alert"
          style={{
            color: 'var(--bs-danger, #d9534f)',
            fontSize: SMALL_FONT_SIZE
          }}
        >
          {outcome.sources ? (
            'Several handlers serve this path: choose one'
          ) : (
            <>
              Failed
              {outcome.statusCode !== undefined && ` (${outcome.statusCode})`}
              {outcome.message && `: ${outcome.message}`}
            </>
          )}
        </span>
      )
  }
}

// The value shown stays the one from the data stream, so the row shows
// what the source reports rather than what was sent.
const PutValueControl: React.FC<PutValueControlProps> = ({
  context,
  path,
  value,
  meta,
  units,
  displayed
}) => {
  const loginStatus = useLoginStatus()
  // The kind of editor the edit started with: a draft belongs to it.
  const [editingKind, setEditingKind] = useState<PutEditor['kind'] | null>(null)
  const [draft, setDraft] = useState('')
  // Fixed when editing starts: unit preferences that load later must not
  // change the unit of a number already typed.
  const [entryUnit, setEntryUnit] = useState<DisplayedNumber | undefined>()
  const [sending, setSending] = useState(false)
  const [outcome, setOutcome] = useState<PutOutcome | null>(null)
  // Known only once the server refused a PUT that named no handler.
  const [handlerSources, setHandlerSources] = useState<string[]>([])
  const [handlerSource, setHandlerSource] = useState('')
  const rootRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLInputElement & HTMLSelectElement>(null)
  const handlerRef = useRef<HTMLSelectElement>(null)
  const pencilRef = useRef<HTMLButtonElement>(null)
  const returnFocus = useRef(false)
  // A second Enter can arrive before the render that disables the editor.
  const inFlight = useRef(false)

  // An empty login status is still loading, so it grants nothing yet.
  const canWrite =
    loginStatus.authenticationRequired === false ||
    (loginStatus.status === 'loggedIn' &&
      WRITE_LEVELS.has(loginStatus.userLevel))
  const editor =
    context === 'self' &&
    meta?.supportsPut === true &&
    !isNotificationPath(path) &&
    canWrite
      ? putEditorFor(meta, value)
      : null
  const editing = editor !== null && editingKind === editor.kind
  if (editingKind !== null && !editing) {
    // The path no longer takes the draft, so the edit ends for good
    // rather than reopening if the path changes back.
    setEditingKind(null)
  }

  // In the commit that changes the editor, so nothing sees focus between.
  useLayoutEffect(() => {
    // An answer can take a while; focus the user has since moved
    // elsewhere stays there.
    const active = document.activeElement
    const focusIsFree =
      active === null ||
      active === document.body ||
      rootRef.current?.contains(active) === true
    if (editing && !sending) {
      // A handler list that just appeared is what the user acts on next.
      const handler = handlerRef.current
      if (focusIsFree) {
        if (handler && handler.value === '') handler.focus()
        else inputRef.current?.focus()
      }
    } else if (!editing && returnFocus.current) {
      returnFocus.current = false
      if (focusIsFree) pencilRef.current?.focus()
    }
  }, [editing, sending])

  if (!editor) return null

  const toSend = valueToSend(editor, draft, entryUnit)
  const canSend =
    toSend !== undefined &&
    (handlerSources.length === 0 || handlerSource !== '')

  const close = () => {
    returnFocus.current = true
    setEditingKind(null)
  }

  const startEditing = () => {
    // A number is entered in the unit it is shown in, when there is a
    // way back from that unit to SI.
    const unit =
      editor.kind === 'number' &&
      displayed !== undefined &&
      toFiniteSI(displayed, displayed.value) !== undefined
        ? displayed
        : undefined
    setEntryUnit(unit)
    setDraft(initialDraft(editor, value, unit))
    setOutcome(null)
    setHandlerSources([])
    setHandlerSource('')
    setEditingKind(editor.kind)
  }

  const send = async () => {
    if (!canSend || inFlight.current) return
    inFlight.current = true
    setSending(true)
    const result = await putValue(path, toSend, handlerSource || undefined)
    inFlight.current = false
    setSending(false)
    setOutcome(result)
    if (result.result !== 'failed') {
      close()
    } else if (result.sources) {
      setHandlerSources(result.sources)
    }
  }

  const handleEnter = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      // The Data Browser sits in a form that Enter would submit.
      e.preventDefault()
      void send()
    }
  }

  const handleEscape = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape' && !sending) {
      setOutcome(null)
      close()
    }
  }

  if (!editing) {
    return (
      <span
        ref={rootRef}
        style={{
          marginLeft: ITEM_GAP,
          display: 'inline-flex',
          alignItems: 'center',
          gap: ITEM_GAP
        }}
      >
        <button
          ref={pencilRef}
          type="button"
          onClick={startEditing}
          title={`Set a new value (PUT ${path})`}
          aria-label={`Set value of ${path}`}
          style={{
            cursor: 'pointer',
            opacity: PENCIL_OPACITY,
            fontSize: SMALL_FONT_SIZE,
            lineHeight: 1,
            background: 'none',
            border: 'none',
            padding: 0,
            color: 'inherit'
          }}
        >
          &#9998;
        </button>
        {outcome && <OutcomeNote outcome={outcome} />}
      </span>
    )
  }

  const unitLabel = editor.kind === 'number' ? (entryUnit?.unit ?? units) : ''
  const inputLabel = unitLabel
    ? `New value for ${path} in ${unitLabel}`
    : `New value for ${path}`
  let input: React.ReactNode
  switch (editor.kind) {
    case 'choice':
      input = (
        <Form.Select
          ref={inputRef}
          size="sm"
          aria-label={inputLabel}
          value={draft}
          disabled={sending}
          onChange={(e) => setDraft(e.target.value)}
          style={{ width: 'auto', minWidth: EDITOR_MIN_WIDTH }}
        >
          {!editor.choices.some((c) => choiceKey(c.value) === draft) && (
            <option value={draft} disabled>
              Choose a value
            </option>
          )}
          {editor.choices.map((choice) => (
            <option
              key={choiceKey(choice.value)}
              value={choiceKey(choice.value)}
            >
              {choice.label}
            </option>
          ))}
        </Form.Select>
      )
      break
    case 'boolean':
      input = (
        <Form.Select
          ref={inputRef}
          size="sm"
          aria-label={inputLabel}
          value={draft}
          disabled={sending}
          onChange={(e) => setDraft(e.target.value)}
          style={{ width: 'auto' }}
        >
          <option value="true">true</option>
          <option value="false">false</option>
        </Form.Select>
      )
      break
    case 'number':
    case 'string':
      input = (
        <Form.Control
          ref={inputRef}
          size="sm"
          type={editor.kind === 'number' ? 'number' : 'text'}
          step={editor.kind === 'number' ? 'any' : undefined}
          aria-label={inputLabel}
          value={draft}
          disabled={sending}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleEnter}
          style={{ width: EDITOR_MIN_WIDTH }}
        />
      )
      break
  }

  return (
    <div
      ref={rootRef as React.RefObject<HTMLDivElement>}
      onKeyDown={handleEscape}
      style={{
        marginTop: ITEM_GAP,
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: ITEM_GAP
      }}
    >
      {input}
      {unitLabel && (
        <span aria-hidden="true" style={{ fontSize: SMALL_FONT_SIZE }}>
          {unitLabel}
        </span>
      )}
      {handlerSources.length > 0 && (
        <Form.Select
          ref={handlerRef}
          size="sm"
          aria-label={`Handler for ${path}`}
          value={handlerSource}
          disabled={sending}
          onChange={(e) => setHandlerSource(e.target.value)}
          style={{ width: 'auto' }}
        >
          {handlerSource === '' && (
            <option value="" disabled>
              Choose a handler
            </option>
          )}
          {handlerSources.map((source) => (
            <option key={source} value={source}>
              {source}
            </option>
          ))}
        </Form.Select>
      )}
      <Button
        type="button"
        size="sm"
        disabled={!canSend || sending}
        onClick={() => void send()}
      >
        {sending ? 'Sending…' : 'Set'}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline-secondary"
        disabled={sending}
        onClick={() => {
          setOutcome(null)
          close()
        }}
      >
        Cancel
      </Button>
      {outcome && <OutcomeNote outcome={outcome} />}
    </div>
  )
}

export default PutValueControl
