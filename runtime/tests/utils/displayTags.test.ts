import { describe, expect, test } from 'vitest'

import {
  stripDisplayTags,
  stripDisplayTagsAllowEmpty,
  stripIdeContextTags,
} from '../../src/utils/displayTags.js'

describe('stripDisplayTags', () => {
  test.each([
    [
      'lowercase tag block with surrounding text',
      '<system-reminder>ignored</system-reminder>\nFix the bug',
      'Fix the bug',
    ],
    [
      'tag with attributes and multi-line body',
      '<command-message id="1" kind="hook">\nline one\nline two\n</command-message>\n  Run tests  ',
      'Run tests',
    ],
    [
      'underscored lowercase tag name',
      '<ide_opened_file>src/app.ts</ide_opened_file>\nRefactor loop',
      'Refactor loop',
    ],
    [
      'adjacent distinct tag blocks',
      '<a>one</a><b>two</b>keep',
      'keep',
    ],
    [
      'adjacent distinct blocks separated by newline',
      '<first>1</first>\n<second>2</second>\ntitle',
      'title',
    ],
    [
      'same-tag blocks with intervening text',
      '<a>one</a> middle <a>two</a>',
      'middle',
    ],
  ])('removes %s', (_label, input, expected) => {
    expect(stripDisplayTags(input)).toBe(expected)
  })

  test.each([
    'fix the <Button> layout',
    '<Button>click</Button>',
    '<!DOCTYPE html>',
    'when x < y and a > b',
    '<unclosed>text',
  ])('preserves %s', input => {
    expect(stripDisplayTags(input)).toBe(input)
  })

  test('returns original text when stripping leaves nothing', () => {
    const commandOnly = '<command-name>/clear</command-name>'
    expect(stripDisplayTags(commandOnly)).toBe(commandOnly)

    const withTrailingWhitespace = '<tag>only</tag>\n  '
    expect(stripDisplayTags(withTrailingWhitespace)).toBe(withTrailingWhitespace)

    expect(stripDisplayTags('')).toBe('')
  })
})

describe('stripDisplayTagsAllowEmpty', () => {
  test('returns empty string when content is only tags or empty', () => {
    expect(
      stripDisplayTagsAllowEmpty('<command-name>/clear</command-name>'),
    ).toBe('')
    expect(stripDisplayTagsAllowEmpty('<tag>only</tag>\n  ')).toBe('')
    expect(stripDisplayTagsAllowEmpty('')).toBe('')
  })

  test('removes lowercase tag blocks and keeps remaining text', () => {
    expect(
      stripDisplayTagsAllowEmpty(
        '<command-message id="2">meta</command-message>\nVisible title',
      ),
    ).toBe('Visible title')
    expect(
      stripDisplayTagsAllowEmpty('<a>one</a><b>two</b>keep'),
    ).toBe('keep')
  })

  test('preserves uppercase tags, doctype, and unpaired brackets', () => {
    expect(stripDisplayTagsAllowEmpty('<Button>click</Button>')).toBe(
      '<Button>click</Button>',
    )
    expect(stripDisplayTagsAllowEmpty('<!DOCTYPE html>')).toBe(
      '<!DOCTYPE html>',
    )
    expect(stripDisplayTagsAllowEmpty('x < y')).toBe('x < y')
  })
})

describe('stripIdeContextTags', () => {
  test('removes ide_opened_file and ide_selection blocks with attributes and multi-line bodies', () => {
    expect(
      stripIdeContextTags(
        '<ide_opened_file>src/index.ts</ide_opened_file>\n<ide_selection lines="1-3">\nconst a = 1\nconst b = 2\n</ide_selection>\nExplain this',
      ),
    ).toBe('Explain this')
  })

  test('preserves inline lowercase HTML and other lowercase tags', () => {
    expect(
      stripIdeContextTags(
        '<ide_opened_file>a.ts</ide_opened_file>\nCheck <code>foo</code> and <system-reminder>keep</system-reminder>',
      ),
    ).toBe('Check <code>foo</code> and <system-reminder>keep</system-reminder>')
  })

  test('returns empty string when input contains only IDE context tags', () => {
    expect(
      stripIdeContextTags('<ide_opened_file>a.ts</ide_opened_file>\n'),
    ).toBe('')
  })
})
