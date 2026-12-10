/**
 * Search text with tag terms, as the org page's collection search takes it:
 * `tag:conservation`, `tag:red-list` or `tag:"Red List"`, any number, beside plain words.
 * Tags are stored as slugs (`red-list`) and shown as labels ("Red List"); a term matches
 * either, ignoring case. Several tag terms must all match.
 */

const TAG_TERM = /(^|\s)tag:(?:"([^"]*)"?|(\S*))/gi

/** A tag's key for comparing: lower case, spaces and underscores as hyphens. */
export const tagKey = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')

export interface ParsedSearch {
  /** The tag terms' keys, in order, without repeats; empty terms (`tag:`) left out. */
  tags: string[]
  /** What's left: the plain text search, trimmed. */
  text: string
}

export function parseSearch(q: string): ParsedSearch {
  const tags: string[] = []
  const text = q.replace(TAG_TERM, (_m, lead: string, quoted?: string, bare?: string) => {
    const key = tagKey(quoted ?? bare ?? '')
    if (key && !tags.includes(key)) tags.push(key)
    return lead
  })
  return { tags, text: text.replace(/\s+/g, ' ').trim() }
}

/** Whether a collection's tag (a slug) matches a term's key. */
export const tagMatches = (tag: string, key: string) => tagKey(tag) === key

/** The term to write for a tag: its slug, quoted only if it has a space. */
export const tagTerm = (tag: string) => (/\s/.test(tag) ? `tag:"${tag}"` : `tag:${tag}`)

/**
 * The search with a tag added, or taken out if it's there: what clicking a tag on a card
 * does. Plain words stay where they are.
 */
export function toggleTag(q: string, tag: string): string {
  const key = tagKey(tag)
  if (parseSearch(q).tags.includes(key)) {
    return q
      .replace(TAG_TERM, (m, lead: string, quoted?: string, bare?: string) =>
        tagKey(quoted ?? bare ?? '') === key ? lead : m,
      )
      .replace(/\s+/g, ' ')
      .trim()
  }
  return `${q.trim()} ${tagTerm(tag)}`.trim()
}

/**
 * The tag term being typed at the end of the search, if any: what suggestions complete.
 * `prefix` is the part after `tag:` so far.
 */
export function typingTag(q: string): { start: number; prefix: string } | null {
  const m = /(^|\s)tag:("?)([^"\s]*)$/i.exec(q)
  if (!m) return null
  return { start: m.index + m[1]!.length, prefix: m[3]! }
}

/** The search with the tag term being typed replaced by a whole one, and a space after. */
export function completeTag(q: string, tag: string): string {
  const typing = typingTag(q)
  if (!typing) return q
  return `${q.slice(0, typing.start)}${tagTerm(tag)} `
}
