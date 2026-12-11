import { expect } from 'chai'
import DeltaEditor from '../src/deltaeditor'

// A loaded file may keep a path's entry in any update of any delta for the
// context; the editor reads, changes and removes it where it is.
const twoUpdates = () => {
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
  return editor
}

describe('DeltaEditor metadata in any update', () => {
  it('finds a path whose metadata a loaded delta keeps in a later update', () => {
    const editor = twoUpdates()
    expect(editor.getMeta('vessels.self', 'a.second')).to.deep.equal({
      timeout: 120
    })
    expect(editor.getMeta('vessels.self', 'a.first')).to.deep.equal({
      units: 'm'
    })
    expect(editor.getMeta('vessels.self', 'a.missing')).to.equal(undefined)
    expect(new DeltaEditor().getMeta('vessels.self', 'a.first')).to.equal(null)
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

  it('changes an entry where it is, without adding a copy', () => {
    const editor = twoUpdates()
    editor.setMeta('vessels.self', 'a.second', { timeout: 300 })
    expect(editor.deltas[0].updates[0].meta).to.have.lengthOf(1)
    expect(editor.deltas[0].updates[1].meta).to.deep.equal([
      { path: 'a.second', value: { timeout: 300 } }
    ])
  })

  it('removes an entry from its own update and keeps the other updates', () => {
    const editor = twoUpdates()
    editor.removeMeta('vessels.self', 'a.second')
    expect(editor.getMeta('vessels.self', 'a.second')).to.equal(undefined)
    expect(editor.deltas).to.deep.equal([
      {
        context: 'vessels.self',
        updates: [{ meta: [{ path: 'a.first', value: { units: 'm' } }] }]
      }
    ])

    editor.removeMeta('vessels.self', 'a.first')
    expect(editor.deltas).to.deep.equal([])
  })

  it('removes a value from its own update and keeps the other updates', () => {
    const editor = new DeltaEditor()
    editor.deltas = [
      {
        context: 'vessels.self',
        updates: [
          { values: [{ path: 'b.first', value: 1 }] },
          { values: [{ path: 'b.second', value: 2 }] }
        ]
      }
    ]
    editor.removeValue('vessels.self', 'b.second')
    expect(editor.getValue('vessels.self', 'b.second')).to.equal(undefined)
    expect(editor.getValue('vessels.self', 'b.first')).to.equal(1)
    expect(editor.deltas[0].updates).to.have.lengthOf(1)
  })
})
