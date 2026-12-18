import { expect } from 'chai'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'

interface JsonType {
  type: string
  name?: string
  target?: number
  types?: JsonType[]
  elementType?: JsonType
  declaration?: JsonReflection
}

interface JsonReflection {
  id: number
  name: string
  kind: number
  type?: JsonType
  comment?: {
    summary: { text: string }[]
    blockTags?: { tag: string; content: { text: string }[] }[]
  }
  children?: JsonReflection[]
  indexSignatures?: JsonReflection[]
}

const FIXTURE = path.join(__dirname, 'typedoc-typebox')
const BIN = path.join(__dirname, '..', 'node_modules')
const TSC = path.join(BIN, 'typescript', 'bin', 'tsc')
const TYPEDOC = path.join(BIN, 'typedoc', 'bin', 'typedoc')
const summary = (reflection?: JsonReflection) =>
  reflection?.comment?.summary.map((part) => part.text).join('') ?? ''

// the value inside a tag, without the Markdown code fence around it
const tagValue = (content: { text: string }[]) =>
  content
    .map((part) => part.text)
    .join('')
    .replace(/```\w*|`/g, '')
    .trim()

const member = (type: JsonType | undefined, name: string) =>
  type?.declaration?.children?.find((child) => child.name === name)

describe('TypeDoc TypeBox plugin', function () {
  let project: { children: JsonReflection[] }
  const top = (name: string) =>
    project.children.find((child) => child.name === name)

  before(function () {
    const out = mkdtempSync(path.join(tmpdir(), 'typedoc-typebox-'))
    try {
      // the plugin reads the built schemas, as it reads the built server-api
      execFileSync(process.execPath, [TSC, '--build', '--force', FIXTURE], {
        stdio: 'pipe'
      })
      execFileSync(
        process.execPath,
        [
          TYPEDOC,
          '--options',
          path.join(FIXTURE, 'typedoc.json'),
          '--json',
          path.join(out, 'project.json')
        ],
        { stdio: 'pipe' }
      )
      project = JSON.parse(readFileSync(path.join(out, 'project.json'), 'utf8'))
    } finally {
      rmSync(out, { recursive: true, force: true })
    }
  })

  it('shows the fields of a Static type instead of Static<typeof X>', function () {
    const point = top('Point')
    expect(point?.type?.type).to.equal('reflection')
    expect(member(point?.type, 'latitude')?.type?.name).to.equal('number')
  })

  it('takes the alias and property descriptions from the schema', function () {
    const point = top('Point')
    expect(summary(point)).to.equal('A position.')
    expect(summary(member(point?.type, 'latitude'))).to.equal(
      'Latitude. Units: `deg`. Range: minimum -90, maximum 90.'
    )
  })

  it('keeps a comment written on the alias', function () {
    expect(summary(top('Leg'))).to.equal(
      'Kept as written: the schema description fills only an empty comment.'
    )
  })

  it('adds default and example tags with their values', function () {
    const tags = member(top('Leg')?.type, 'speed')?.comment?.blockTags ?? []
    const values = tags.map((tag) => [tag.tag, tagValue(tag.content)])
    expect(values).to.deep.equal([
      ['@defaultValue', '3'],
      ['@example', '2.5']
    ])
  })

  it('links a nested schema to its documented type', function () {
    const from = member(top('Leg')?.type, 'from')
    expect(summary(from)).to.equal(
      'Where the leg starts, or null when unknown.'
    )
    const types = from?.type?.types ?? []
    const point = types.find((type) => type.type === 'reference')
    expect(point?.name).to.equal('Point')
    expect(point?.target).to.equal(top('Point')?.id)
  })

  it('describes fields of inline schemas without a type of their own', function () {
    const via = member(top('Leg')?.type, 'via')
    expect(summary(member(via?.type?.elementType, 'name'))).to.equal(
      'Mark name.'
    )
  })

  it('describes and links the parts of an intersection', function () {
    const start = top('Start')
    expect(summary(start)).to.equal('Where to go.')
    const [choice, extra] = start?.type?.types ?? []
    expect(choice?.types?.map((type) => type.name)).to.deep.equal([
      'Point',
      'RouteRef'
    ])
    expect(summary(member(extra, 'arrivalCircle'))).to.equal(
      'Arrival radius. Units: `m`.'
    )
  })

  it('links a field declared with Type.Ref and keeps its own description', function () {
    const control = member(top('Reading')?.type, 'control')
    expect(summary(control)).to.equal('Control point.')
    expect(control?.type?.type).to.equal('reference')
    expect(control?.type?.target).to.equal(top('Point')?.id)
  })

  it('leaves union branches alone when field names cannot tell them apart', function () {
    const reading = member(top('Reading')?.type, 'reading')
    expect(reading?.type?.types?.map((type) => type.type)).to.deep.equal([
      'reflection',
      'reflection'
    ])
  })

  it('links the value type of a record', function () {
    const [signature] = top('Fleet')?.type?.declaration?.indexSignatures ?? []
    expect(signature?.type?.type).to.equal('reference')
    expect(signature?.type?.target).to.equal(top('Point')?.id)
  })

  it('keeps a tag written on the alias over the schema one', function () {
    const speed = top('CruiseSpeed')
    expect(summary(speed)).to.equal('Cruising speed.')
    const defaults = (speed?.comment?.blockTags ?? []).filter(
      (tag) => tag.tag === '@defaultValue'
    )
    expect(defaults.map((tag) => tagValue(tag.content))).to.deep.equal(['7'])
  })

  it('leaves the schema constants out', function () {
    expect(top('PointSchema')).to.equal(undefined)
    expect(top('LegSchema')).to.equal(undefined)
  })
})
