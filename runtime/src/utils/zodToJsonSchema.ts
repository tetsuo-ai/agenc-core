/**
 * Converts Zod v4 schemas to JSON Schema using native toJSONSchema.
 */

import { toJSONSchema, type ZodTypeAny } from 'zod/v4'

export type JsonSchema7Type = Record<string, unknown>

// Keywords that hold data, and keywords that hold schemas by name.
const DATA_KEYWORDS = new Set(['const', 'default', 'enum', 'examples', 'required'])
const NAMED_SCHEMA_KEYWORDS = new Set(['$defs', 'patternProperties', 'properties'])

/**
 * Keeps the form that providers were sent since Zod 4.0. They cache a request
 * by its bytes and some of them read only a part of JSON Schema, so a
 * description comes first, and alternatives are an `anyOf` instead of a
 * `oneOf` or a list of types.
 */
function withStableForm(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withStableForm)
  if (typeof schema !== 'object' || schema === null) return schema
  const { description, ...keywords } = schema as JsonSchema7Type
  const result: JsonSchema7Type = description === undefined ? {} : { description }
  for (const [keyword, value] of Object.entries(keywords)) {
    if (DATA_KEYWORDS.has(keyword)) {
      result[keyword] = value
    } else if (NAMED_SCHEMA_KEYWORDS.has(keyword)) {
      result[keyword] = Object.fromEntries(
        Object.entries(value as JsonSchema7Type).map(([name, named]) => [name, withStableForm(named)]),
      )
    } else if (keyword === 'type' && Array.isArray(value)) {
      result.anyOf = value.map(type => ({ type }))
    } else {
      result[keyword === 'oneOf' ? 'anyOf' : keyword] = withStableForm(value)
    }
  }
  return result
}

/**
 * Converts a Zod v4 schema to JSON Schema format.
 */
export function zodToJsonSchema(schema: ZodTypeAny): JsonSchema7Type {
  const { $schema, ...keywords } = toJSONSchema(schema)
  return { $schema, ...(withStableForm(keywords) as JsonSchema7Type) }
}
