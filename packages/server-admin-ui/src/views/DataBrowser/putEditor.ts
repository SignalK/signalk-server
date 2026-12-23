import type { MetaData } from '../../store'

export interface PutChoice {
  value: string | number
  label: string
}

export type PutEditor =
  | { kind: 'choice'; choices: PutChoice[] }
  | { kind: 'boolean' }
  | { kind: 'number' }
  | { kind: 'string' }

/** `meta.enum` entries are names, or `{ id, name }` where the id is sent. */
function choicesOf(list: unknown): PutChoice[] | undefined {
  if (!Array.isArray(list)) return undefined
  const choices: PutChoice[] = []
  for (const entry of list) {
    if (typeof entry === 'string') {
      choices.push({ value: entry, label: entry })
    } else if (entry !== null && typeof entry === 'object') {
      const { id, name } = entry as { id?: unknown; name?: unknown }
      if (typeof id === 'string' || typeof id === 'number') {
        choices.push({
          value: id,
          label: typeof name === 'string' ? name : String(id)
        })
      }
    }
  }
  return choices.length > 0 ? choices : undefined
}

/**
 * How a new value is entered for a path: its listed values when it has
 * them, otherwise an input for the type of its current value. Objects,
 * arrays and a `null` value without a list get none.
 */
export function putEditorFor(
  meta: MetaData | null,
  value: unknown
): PutEditor | null {
  const choices = choicesOf(meta?.enum)
  if (choices) return { kind: 'choice', choices }
  switch (typeof value) {
    case 'boolean':
      return { kind: 'boolean' }
    case 'number':
      return { kind: 'number' }
    case 'string':
      return { kind: 'string' }
    default:
      return null
  }
}
