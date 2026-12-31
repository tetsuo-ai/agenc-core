import { describe, expect, test } from 'vitest'

import { isEnvDefinedFalsy, isEnvTruthy } from '../../src/utils/envBoolean.js'

const TRUTHY_INPUTS: readonly (string | boolean)[] = [
  '1',
  'true',
  'yes',
  'on',
  'TRUE',
  'True',
  'YES',
  'Yes',
  'ON',
  'On',
  ' 1 ',
  '\ttrue\n',
  '  YES  ',
  ' on\r\n',
  true,
]

const NON_TRUTHY_INPUTS: readonly (string | boolean | undefined)[] = [
  '0',
  'false',
  'no',
  'off',
  '',
  '   ',
  '2',
  'enabled',
  'true1',
  undefined,
  false,
]

const DEFINED_FALSY_INPUTS: readonly (string | boolean)[] = [
  '0',
  'false',
  'no',
  'off',
  'FALSE',
  'False',
  'NO',
  'No',
  'OFF',
  'Off',
  ' 0 ',
  '\tfalse\n',
  '  NO  ',
  ' off ',
  false,
]

const NON_DEFINED_FALSY_INPUTS: readonly (string | boolean | undefined)[] = [
  undefined,
  '',
  '   ',
  true,
  '1',
  'true',
  'yes',
  'on',
  '2',
  'disabled',
  'false0',
]

const ALL_TESTED_INPUTS: readonly (string | boolean | undefined)[] = [
  ...new Set([
    ...TRUTHY_INPUTS,
    ...NON_TRUTHY_INPUTS,
    ...DEFINED_FALSY_INPUTS,
    ...NON_DEFINED_FALSY_INPUTS,
  ]),
]

describe('isEnvTruthy', () => {
  test.each(TRUTHY_INPUTS)('returns true for %j', value => {
    expect(isEnvTruthy(value)).toBe(true)
  })

  test.each(NON_TRUTHY_INPUTS)('returns false for %j', value => {
    expect(isEnvTruthy(value)).toBe(false)
  })
})

describe('isEnvDefinedFalsy', () => {
  test.each(DEFINED_FALSY_INPUTS)('returns true for %j', value => {
    expect(isEnvDefinedFalsy(value)).toBe(true)
  })

  test.each(NON_DEFINED_FALSY_INPUTS)('returns false for %j', value => {
    expect(isEnvDefinedFalsy(value)).toBe(false)
  })
})

describe('envBoolean mutual exclusion', () => {
  test.each(ALL_TESTED_INPUTS)(
    'never classifies %j as both truthy and defined-falsy',
    value => {
      expect(isEnvTruthy(value) && isEnvDefinedFalsy(value)).toBe(false)
    },
  )
})
