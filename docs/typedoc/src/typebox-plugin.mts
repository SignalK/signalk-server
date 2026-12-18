import { createRequire } from 'node:module'
import ts from 'typescript'
import {
  Application,
  type Context,
  type DeclarationReflection,
  type ProjectReflection,
  type SomeType,
  Comment,
  CommentTag,
  Converter,
  ParameterType,
  ReferenceType,
  ReflectionKind,
  ReflectionType
} from 'typedoc'

interface JsonSchema {
  $id?: string
  $ref?: string
  description?: string
  units?: string
  minimum?: number
  maximum?: number
  default?: unknown
  examples?: unknown[]
  properties?: Record<string, JsonSchema>
  patternProperties?: Record<string, JsonSchema>
  items?: JsonSchema
  anyOf?: JsonSchema[]
  oneOf?: JsonSchema[]
  allOf?: JsonSchema[]
}

interface ExpandedAlias {
  reflection: DeclarationReflection
  type: SomeType
  schema: JsonSchema | undefined
}

type SchemaLinks = Map<string, DeclarationReflection>

const SCHEMA_MODULE_OPTION = 'typeboxSchemaModule'

export function load(app: Application): void {
  app.options.addDeclaration({
    name: SCHEMA_MODULE_OPTION,
    help: 'Built module that exports the TypeBox schemas behind the Static<typeof XSchema> types',
    type: ParameterType.Path
  })

  // With entryPointStrategy "packages" each package converts with its own
  // options, so the root option is read once, after the root bootstrap
  let schemaModule = ''
  app.on(Application.EVENT_BOOTSTRAP_END, () => {
    schemaModule ||= app.options.getValue(SCHEMA_MODULE_OPTION) as string
  })

  const aliases: ExpandedAlias[] = []
  const schemaConstants: DeclarationReflection[] = []
  let schemas: Record<string, JsonSchema> | undefined
  const schemaNamed = (name: string): JsonSchema | undefined => {
    schemas ??= createRequire(import.meta.url)(schemaModule) as Record<
      string,
      JsonSchema
    >
    return schemas[name]
  }

  app.converter.on(
    Converter.EVENT_CREATE_DECLARATION,
    (context: Context, reflection: DeclarationReflection) => {
      const declaration =
        context.getSymbolFromReflection(reflection)?.declarations?.[0]
      if (!declaration) {
        return
      }
      if (
        reflection.kindOf(ReflectionKind.Variable) &&
        isSchemaConstant(declaration)
      ) {
        schemaConstants.push(reflection)
        return
      }
      if (
        !reflection.kindOf(ReflectionKind.TypeAlias) ||
        !ts.isTypeAliasDeclaration(declaration)
      ) {
        return
      }
      const schemaName = staticSchemaName(declaration)
      if (schemaName === undefined) {
        return
      }
      aliases.push({
        reflection,
        // TypeDoc sets reflection.type after this event, so the expanded type
        // is assigned once conversion is done
        type: convertWithoutStaticAlias(context, reflection, declaration),
        schema: schemaNamed(schemaName)
      })
    }
  )

  app.converter.on(Converter.EVENT_RESOLVE_BEGIN, (context: Context) => {
    const links: SchemaLinks = new Map()
    for (const { reflection, schema } of aliases) {
      if (schema?.$id !== undefined) {
        links.set(schema.$id, reflection)
      }
    }
    const byId = new Map<string, JsonSchema>()
    for (const schema of Object.values(schemas ?? {})) {
      if (schema.$id !== undefined) {
        byId.set(schema.$id, schema)
      }
    }
    // Type.Ref leaves only $ref where the referenced schema would be; the
    // options given at the reference, such as its description, still apply
    const resolve = (schema: JsonSchema): JsonSchema => {
      const target =
        schema.$ref === undefined ? undefined : byId.get(schema.$ref)
      if (!target) {
        return schema
      }
      const { $ref: _ref, ...site } = schema
      return { ...target, ...site }
    }
    for (const { reflection, type, schema } of aliases) {
      reflection.type = type
      if (schema) {
        reflection.type = describeType(type, schema, {
          alias: reflection,
          links,
          project: context.project,
          resolve
        })
        describeAlias(reflection, schema)
      }
    }
    for (const reflection of schemaConstants) {
      context.project.removeReflection(reflection)
    }
  })
}

function isSchemaConstant(declaration: ts.Declaration): boolean {
  if (!ts.isVariableDeclaration(declaration) || !declaration.initializer) {
    return false
  }
  const init = declaration.initializer
  return (
    ts.isCallExpression(init) &&
    ts.isPropertyAccessExpression(init.expression) &&
    init.expression.expression.getText() === 'Type'
  )
}

function staticSchemaName(
  declaration: ts.TypeAliasDeclaration
): string | undefined {
  const type = declaration.type
  if (!ts.isTypeReferenceNode(type) || type.typeName.getText() !== 'Static') {
    return undefined
  }
  const query = type.typeArguments?.[0]
  return query && ts.isTypeQueryNode(query)
    ? query.exprName.getText()
    : undefined
}

// The resolved type of Static<typeof X> keeps Static as its alias, so TypeDoc
// would print Static<typeof X> again instead of the fields.
function convertWithoutStaticAlias(
  context: Context,
  reflection: DeclarationReflection,
  declaration: ts.TypeAliasDeclaration
): SomeType {
  const type = context.checker.getTypeAtLocation(declaration) as {
    aliasSymbol?: ts.Symbol
    aliasTypeArguments?: readonly ts.Type[]
  } & ts.Type
  const { aliasSymbol, aliasTypeArguments } = type
  type.aliasSymbol = undefined
  type.aliasTypeArguments = undefined
  try {
    return context.converter.convertType(context.withScope(reflection), type)
  } finally {
    type.aliasSymbol = aliasSymbol
    type.aliasTypeArguments = aliasTypeArguments
  }
}

function describeAlias(
  reflection: DeclarationReflection,
  schema: JsonSchema
): void {
  const comment = schemaComment(schema)
  if (!comment) {
    return
  }
  if (!reflection.comment) {
    reflection.comment = comment
  } else if (reflection.comment.summary.length === 0) {
    const own = reflection.comment
    own.summary = comment.summary
    own.blockTags.push(
      ...comment.blockTags.filter((tag) => !own.getTag(tag.tag))
    )
  }
}

interface Documenter {
  alias: DeclarationReflection
  links: SchemaLinks
  project: ProjectReflection
  resolve: (schema: JsonSchema) => JsonSchema
}

// Walks a converted type alongside its schema. A part whose schema has a
// documented type of its own links to that type rather than repeating its
// fields inline.
function describeType(
  type: SomeType,
  reference: JsonSchema,
  documenter: Documenter
): SomeType {
  const schema = documenter.resolve(reference)
  if (type instanceof ReflectionType) {
    return describeObject(type, schema, documenter)
  }
  if (type.type === 'union' || type.type === 'intersection') {
    type.types = type.types.map((member) =>
      describeType(member, schema, documenter)
    )
  } else if (type.type === 'array') {
    type.elementType = describeType(
      type.elementType,
      schema.items ?? schema,
      documenter
    )
  }
  return type
}

function describeObject(
  type: ReflectionType,
  schema: JsonSchema,
  documenter: Documenter
): SomeType {
  const children = type.declaration.children ?? []
  const names = children.map((child) => child.name)
  const objects = objectSchemas(schema, documenter.resolve).sort(
    (a, b) => matching(b, names) - matching(a, names)
  )
  const whole = objects.filter((object) => sameMembers(object, names))
  // Field names alone cannot tell apart branches such as {kind: 'a'} and
  // {kind: 'b'}; a wrong description is worse than none
  if (whole.length > 1) {
    return type
  }
  if (whole[0]) {
    const link = linkTo(type, whole[0], documenter)
    if (link) {
      return link
    }
  }
  for (const child of children) {
    const reference = objects.find((object) => object.properties?.[child.name])
      ?.properties?.[child.name]
    if (!reference) {
      continue
    }
    const property = documenter.resolve(reference)
    child.comment ??= schemaComment(property)
    if (child.type) {
      child.type =
        linkTo(child.type, property, documenter) ??
        describeType(child.type, property, documenter)
    }
  }
  // Type.Record keeps its value schema under patternProperties, and TypeDoc
  // its value type in the index signature
  const value = objects
    .flatMap((object) => Object.values(object.patternProperties ?? {}))
    .at(0)
  if (value) {
    for (const signature of type.declaration.indexSignatures ?? []) {
      if (signature.type) {
        signature.type =
          linkTo(signature.type, documenter.resolve(value), documenter) ??
          describeType(signature.type, value, documenter)
      }
    }
  }
  return type
}

function linkTo(
  type: SomeType,
  schema: JsonSchema,
  { alias, links, project }: Documenter
): ReferenceType | undefined {
  const target = schema.$id === undefined ? undefined : links.get(schema.$id)
  if (!target || target === alias) {
    return undefined
  }
  removeInlineDeclarations(type, project)
  return ReferenceType.createResolvedReference(target.name, target, project)
}

function removeInlineDeclarations(
  type: SomeType,
  project: ProjectReflection
): void {
  if (type instanceof ReflectionType) {
    project.removeReflection(type.declaration)
  } else if (type.type === 'union' || type.type === 'intersection') {
    for (const member of type.types) {
      removeInlineDeclarations(member, project)
    }
  } else if (type.type === 'array') {
    removeInlineDeclarations(type.elementType, project)
  }
}

// The object schemas a type can draw its fields from: unions, intersections
// and nullable wrappers keep them in their branches.
function objectSchemas(
  reference: JsonSchema,
  resolve: (schema: JsonSchema) => JsonSchema
): JsonSchema[] {
  const schema = resolve(reference)
  if (schema.properties || schema.patternProperties) {
    return [schema]
  }
  return [
    ...(schema.anyOf ?? []),
    ...(schema.oneOf ?? []),
    ...(schema.allOf ?? [])
  ].flatMap((branch) => objectSchemas(branch, resolve))
}

function matching(schema: JsonSchema, names: string[]): number {
  return names.filter((name) => schema.properties?.[name]).length
}

function sameMembers(schema: JsonSchema, names: string[]): boolean {
  const properties = Object.keys(schema.properties ?? {})
  return (
    properties.length === names.length &&
    names.every((name) => properties.includes(name))
  )
}

function schemaComment(schema: JsonSchema): Comment | undefined {
  const text: string[] = []
  if (schema.description) {
    text.push(
      /[.!?]$/.test(schema.description)
        ? schema.description
        : `${schema.description}.`
    )
  }
  if (schema.units) {
    text.push(`Units: \`${schema.units}\`.`)
  }
  const limits: string[] = []
  if (schema.minimum !== undefined) {
    limits.push(`minimum ${schema.minimum}`)
  }
  if (schema.maximum !== undefined) {
    limits.push(`maximum ${schema.maximum}`)
  }
  if (limits.length > 0) {
    text.push(`Range: ${limits.join(', ')}.`)
  }
  const tags: CommentTag[] = []
  if (schema.default !== undefined) {
    tags.push(
      new CommentTag('@defaultValue', [
        { kind: 'code', text: '`' + JSON.stringify(schema.default) + '`' }
      ])
    )
  }
  if (schema.examples?.length) {
    tags.push(
      new CommentTag('@example', [
        {
          kind: 'code',
          text:
            '```json\n' + JSON.stringify(schema.examples[0], null, 2) + '\n```'
        }
      ])
    )
  }
  if (text.length === 0 && tags.length === 0) {
    return undefined
  }
  return new Comment(
    text.length > 0 ? [{ kind: 'text', text: text.join(' ') }] : [],
    tags
  )
}
