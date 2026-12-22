/**
 * Request bodies read under limits: a size cap enforced while streaming, and for
 * JSON the protocol's input rules (duplicate keys, unsafe integers, lone
 * surrogates, depth), which a parsed value can no longer show.
 */
import { InputRuleError, parseStrict } from '@underlay/protocol'
import type { Context } from 'hono'

import type { AppEnv } from '../app.js'
import { jsonError } from './access.js'

export class BodyTooLarge extends Error {}

/** Multipart framing around a file. */
export const MULTIPART_OVERHEAD = 64 * 1024

/** The most `c.req.json()` reads: a route that takes more names its own limit with `readJson`. */
export const MAX_JSON_BYTES = 1024 * 1024

/** Give `c.req.json()` a limit, so every route that calls it has one. */
export function limitJson(c: Context<AppEnv>): void {
  c.req.json = async () => JSON.parse(await readText(c, MAX_JSON_BYTES))
}

/** Read a request body, refusing more than `max` bytes without buffering them. */
export async function readBytes(c: Context<AppEnv>, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(c.req.header('content-length') ?? NaN)
  if (declared > max) throw new BodyTooLarge()
  const body = c.req.raw.body
  if (!body) return new Uint8Array()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      throw new BodyTooLarge()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}

/** Read a request body as text, refusing more than `max` bytes without buffering them. */
export async function readText(c: Context<AppEnv>, max: number): Promise<string> {
  return new TextDecoder().decode(await readBytes(c, max))
}

/**
 * A request body's non-blank lines, decoded as they arrive, under the same cap
 * as readText: no copy of the whole body is ever held (v2-scale-review.md S6).
 * Throws BodyTooLarge from the iteration once more than `max` bytes arrive.
 */
export async function* readLines(c: Context<AppEnv>, max: number): AsyncGenerator<string> {
  const declared = Number(c.req.header('content-length') ?? NaN)
  if (declared > max) throw new BodyTooLarge()
  const body = c.req.raw.body
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let rest = ''
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > max) {
      await reader.cancel()
      throw new BodyTooLarge()
    }
    const text = rest + decoder.decode(value, { stream: true })
    let start = 0
    for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', start)) {
      const line = text.slice(start, nl)
      start = nl + 1
      if (line.trim()) yield line
    }
    rest = text.slice(start)
  }
  rest += decoder.decode()
  if (rest.trim()) yield rest
}

export type JsonBody = Record<string, unknown>

/** Parse a JSON object body under the input rules; an empty body is `{}`. */
export async function readJson(c: Context<AppEnv>, max: number): Promise<JsonBody | Response> {
  let text: string
  try {
    text = await readText(c, max)
  } catch (err) {
    if (err instanceof BodyTooLarge) return jsonError(c, 413, `Body exceeds ${max} bytes`)
    throw err
  }
  if (text.trim() === '') return {}
  try {
    const v = parseStrict(text, 128)
    if (v === null || typeof v !== 'object' || Array.isArray(v))
      return jsonError(c, 400, 'Body must be a JSON object')
    return v as JsonBody
  } catch (err) {
    if (err instanceof InputRuleError) return jsonError(c, 400, `${err.code}: ${err.message}`)
    throw err
  }
}
