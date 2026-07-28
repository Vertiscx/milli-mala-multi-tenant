/**
 * The deterministic idempotency key, the split create body and the error
 * classification — the three pieces the orchestrator (10-02 task 2) composes.
 *
 * The create body is asserted KEY BY KEY and byte-for-byte across two identical
 * calls, because Zendesk rejects an idempotent replay whose body differs: a
 * single `Date.now()` or Set-ordered array in there would turn every redelivery
 * into a hard failure instead of a silent no-op.
 */

import { describe, it, expect } from 'vitest'
import {
  SPLIT_TAG,
  SPLIT_ORIGIN_TAG,
  splitIdempotencyKey,
  createSplitTicket,
  classifySplitError,
  type SplitSource,
} from '../src/services/email/inspectors/ticketSplit/split.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type { ZendeskTicket } from '../src/platform/types.js'

interface CreateCall {
  body: Record<string, unknown>
  opts: { idempotencyKey?: string; timeoutMs?: number }
}

/**
 * A hand-rolled client stub that records `(body, opts)` per call. Hand-rolled
 * rather than `vi.fn()` so the recorded body is the exact object handed to the
 * client and the byte-stability comparison is honest.
 */
function stubZendesk(created: Partial<ZendeskTicket> = { id: 9001 }): {
  zendesk: ZendeskClient
  calls: CreateCall[]
} {
  const calls: CreateCall[] = []
  const zendesk = {
    async createTicket(body: Record<string, unknown>, opts: CreateCall['opts'] = {}) {
      calls.push({ body, opts })
      return created as ZendeskTicket
    },
  } as unknown as ZendeskClient
  return { zendesk, calls }
}

const SOURCE: SplitSource = {
  subject: 'Fyrirspurn um lóðamörk',
  bodyHtml: '<p>Góðan dag,</p><ul><li>Fyrsti liður</li></ul>',
  requesterId: 8801,
  authorId: 8801,
}

function args(overrides: Record<string, unknown> = {}) {
  const { zendesk, calls } = stubZendesk()
  return {
    calls,
    args: {
      zendesk,
      accountKey: 'acct-a',
      originTicketId: 171,
      source: SOURCE,
      recipient: 'annad@stofnun.test',
      brandId: 4002,
      ...overrides,
    },
  }
}

describe('splitIdempotencyKey', () => {
  it('normalises the recipient — case and surrounding whitespace do not change the key', () => {
    expect(splitIdempotencyKey('acct-a', 171, 'A@X.test')).toBe(
      splitIdempotencyKey('acct-a', 171, 'a@x.test ')
    )
  })

  it('has the pinned shape: split:<account>:<ticket>:<16 hex>', () => {
    expect(splitIdempotencyKey('acct-a', 171, 'A@X.test')).toMatch(
      /^split:acct-a:171:[0-9a-f]{16}$/
    )
  })

  it('separates recipients on the same ticket', () => {
    expect(splitIdempotencyKey('acct-a', 171, 'a@x.test')).not.toBe(
      splitIdempotencyKey('acct-a', 171, 'b@x.test')
    )
  })

  it('separates the same recipient on different tickets', () => {
    expect(splitIdempotencyKey('acct-a', 171, 'a@x.test')).not.toBe(
      splitIdempotencyKey('acct-a', 172, 'a@x.test')
    )
  })

  it('separates the same recipient and ticket on different accounts', () => {
    expect(splitIdempotencyKey('acct-a', 171, 'a@x.test')).not.toBe(
      splitIdempotencyKey('acct-b', 171, 'a@x.test')
    )
  })

  it('is stable across calls — this is the whole point of it', () => {
    const first = splitIdempotencyKey('acct-a', 171, 'a@x.test')
    const second = splitIdempotencyKey('acct-a', 171, 'a@x.test')
    expect(first).toBe(second)
  })
})

describe('createSplitTicket', () => {
  it('posts exactly the eight documented keys — no more, no fewer', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    expect(Object.keys(calls[0].body)).toEqual([
      'subject',
      'comment',
      'requester_id',
      'recipient',
      'brand_id',
      'via',
      'tags',
      'external_id',
    ])
  })

  it('carries the citizen comment verbatim as a PUBLIC comment authored by the citizen', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    expect(calls[0].body.comment).toEqual({
      html_body: SOURCE.bodyHtml,
      public: true,
      author_id: SOURCE.authorId,
    })
  })

  it('adds no "Split from ticket #N" prefix or any other decoration to the body', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    const comment = calls[0].body.comment as { html_body: string }
    expect(comment.html_body).toBe(SOURCE.bodyHtml)
    expect(calls[0].body.subject).toBe(SOURCE.subject)
  })

  it('sets recipient, an explicit brand_id, via.channel mail and the split tag', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    expect(calls[0].body.recipient).toBe('annad@stofnun.test')
    expect(calls[0].body.brand_id).toBe(4002)
    expect(calls[0].body.requester_id).toBe(SOURCE.requesterId)
    expect(calls[0].body.via).toEqual({ channel: 'mail' })
    expect(calls[0].body.tags).toEqual([SPLIT_TAG])
    expect(SPLIT_TAG).toBe('split_ticket')
    expect(SPLIT_ORIGIN_TAG).toBe('split_origin')
  })

  it('sets external_id and the Idempotency-Key header to the SAME deterministic key', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    const key = splitIdempotencyKey('acct-a', 171, 'annad@stofnun.test')
    expect(calls[0].body.external_id).toBe(key)
    expect(calls[0].opts.idempotencyKey).toBe(key)
  })

  it('serialises two identical calls to byte-identical bodies', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    await createSplitTicket(a)
    expect(JSON.stringify(calls[0].body)).toBe(JSON.stringify(calls[1].body))
  })

  it('returns the new ticket id from the response', async () => {
    const { zendesk } = stubZendesk({ id: 4242 })
    const { args: a } = args()
    expect(await createSplitTicket({ ...a, zendesk })).toBe(4242)
  })

  it('forwards timeoutMs so the orchestrator can bound the call by its remaining budget', async () => {
    const { args: a, calls } = args({ timeoutMs: 3500 })
    await createSplitTicket(a)
    expect(calls[0].opts.timeoutMs).toBe(3500)
  })

  it('normalises the recipient for the key but sends the address as given', async () => {
    const { args: a, calls } = args({ recipient: 'Annad@Stofnun.test' })
    await createSplitTicket(a)
    expect(calls[0].body.recipient).toBe('Annad@Stofnun.test')
    expect(calls[0].body.external_id).toBe(splitIdempotencyKey('acct-a', 171, 'annad@stofnun.test'))
  })
})

/**
 * Phase 11 (LD-01/LD-02). Attachments ride IN the create, which makes the body
 * non-byte-stable across attempts — so the `Idempotency-Key` header is dropped
 * on exactly those creates and `external_id` carries the whole idempotency
 * contract. Every attachment-free case above still pins the Phase 10 shape.
 */
describe('createSplitTicket with uploads', () => {
  it('puts the token in comment.uploads alongside the existing three comment keys', async () => {
    const { args: a, calls } = args({ uploadToken: 'tok1' })
    await createSplitTicket(a)
    expect(calls[0].body.comment).toEqual({
      html_body: SOURCE.bodyHtml,
      public: true,
      author_id: SOURCE.authorId,
      uploads: ['tok1'],
    })
  })

  it('still posts exactly the eight top-level keys — uploads lives inside comment', async () => {
    const { args: a, calls } = args({ uploadToken: 'tok1' })
    await createSplitTicket(a)
    expect(Object.keys(calls[0].body)).toEqual([
      'subject',
      'comment',
      'requester_id',
      'recipient',
      'brand_id',
      'via',
      'tags',
      'external_id',
    ])
  })

  it('sends NO Idempotency-Key when the create carries uploads', async () => {
    const { args: a, calls } = args({ uploadToken: 'tok1' })
    await createSplitTicket(a)
    expect(calls[0].opts.idempotencyKey).toBeUndefined()
    expect('idempotencyKey' in calls[0].opts).toBe(false)
  })

  it('omits the uploads key entirely on an attachment-free create — not [] and not undefined', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    const comment = calls[0].body.comment as Record<string, unknown>
    expect('uploads' in comment).toBe(false)
    expect(JSON.stringify(comment)).not.toContain('uploads')
  })

  it('keeps the Idempotency-Key on an attachment-free create', async () => {
    const { args: a, calls } = args()
    await createSplitTicket(a)
    expect(calls[0].opts.idempotencyKey).toBe(
      splitIdempotencyKey('acct-a', 171, 'annad@stofnun.test')
    )
  })

  it('sets external_id in BOTH cases — it is the primary defence, header or not', async () => {
    const key = splitIdempotencyKey('acct-a', 171, 'annad@stofnun.test')
    const { args: withToken, calls: withCalls } = args({ uploadToken: 'tok1' })
    await createSplitTicket(withToken)
    const { args: without, calls: withoutCalls } = args()
    await createSplitTicket(without)
    expect(withCalls[0].body.external_id).toBe(key)
    expect(withoutCalls[0].body.external_id).toBe(key)
  })

  it('serialises two identical token-carrying calls byte-identically', async () => {
    const { args: a, calls } = args({ uploadToken: 'tok1' })
    await createSplitTicket(a)
    await createSplitTicket(a)
    expect(JSON.stringify(calls[0].body)).toBe(JSON.stringify(calls[1].body))
  })

  it('two calls differing only in the token differ only in that one value', async () => {
    const { args: first, calls: firstCalls } = args({ uploadToken: 'tok1' })
    await createSplitTicket(first)
    const { args: second, calls: secondCalls } = args({ uploadToken: 'tok2' })
    await createSplitTicket(second)
    expect(JSON.stringify(firstCalls[0].body)).toContain('tok1')
    expect(JSON.stringify(secondCalls[0].body)).toContain('tok2')
    expect(JSON.stringify(firstCalls[0].body).replace('tok1', 'TOK')).toBe(
      JSON.stringify(secondCalls[0].body).replace('tok2', 'TOK')
    )
  })

  it('forwards timeoutMs on the token-carrying path too', async () => {
    const { args: a, calls } = args({ uploadToken: 'tok1', timeoutMs: 3500 })
    await createSplitTicket(a)
    expect(calls[0].opts.timeoutMs).toBe(3500)
  })
})

describe('classifySplitError', () => {
  const zendeskError = (status: number): Error =>
    new Error(`Zendesk API error: ${status} - {"error":"detail"}`)

  it('maps 429 to rate_limited', () => {
    expect(classifySplitError(zendeskError(429))).toBe('rate_limited')
  })

  it.each([400, 409, 422])('maps %i to permanent — retrying the identical request cannot help', status => {
    expect(classifySplitError(zendeskError(status))).toBe('permanent')
  })

  it.each([401, 403, 404, 500, 503])(
    'maps %i to transient — an auth failure hits every recipient at once and must stay visible',
    status => {
      expect(classifySplitError(zendeskError(status))).toBe('transient')
    }
  )

  it('maps a bare TypeError to transient', () => {
    expect(classifySplitError(new TypeError('fetch failed'))).toBe('transient')
  })

  it('maps a non-Error throw to transient', () => {
    expect(classifySplitError('boom')).toBe('transient')
    expect(classifySplitError(undefined)).toBe('transient')
  })
})
