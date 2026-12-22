import { describe, expect, it } from 'vitest'

import { renderMarkdown } from '../../web/src/lib/markdown.js'

describe('renderMarkdown', () => {
  it.each([
    '<code><img/src=x title=y>',
    '<kbd><svg/id=1>',
    '<pre>\n\ntext <img/src=x title=y>',
    '| a |\n|---|\n| <pre><img/src=x title=y> |',
    '**<code><img/src=x title=y>**',
  ])('escapes tags in %j', (source) => {
    expect(renderMarkdown(source)).not.toMatch(/<(img|svg|code|kbd|pre)\b/)
  })

  it('keeps Markdown and entities', () => {
    expect(renderMarkdown('**b** `a<b` &copy; x & y [l](/p?a=1&b=2)')).toBe(
      '<p><strong>b</strong> <code>a&lt;b</code> &copy; x &amp; y ' +
        '<a href="/p?a=1&amp;b=2" rel="noopener noreferrer">l</a></p>\n',
    )
  })
})
