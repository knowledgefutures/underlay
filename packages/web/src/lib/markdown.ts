/**
 * Markdown to HTML for collection READMEs, safe to inject without a DOM sanitizer.
 *
 * v1 sanitized marked's output with isomorphic-dompurify, which needs jsdom on the
 * server: too heavy for a Worker, and the output must be identical on server and
 * client for hydration. Instead the renderer never emits author HTML: raw HTML in
 * the source is escaped and shown as text, and link and image URLs are limited to
 * http(s), mailto and relative ones. Everything else marked emits is built from
 * escaped text, so the result is safe as-is.
 */
import { Lexer, Marked, Tokenizer } from 'marked'

export const escapeHtml = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

/** Absolute http(s)/mailto URLs, and relative ones (no scheme at all). */
function safeUrl(href: string): boolean {
  // Browsers drop whitespace and control characters inside a scheme, so
  // "java\tscript:" must be judged as "javascript:".
  // oxlint-disable-next-line no-control-regex
  const cleaned = href.replace(/[\u0000- \u007f]/g, '')
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(cleaned)
  if (!scheme) return true
  return ['http', 'https', 'mailto'].includes(scheme[1]!.toLowerCase())
}

/**
 * marked's time grows with the square of some inputs: unclosed `*`, deep nesting. What it
 * reads is counted, in characters and not in time, so the server and the browser stop at the
 * same point. The largest changelogs on npm come to under a fifth of this.
 */
const MAX_WORK = 4_000_000
const MAX_LENGTH = 500_000
const MAX_DEPTH = 100
let work = 0

class TooMuchWork extends Error {}

function spend(chars: number) {
  work += chars
  if (work > MAX_WORK) throw new TooMuchWork()
}

class CountingLexer extends Lexer {
  private depth = 0

  private nested<T>(run: () => T): T {
    if (++this.depth > MAX_DEPTH) throw new TooMuchWork()
    const out = run()
    this.depth--
    return out
  }

  override blockTokens(src: string, tokens?: any, lastParagraphClipped?: boolean): any {
    spend(src.length)
    return this.nested(() => super.blockTokens(src, tokens, lastParagraphClipped))
  }

  override inlineTokens(...args: Parameters<Lexer['inlineTokens']>) {
    const src = args[0]
    // Before reading a text, marked masks each of these, and looks up every link definition.
    const marks = src.match(/[\\[`<]/g)?.length ?? 0
    spend((marks * src.length) / 8 + Object.keys(this.tokens.links).length)
    return this.nested(() => super.inlineTokens(...args))
  }
}

const md = new Marked({
  gfm: true,
  hooks: {
    provideLexer: () => (src, options) => new CountingLexer(options as object).lex(src),
  },
  // These count or skip the slow rules; false leaves the text to marked's own rule.
  tokenizer: {
    // The first rule tried at each step through a text.
    escape(src) {
      spend(src.length)
      return false
    },
    // Each of these is looked for to the end of the text.
    emStrong(src) {
      if (/^[*_~]/.test(src)) spend(src.length * 3)
      return false
    },
    // Tried at every line of a list item, and reads to the end of the paragraph.
    lheading(src) {
      const end = src.search(/\n[ \t]*\n/)
      spend((end === -1 ? src.length : end) / 8)
      return false
    },
    link(src) {
      const gap = /^!?\[/.test(src) ? src.search(/\s{50}/) : -1
      return gap === -1 ? false : Tokenizer.prototype.link.call(this, src.slice(0, gap))
    },
    url(src) {
      return /^[^\s<]{2000}/.test(src) ? undefined : false
    },
  },
  renderer: {
    html({ text }) {
      return escapeHtml(text)
    },
    // marked skips escaping text that follows an opening tag such as <code>.
    text(token) {
      if (token.type === 'text') token.escaped = false
      return false
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens)
      if (!safeUrl(href)) return inner
      const t = title ? ` title="${escapeHtml(title)}"` : ''
      return `<a href="${escapeHtml(href)}"${t} rel="noopener noreferrer">${inner}</a>`
    },
    image({ href, title, text }) {
      if (!safeUrl(href)) return escapeHtml(text)
      const t = title ? ` title="${escapeHtml(title)}"` : ''
      return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${t} loading="lazy" />`
    },
  },
})

/** The HTML, or the source as plain text when it would take too long to parse. */
export function renderMarkdown(source: string): string {
  work = 0
  try {
    // A long run of tildes is slow to rule out as a code fence.
    if (source.length > MAX_LENGTH || /~{200}/.test(source)) throw new TooMuchWork()
    return md.parse(source, { async: false })
  } catch (err) {
    if (!(err instanceof TooMuchWork)) throw err
    return `<pre>${escapeHtml(source)}</pre>`
  }
}
