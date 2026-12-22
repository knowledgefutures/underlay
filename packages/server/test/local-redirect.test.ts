import { describe, expect, it } from 'vitest'

import { localRedirect } from '../../web/src/lib/local-redirect.js'

describe('localRedirect', () => {
  it.each([
    '//example.org/x',
    '/\\example.org/x',
    '/\t/example.org/x',
    '/\t\\example.org/x',
    '/\n/example.org/x',
    '/.//example.org/x',
    '/a/..//example.org/x',
    'https://example.org/x',
    'example.org',
    '//',
    '',
  ])('sends %j home', (location) => {
    expect(localRedirect(location)).toBe('/')
  })

  it.each([
    '/',
    '/org/c/v/1.0.0?token=ul_a&x=%2F#top',
    '/login?return_to=%2Fuses%2Fnew',
    '/docs/protocol/v3',
  ])('keeps %j', (location) => {
    expect(localRedirect(location)).toBe(location)
  })
})
