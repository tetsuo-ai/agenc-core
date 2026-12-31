import { describe, expect, test } from 'vitest'
import { z } from 'zod/v4'

import { semanticBoolean } from '../../src/utils/semanticBoolean.js'
import { semanticNumber } from '../../src/utils/semanticNumber.js'

describe('semanticNumber', () => {
  const schema = semanticNumber()

  test.each([
    ['0', 0],
    ['30', 30],
    ['-5', -5],
    ['3.14', 3.14],
    ['-0.5', -0.5],
    [0, 0],
    [30, 30],
    [-5, -5],
    [3.14, 3.14],
  ])('parses %j to %j', (raw, expected) => {
    expect(schema.parse(raw)).toBe(expected)
  })

  test.each([
    '',
    ' 30',
    '30 ',
    '+5',
    '1e3',
    '.5',
    '3.',
    'NaN',
    'Infinity',
    '9'.repeat(400),
    null,
    undefined,
    true,
    {},
  ])('rejects %j', raw => {
    expect(schema.safeParse(raw).success).toBe(false)
  })

  test('supports inner .optional()', () => {
    const optionalSchema = semanticNumber(z.number().optional())
    expect(optionalSchema.parse(undefined)).toBeUndefined()
    expect(optionalSchema.parse('42')).toBe(42)
    expect(optionalSchema.parse(42)).toBe(42)
    expect(optionalSchema.safeParse('').success).toBe(false)
    expect(optionalSchema.safeParse(null).success).toBe(false)
  })

  test('supports inner .default()', () => {
    const defaultSchema = semanticNumber(z.number().default(0))
    expect(defaultSchema.parse(undefined)).toBe(0)
    expect(defaultSchema.parse('7')).toBe(7)
    expect(defaultSchema.parse(7)).toBe(7)
    expect(defaultSchema.safeParse(null).success).toBe(false)
  })

  test('preserves inner refinements', () => {
    const positiveInt = semanticNumber(z.number().int().min(1))
    expect(positiveInt.parse('5')).toBe(5)
    expect(positiveInt.safeParse('3.14').success).toBe(false)
    expect(positiveInt.safeParse('0').success).toBe(false)
  })
})

describe('semanticBoolean', () => {
  const schema = semanticBoolean()

  test.each([
    [true, true],
    [false, false],
    ['true', true],
    ['false', false],
  ])('parses %j to %j', (raw, expected) => {
    expect(schema.parse(raw)).toBe(expected)
  })

  test.each([
    'TRUE',
    'FALSE',
    'True',
    'False',
    '1',
    '0',
    'yes',
    'no',
    ' true ',
    '',
    1,
    0,
    null,
    undefined,
  ])('rejects %j', raw => {
    expect(schema.safeParse(raw).success).toBe(false)
  })

  test('supports inner .optional()', () => {
    const optionalSchema = semanticBoolean(z.boolean().optional())
    expect(optionalSchema.parse(undefined)).toBeUndefined()
    expect(optionalSchema.parse('true')).toBe(true)
    expect(optionalSchema.parse('false')).toBe(false)
    expect(optionalSchema.safeParse('1').success).toBe(false)
    expect(optionalSchema.safeParse(null).success).toBe(false)
  })

  test('supports inner .default()', () => {
    const defaultSchema = semanticBoolean(z.boolean().default(false))
    expect(defaultSchema.parse(undefined)).toBe(false)
    expect(defaultSchema.parse('true')).toBe(true)
    expect(defaultSchema.parse('false')).toBe(false)
    expect(defaultSchema.safeParse(null).success).toBe(false)
  })
})

describe('semantic coercion JSON Schema', () => {
  test('reports number and boolean types', () => {
    expect(z.toJSONSchema(semanticNumber())).toMatchObject({ type: 'number' })
    expect(z.toJSONSchema(semanticBoolean())).toMatchObject({ type: 'boolean' })

    const objectSchema = z.toJSONSchema(
      z.object({
        count: semanticNumber(),
        optCount: semanticNumber(z.number().optional()),
        defCount: semanticNumber(z.number().default(0)),
        flag: semanticBoolean(),
        optFlag: semanticBoolean(z.boolean().optional()),
        defFlag: semanticBoolean(z.boolean().default(false)),
      }),
    )

    expect(objectSchema).toMatchObject({
      type: 'object',
      properties: {
        count: { type: 'number' },
        optCount: { type: 'number' },
        defCount: { type: 'number', default: 0 },
        flag: { type: 'boolean' },
        optFlag: { type: 'boolean' },
        defFlag: { type: 'boolean', default: false },
      },
    })
    expect(objectSchema.required).toEqual(['count', 'defCount', 'flag', 'defFlag'])
  })
})
