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

  it.each([
    ['*a ', 200_000],
    ['_a ', 200_000],
    ['~~a ', 200_000],
    ['[a](', 200_000],
    ['> ', 20_000],
    ['* - ', 20_000],
    [')', 200_000],
    ['~', 200_000],
    ['- a\n', 200_000],
    ['a|b\n-|-\n', 200_000],
    ['a\n', 20_000],
    ['!', 400_000],
    ['>- a\nb\n', 400_000],
    ['>- a\n>\n>- b\nc\n', 400_000],
    ['> a\nb\n', 400_000],
    ['>>    a\n\t- a\n', 400_000],
  ])('renders %j repeated in good time', (part, length) => {
    for (const start of ['', '- ', 'a\n', 'www.a']) {
      const source = start + part.repeat(length / part.length)
      const before = performance.now()
      expect(renderMarkdown(source).length).toBeGreaterThan(0)
      expect(performance.now() - before).toBeLessThan(3_000)
    }
  })

  it('renders a link with a long gap in good time', () => {
    const before = performance.now()
    renderMarkdown(`[a](${' '.repeat(3_000)}x`)
    expect(performance.now() - before).toBeLessThan(3_000)
    expect(renderMarkdown(`[a](/b)${' '.repeat(100)}x`)).toContain('<a href="/b"')
  })

  it('shows a source it will not parse as plain text', () => {
    const source = '**a <b> '.repeat(5_000)
    expect(renderMarkdown(source)).toBe(
      `<pre>${source.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</pre>`,
    )
  })

  it('renders a long README', () => {
    const section =
      '## Title\n\nSome *text* with a [link](/a), `code`, and **more**.\n\n- one\n- two\n\n'
    expect(renderMarkdown(section.repeat(1_500))).toMatch(/^<h2>Title<\/h2>/)
  })

  it('renders long paragraphs of references, names, and links', () => {
    const lines = (n: number, line: (i: number) => string, by = '\n') =>
      Array.from({ length: n }, (_, i) => line(i)).join(by)
    for (const source of [
      lines(
        300,
        (i) =>
          `[${i}] Doe, J., & *Roe*, A. (2020). *Some Journal*, 12(3). https://doi.org/10.1/${i}`,
      ),
      lines(500, (i) => `[Person ${i}](https://orcid.org/${i})`, ', '),
      lines(500, () => 'Some *text* with a_field_name, `code`, and **more**.', ' '),
    ])
      expect(renderMarkdown(source)).toMatch(/^<p>/)
  })

  it('keeps Markdown and entities', () => {
    expect(renderMarkdown('**b** `a<b` &copy; x & y [l](/p?a=1&b=2)')).toBe(
      '<p><strong>b</strong> <code>a&lt;b</code> &copy; x &amp; y ' +
        '<a href="/p?a=1&amp;b=2" rel="noopener noreferrer">l</a></p>\n',
    )
  })
})
