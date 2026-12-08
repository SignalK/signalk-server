import { expect } from 'chai'
import DeltaEditor from '../src/deltaeditor'

describe('DeltaEditor getMeta', () => {
  it('finds a path whose metadata a loaded delta keeps in a later update', () => {
    const editor = new DeltaEditor()
    editor.deltas = [
      {
        context: 'vessels.self',
        updates: [
          { meta: [{ path: 'a.first', value: { units: 'm' } }] },
          { meta: [{ path: 'a.second', value: { timeout: 120 } }] }
        ]
      }
    ]

    expect(editor.getMeta('vessels.self', 'a.second')).to.deep.equal({
      timeout: 120
    })
    expect(editor.getMeta('vessels.self', 'a.first')).to.deep.equal({
      units: 'm'
    })
    expect(editor.getMeta('vessels.self', 'a.missing')).to.equal(undefined)
  })

  it('finds a path in a later delta for the same context', () => {
    const editor = new DeltaEditor()
    editor.deltas = [
      { context: 'vessels.self', updates: [{ values: [] }] },
      {
        context: 'vessels.self',
        updates: [{ meta: [{ path: 'a.third', value: { zones: [] } }] }]
      }
    ]

    expect(editor.getMeta('vessels.self', 'a.third')).to.deep.equal({
      zones: []
    })
  })
})
