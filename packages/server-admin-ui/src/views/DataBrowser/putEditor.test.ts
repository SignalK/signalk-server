import { describe, it, expect } from 'vitest'
import { putEditorFor } from './putEditor'

describe('putEditorFor', () => {
  it('offers the listed names of a path', () => {
    expect(putEditorFor({ enum: ['siren', 'chime'] }, 'siren')).toEqual({
      kind: 'choice',
      choices: [
        { value: 'siren', label: 'siren' },
        { value: 'chime', label: 'chime' }
      ]
    })
  })

  it('sends the id and shows the name of an { id, name } entry', () => {
    expect(
      putEditorFor({ enum: [{ id: 3, name: 'Doorbell' }, { id: 'x' }] }, 3)
    ).toEqual({
      kind: 'choice',
      choices: [
        { value: 3, label: 'Doorbell' },
        { value: 'x', label: 'x' }
      ]
    })
  })

  it('prefers the list to the type of the current value', () => {
    expect(putEditorFor({ enum: ['on', 'off'] }, null)?.kind).toBe('choice')
  })

  it('skips entries it cannot send', () => {
    expect(
      putEditorFor({ enum: [null, 1, { name: 'no id' }, 'ok'] }, 'ok')
    ).toEqual({ kind: 'choice', choices: [{ value: 'ok', label: 'ok' }] })
  })

  it('falls back to the type of the value without a usable list', () => {
    expect(putEditorFor({ enum: [] }, true)).toEqual({ kind: 'boolean' })
    expect(putEditorFor(null, 0.5)).toEqual({ kind: 'number' })
    expect(putEditorFor({}, 'auto')).toEqual({ kind: 'string' })
  })

  it('offers no editor for objects, arrays and null', () => {
    expect(putEditorFor({}, { latitude: 1, longitude: 2 })).toBeNull()
    expect(putEditorFor({}, [1, 2])).toBeNull()
    expect(putEditorFor({}, null)).toBeNull()
  })
})
