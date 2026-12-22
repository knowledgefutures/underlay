/**
 * Patterns that can backtrack for minutes. Schema `pattern`s run against every record a
 * push sends, on the server, with JavaScript's backtracking engine: one like `^(a+)+$`
 * takes minutes of CPU on a 40-character string, because there are exponentially many ways
 * to match the same text and a failed match tries them all.
 *
 * `slowPattern` reads a pattern as the automaton of its characters (Glushkov's: one state
 * for each character or class written) and asks how many ways one text can be matched:
 *
 * - exponentially many: two different ways round one loop on the same text (`(a|a)+`,
 *   `(\w|\d)*`, `(a(b?|c?))+`), or a long run of optional parts that overlap (`a?a?a?…`);
 * - a high power of the text's length: four or more loops in a row that can share the
 *   same text (`a*a*a*a*`). Two or three are common (`\S+@\S+\.\S+`) and accepted.
 *
 * Any unbounded repeat inside another is refused too (`hasNestedRepeat`), though some of
 * those would run fast. Lookarounds are checked on their own, a back-reference inside a
 * repeat counts as any text, and a repeat of more than MAX_COPIES counts as unbounded.
 */

/** What checking patterns may still cost, in steps; one is shared by all of a push's. */
export interface Work {
  left: number
}

/** The patterns cost more to check than `Work` allows. */
export class TooMuchWork extends Error {}

function spend(work: Work, steps: number): void {
  if ((work.left -= steps) < 0) throw new TooMuchWork()
}

/** A quantifier at `i`, if any: its length and its bounds. */
function quantifierAt(p: string, i: number): { len: number; min: number; max: number } | null {
  const lazy = (at: number) => (p[at] === '?' ? 1 : 0)
  const ch = p[i]
  if (ch === '*') return { len: 1 + lazy(i + 1), min: 0, max: Infinity }
  if (ch === '+') return { len: 1 + lazy(i + 1), min: 1, max: Infinity }
  if (ch === '?') return { len: 1 + lazy(i + 1), min: 0, max: 1 }
  if (ch === '{') {
    const m = /^\{(\d+)(,(\d*))?\}\??/.exec(p.slice(i))
    if (!m) return null
    const min = Number(m[1])
    return { len: m[0].length, min, max: !m[2] ? min : m[3] ? Number(m[3]) : Infinity }
  }
  return null
}

/** Where the atom that isn't a group starting at `i` ends: an escape, a class, or a character. */
function atomEnd(p: string, i: number): number {
  if (p[i] === '\\') {
    const long =
      /^\\(?:[pP]\{[^}]*\}|u\{[^}]*\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|c[A-Za-z]|k<[^>]*>|\d+)/.exec(
        p.slice(i),
      )
    return i + (long ? long[0].length : 2)
  }
  if (p[i] === '[') {
    let j = i + 1
    if (p[j] === '^') j++
    while (j < p.length && p[j] !== ']') j += p[j] === '\\' ? 2 : 1
    return j + 1
  }
  return i + String.fromCodePoint(p.codePointAt(i)!).length
}

/** Whether `pattern` nests an unbounded repeat inside another. */
export function hasNestedRepeat(pattern: string): boolean {
  // One frame per open group: whether anything inside it repeats without bound.
  const stack: boolean[] = []
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '(') {
      stack.push(false)
      i++
      continue
    }
    if (ch === '|') {
      i++
      continue
    }
    const innerUnbounded = ch === ')' && (stack.pop() ?? false)
    const end = ch === ')' ? i + 1 : atomEnd(pattern, i)
    const q = quantifierAt(pattern, end)
    const unbounded = q?.max === Infinity
    if (unbounded && innerUnbounded) return true
    // What repeats without bound inside a group makes the group's contents unbounded.
    if ((unbounded || innerUnbounded) && stack.length) stack[stack.length - 1] = true
    i = end + (q?.len ?? 0)
  }
  return false
}

// --- The pattern's automaton --------------------------------------------------

/** A repeat of up to this many is written out as copies; a longer one counts as unbounded. */
const MAX_COPIES = 8
/** With more states than this, every repeat counts as unbounded instead. */
const MAX_STATES = 300

type Node =
  | { t: 'char'; src: string }
  | { t: 'backreference' }
  /** Matches nothing or fails: an anchor, a lookaround. */
  | { t: 'empty' }
  | { t: 'seq'; of: Node[] }
  | { t: 'alt'; of: Node[] }
  | { t: 'repeat'; of: Node; min: number; max: number }

/** Read a pattern `new RegExp(p, 'u')` accepts, and the lookarounds in it. */
function parse(p: string): Node[] {
  const roots: Node[] = []
  // The flag groups open here (`(?i:`), which each character in them is read under.
  const flags: string[] = []
  let i = 0
  const alternatives = (): Node => {
    const of: Node[] = [sequence()]
    while (p[i] === '|') {
      i++
      of.push(sequence())
    }
    return of.length === 1 ? of[0]! : { t: 'alt', of }
  }
  const sequence = (): Node => {
    const of: Node[] = []
    while (i < p.length && p[i] !== '|' && p[i] !== ')') {
      const atom = one()
      const q = quantifierAt(p, i)
      if (q) i += q.len
      of.push(q ? { t: 'repeat', of: atom, min: q.min, max: q.max } : atom)
    }
    return { t: 'seq', of }
  }
  const one = (): Node => {
    if (p[i] === '(') {
      const look = /^\(\?<?[=!]/.exec(p.slice(i))
      const open = look ?? /^\(\?(?:<[^>]*>|[a-z-]*:)/.exec(p.slice(i)) ?? ['(']
      i += open[0].length
      const flagged = /^\(\?[a-z-]+:$/.test(open[0])
      if (flagged) flags.push(open[0])
      const inner = alternatives()
      if (flagged) flags.pop()
      i++ // the ")"
      if (!look) return inner
      roots.push(inner)
      return { t: 'empty' }
    }
    const from = i
    i = atomEnd(p, i)
    const src = p.slice(from, i)
    if (src === '^' || src === '$' || src === '\\b' || src === '\\B') return { t: 'empty' }
    if (/^\\(?:k<|[1-9])/.test(src)) return { t: 'backreference' }
    return { t: 'char', src: flags.join('') + src + ')'.repeat(flags.length) }
  }
  roots.push(alternatives())
  return roots
}

/** States with the number of ways to be there. */
type Ways = Map<number, number>
interface Part {
  /** Ways to match the empty text. */
  empty: number
  first: Ways
  last: Ways
}

interface Automaton {
  /** Each state's character or class, as written. */
  chars: string[]
  /** The states each may be followed by, and in how many ways. */
  next: Ways[]
  first: Ways
}

class TooManyStates extends Error {}

function automaton(root: Node, maxCopies: number, work: Work): Automaton {
  const chars: string[] = []
  const next: Ways[] = []
  const add = (to: Ways, from: Ways, times = 1) => {
    spend(work, from.size)
    if (times) for (const [s, n] of from) to.set(s, (to.get(s) ?? 0) + n * times)
  }
  const follow = (last: Ways, first: Ways) => {
    for (const [s, n] of last) add(next[s]!, first, n)
  }
  const join = (parts: Part[]): Part => {
    let all: Part = { empty: 1, first: new Map(), last: new Map() }
    for (const p of parts) {
      follow(all.last, p.first)
      const first = new Map(all.first)
      add(first, p.first, all.empty)
      const last = new Map(p.last)
      add(last, all.last, p.empty)
      all = { empty: all.empty * p.empty, first, last }
    }
    return all
  }
  const ANY: Node = { t: 'char', src: '[^]' }
  const build = (n: Node, repeated: boolean): Part => {
    // Inside a repeat it may be empty one round and long the next.
    if (n.t === 'backreference')
      return build(repeated ? { t: 'repeat', of: ANY, min: 0, max: Infinity } : ANY, repeated)
    if (n.t === 'empty') return { empty: 1, first: new Map(), last: new Map() }
    if (n.t === 'char') {
      if (chars.length >= MAX_STATES && maxCopies > 1) throw new TooManyStates()
      const s = chars.push(n.src) - 1
      next.push(new Map())
      return { empty: 0, first: new Map([[s, 1]]), last: new Map([[s, 1]]) }
    }
    if (n.t === 'seq') return join(n.of.map((of) => build(of, repeated)))
    if (n.t === 'alt') {
      const all: Part = { empty: 0, first: new Map(), last: new Map() }
      for (const p of n.of.map((of) => build(of, repeated))) {
        all.empty += p.empty
        add(all.first, p.first)
        add(all.last, p.last)
      }
      return all
    }
    if (n.max === 0) return { empty: 1, first: new Map(), last: new Map() }
    // A back-reference repeated on its own is one text repeated.
    if (n.of.t === 'backreference') {
      if (repeated) return build(n.of, true)
      n = { ...n, of: ANY }
    }
    if (n.max <= maxCopies || n.max === 1) {
      const copies = Array.from({ length: n.max }, () => build(n.of, repeated || n.max > 1))
      // Each optional copy holds the ones after it: `a{0,2}` is `(a(a)?)?`. An optional copy
      // that matches nothing is not tried, so there is one way to be empty.
      let rest: Part = { empty: 1, first: new Map(), last: new Map() }
      for (const p of copies.slice(n.min).reverse()) rest = { ...join([p, rest]), empty: 1 }
      return join([...copies.slice(0, n.min), rest])
    }
    const p = build(n.of, true)
    follow(p.last, p.first)
    // `(a?){20}`: each round may be the empty one, so there are many ways to share the text.
    if (p.empty && n.min > maxCopies) follow(p.last, p.first)
    return n.min === 0 ? { ...p, empty: 1 } : p
  }
  const { first } = build(root, false)
  return { chars, next, first }
}

// --- How many ways ------------------------------------------------------------

const ASCII = Array.from({ length: 128 }, (_, i) => String.fromCharCode(i))
const OTHERS = [...'\u00a0éÉßΩωЖжאع१中あ한\u0301\u2003\u2028€😀']

/** A character of each general category in each run of 128 (scripts have runs of their own). */
let wide: string[] | undefined
function wideAlphabet(): string[] {
  if (wide) return wide
  const categories =
    'Lu Ll Lt Lm Lo Mn Mc Me Nd Nl No Pc Pd Ps Pe Pi Pf Po Sm Sc Sk So Zs Zl Zp Cc Cf Co Cn'
      .split(' ')
      .map((c) => new RegExp(`^\\p{${c}}$`, 'u'))
  wide = []
  // The planes characters are assigned in: 0, 1, the starts of 2 and 3, and 14.
  for (const [from, to] of [
    [0, 0x20100],
    [0x30000, 0x30100],
    [0xe0000, 0xe0200],
  ] as const) {
    for (let run = from; run < to; run += 128) {
      const found = new Set<RegExp>()
      for (let cp = run; cp < run + 128; cp++) {
        if (cp >= 0xd800 && cp <= 0xdfff) continue
        const c = String.fromCodePoint(cp)
        const category = categories.find((re) => re.test(c))
        if (!category || found.has(category)) continue
        found.add(category)
        wide.push(c)
      }
    }
  }
  return wide
}

/** Characters to try classes on: ASCII, some others, and those the pattern names. */
function alphabet(pattern: string): string[] {
  const out = new Set([...ASCII, ...OTHERS, ...(/\\[pP]\{/.test(pattern) ? wideAlphabet() : [])])
  const name = (cp: number) => {
    for (const c of [cp - 1, cp, cp + 1])
      if (c >= 0 && c <= 0x10ffff && (c < 0xd800 || c > 0xdfff)) out.add(String.fromCodePoint(c))
  }
  for (const c of pattern) if (c > '\x7f') name(c.codePointAt(0)!)
  for (const m of pattern.matchAll(
    /\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/g,
  ))
    name(parseInt(m[1] ?? m[2] ?? m[3]!, 16))
  return [...out]
}

/** Texts this long, or a loop round this many states, are enough to tell. */
const STEPS = 48
const MANY = 1e6
/** Texts followed at a time. */
const BEAM = 8
/** Loops in a row that share text: this many links between them are too many. */
const MAX_LINKS = 2

/** Whether some short text can be matched in a great many ways, following the likeliest few. */
function manyWays(a: Automaton, states: Map<string, number[]>, work: Work): boolean {
  for (const start of [a.first, new Map(a.chars.map((_, s) => [s, 1]))]) {
    let texts: { at: Ways; sum: number }[] = [{ at: start, sum: 0 }]
    for (let step = 0; step < STEPS && texts.length; step++) {
      const longer = new Map<string, { at: Ways; sum: number }>()
      for (const { at } of texts) {
        for (const taking of states.values()) {
          spend(work, taking.length)
          const here: Ways = new Map()
          let sum = 0
          for (const s of taking) {
            const n = at.get(s)
            if (!n) continue
            spend(work, a.next[s]!.size)
            for (const [to, ways] of a.next[s]!) {
              const all = (here.get(to) ?? 0) + n * ways
              if (all > MANY) return true
              here.set(to, all)
              sum += n * ways
            }
          }
          // Texts that lead to the same states in as many ways are one.
          spend(work, here.size)
          if (sum) longer.set([...here].join(), { at: here, sum })
        }
      }
      texts = [...longer.values()].sort((x, y) => y.sum - x.sum).slice(0, BEAM)
    }
  }
  return false
}

/** Steps enough for a thousand ordinary patterns: a few seconds at most. */
export const MAX_WORK = 30_000_000

/** Whether a pattern has a repeat, or alternatives enough to add up without one. */
export const hasChoices = (pattern: string): boolean =>
  /[*+?{]/.test(pattern) || pattern.split('|').length > 16

/** Whether matching `pattern` can take exponential time, or a high power of the text's length. */
export function slowPattern(pattern: string, work: Work = { left: MAX_WORK }): boolean {
  if (hasNestedRepeat(pattern)) return true
  if (!hasChoices(pattern)) return false
  const tried = alphabet(pattern)
  const sets = new Map<string, Set<string>>()
  const setOf = (src: string) => {
    let s = sets.get(src)
    if (!s) {
      const re = new RegExp(`^${src}$`, 'u')
      spend(work, tried.length)
      sets.set(src, (s = new Set(tried.filter((c) => re.test(c)))))
    }
    return s
  }
  return parse(pattern).some((root) => {
    let a: Automaton
    try {
      a = automaton(root, MAX_COPIES, work)
    } catch (err) {
      if (!(err instanceof TooManyStates)) throw err
      a = automaton(root, 1, work)
    }
    return isSlow(a, a.chars.map(setOf), work)
  })
}

const common = (a: Set<string>, b: Set<string>) => new Set([...a].filter((c) => b.has(c)))

function isSlow(a: Automaton, sets: Set<string>[], work: Work): boolean {
  const n = a.chars.length
  const overlaps = new Map<string, boolean>()
  const overlap = (p: number, q: number) => {
    const key = `${a.chars[p]}\0${a.chars[q]}`
    let v = overlaps.get(key)
    if (v === undefined) {
      spend(work, sets[p]!.size)
      overlaps.set(key, (v = common(sets[p]!, sets[q]!).size > 0))
    }
    return v
  }
  // The states each can reach, itself only round a loop.
  const reach = a.next.map((_, s) => {
    const seen = new Set<number>()
    const todo = [s]
    while (todo.length) {
      const to = a.next[todo.pop()!]!
      spend(work, to.size)
      for (const t of to.keys())
        if (!seen.has(t)) {
          seen.add(t)
          todo.push(t)
        }
    }
    return seen
  })
  const sameLoop = (p: number, q: number) => reach[p]!.has(q) && reach[q]!.has(p)

  // One step taken in two ways, inside a loop.
  for (let s = 0; s < n; s++)
    for (const [t, ways] of a.next[s]!) if (ways > 1 && sameLoop(s, t)) return true

  // Two walks on the same text that part and meet again, inside a loop.
  const seen = new Set<number>()
  const todo: [number, number][] = []
  for (let s = 0; s < n; s++) if (reach[s]!.has(s)) todo.push([s, s])
  while (todo.length) {
    const [p, q] = todo.pop()!
    for (const p2 of a.next[p]!.keys()) {
      if (!sameLoop(p, p2)) continue
      spend(work, a.next[q]!.size)
      for (const q2 of a.next[q]!.keys()) {
        if (!sameLoop(q, q2) || !overlap(p2, q2)) continue
        if (p2 === q2) {
          if (p !== q) return true
          continue
        }
        const key = p2 * n + q2
        if (seen.has(key)) continue
        seen.add(key)
        todo.push([p2, q2])
      }
    }
  }

  // One letter of each kind: letters the same states take are the same here.
  const kinds = new Set<string>()
  const states = new Map<string, number[]>()
  for (const letter of new Set(sets.flatMap((s) => [...s]))) {
    spend(work, n)
    const taking = sets.flatMap((set, s) => (set.has(letter) ? [s] : []))
    if (kinds.has(taking.join())) continue
    kinds.add(taking.join())
    states.set(letter, taking)
  }
  if (manyWays(a, states, work)) return true

  // Loops of one state in a row, each able to take the text between it and the next.
  const loops = a.chars.flatMap((_, s) => (a.next[s]!.has(s) ? [s] : []))
  const links = new Map<number, number>()
  // The longest row ending at each loop; states are numbered in the order they are written.
  for (const q of loops) {
    let most = 0
    for (const p of loops) {
      if (p >= q || !reach[p]!.has(q)) continue
      most = Math.max(most, links.get(p)! + (linked(a, sets, p, q, work) ? 1 : 0))
    }
    links.set(q, most)
    if (most > MAX_LINKS) return true
  }
  return false
}

/** Whether loop `p` leads to loop `q` on a text both can also go round on. */
function linked(a: Automaton, sets: Set<string>[], p: number, q: number, work: Work): boolean {
  spend(work, sets[p]!.size)
  const both = common(sets[p]!, sets[q]!)
  if (!both.size) return false
  const seen = new Set([p])
  const todo = [p]
  while (todo.length) {
    const to = a.next[todo.pop()!]!
    spend(work, to.size)
    for (const t of to.keys()) {
      if (t === q) return true
      if (seen.has(t)) continue
      spend(work, sets[t]!.size)
      if (!common(sets[t]!, both).size) continue
      seen.add(t)
      todo.push(t)
    }
  }
  return false
}
