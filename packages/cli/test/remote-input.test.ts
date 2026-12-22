/** What the CLI does with a server's answers: which key it is sent, the id it names, its text. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { v3 } from '@underlay/protocol'
import { describe, expect, it } from 'vitest'

import { addCollection, newCollection } from '../src/core/collections.js'
import { loadSettings, setSetting } from '../src/core/config.js'
import { openColl, openCtx } from '../src/core/context.js'
import { defaultEnv } from '../src/core/env.js'
import { Home } from '../src/core/home.js'
import { plain } from '../src/core/plain.js'
import { Remote } from '../src/core/remote.js'
import { saveVersion } from '../src/core/versions.js'
import { L, S } from '../src/tui/lines.js'
import { tmp } from './world.js'

/** This process's own environment, as the command makes it, in a temp folder. */
function machine(vars: Record<string, string> = {}) {
  const home = tmp('ul-env-')
  const env = defaultEnv({ HOME: home, UNDERLAY_KEYS: 'file', ...vars })
  const ul = Home.init(join(home, 'Underlay'))
  return { home, env, ul, ctx: () => openCtx(env, () => {}, ul.root) }
}

describe('keys from the environment', () => {
  const key = (m: ReturnType<typeof machine>, remote: string) =>
    Remote.open(m.env, loadSettings(m.env), remote).key

  it('uses UNDERLAY_KEY for the default remote only', () => {
    const m = machine({ UNDERLAY_KEY: 'mine' })
    expect(key(m, 'underlay.org')).toBe('mine')
    expect(key(m, 'other.example')).toBe(null)
    m.env.keys.set('other.example', 'saved')
    expect(key(m, 'other.example')).toBe('saved')
    setSetting(m.env, 'defaults.remote', 'staging.underlay.org')
    expect(key(m, 'staging.underlay.org')).toBe('mine')
    expect(key(m, 'underlay.org')).toBe(null)
  })

  it('gives each remote a variable of its own', () => {
    const m = machine({ UNDERLAY_KEY_STAGING_UNDERLAY_ORG: 'dots', UNDERLAY_KEY_A__B_ORG: 'dash' })
    expect(key(m, 'staging.underlay.org')).toBe('dots')
    expect(key(m, 'staging-underlay.org')).toBe(null)
    expect(key(m, 'a-b.org')).toBe('dash')
  })
})

describe('a collection’s id from its server', () => {
  it('is checked before anything is written', async () => {
    const m = machine()
    const beside = join(m.home, 'project', 'package.json')
    mkdirSync(join(m.home, 'project'))
    writeFileSync(beside, '{}')
    m.env.fetch = async (url) =>
      Response.json(
        url.endsWith('/org/data')
          ? { id: '../../../../project/package', name: 'data', public: true, description: null }
          : { commits: [], more: false, head: 0 },
      )
    await expect(addCollection(m.ctx(), 'other.example/org/data')).rejects.toThrow(
      /Bad collection id/,
    )
    expect(existsSync(beside)).toBe(true)
    expect(m.ul.collections()).toEqual([])
    const store = openColl(m.ctx(), newCollection(m.ctx(), 'mine')).store
    expect(() => store.statePath('../../project/package')).toThrow(/Bad collection id/)
  })
  it('is not one of a collection already here', async () => {
    const m = machine()
    const mine = newCollection(m.ctx(), 'mine')
    m.env.fetch = async () =>
      Response.json({ id: mine.id.toUpperCase(), name: 'data', public: true, description: null })
    await expect(addCollection(m.ctx(), 'other.example/org/data')).rejects.toThrow(
      /is the collection you have as/,
    )
    expect(m.ul.collections()).toHaveLength(1)
  })
})

describe('text in the terminal', () => {
  const styled = 'one\x1b[2K\x1b]0;title\x07\u009b1A\rtwo\n\tthree'

  it('shows control characters as text', () => {
    expect(plain(styled)).toBe('one�[2K�]0;title��1A�two\n\tthree')
    expect(plain('a\r\nb é 😀')).toBe('a\nb é 😀')
    expect(L([S(styled)]).segs[0]!.t).toBe(plain(styled))
  })

  it('prints a version’s message so in the log, and unchanged as JSON', async () => {
    const m = machine()
    const c = openColl(m.ctx(), newCollection(m.ctx(), 'notes'))
    const Note = { type: 'object', properties: { t: { type: 'string' } } }
    await saveVersion(c, {
      rows: [v3.rowFromRecord('n', 'Note', { t: 'x' })],
      mode: 'set',
      schemas: { Note },
      message: styled,
      now: new Date(),
    })
    const run = (...args: string[]) =>
      execFileSync(
        process.execPath,
        ['--import', 'tsx', resolve(import.meta.dirname, '../src/cli.ts'), ...args],
        {
          cwd: resolve(import.meta.dirname, '..'),
          env: { PATH: process.env.PATH, HOME: m.home, UNDERLAY_KEYS: 'file' },
        },
      ).toString()
    expect(run('log', 'notes')).toContain(plain(styled))
    expect(JSON.parse(run('log', 'notes', '--json'))[0].message).toBe(styled)
  })
})
