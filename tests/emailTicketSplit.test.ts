/**
 * The splitter orchestration: the bail-fast budget, the one ticket fetch, the
 * external-id resume pre-flight, the per-target loop and the completion markers.
 *
 * Almost every assertion here is a CALL COUNT, not an inspection of the code —
 * the 99% path's cost, the single ticket fetch and the "no writes before the
 * decision is final" guarantees are only meaningful if they are observed at the
 * client boundary.
 */

import { describe, it, expect, vi } from 'vitest'
import {
  createTicketSplitInspector,
  MAX_SPLITS_PER_EVENT,
  SPLIT_DEADLINE_MS,
  SPLIT_CALL_TIMEOUT_MS,
} from '../src/services/email/inspectors/ticketSplit/index.js'
import { splitIdempotencyKey } from '../src/services/email/inspectors/ticketSplit/split.js'
import { runInspectors } from '../src/services/email/inspectors/index.js'
import { SupportAddressCache } from '../src/services/email/addressCache.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type { Logger, ZendeskComment, ZendeskTicket, ZendeskUser } from '../src/platform/types.js'
import type { EmailAccountConfig, EmailContext } from '../src/services/email/types.js'
import {
  auditMultiRecipient,
  BRAND_A,
  BRAND_B,
  CC_SUPPORT,
  CC_USER_ID,
  EXTERNAL_ADDRESS,
  MANY_SUPPORT,
  SENDER,
  SUPPORT_A,
  SUPPORT_B,
  supportAddressesA,
  supportAddressesMany,
  UNMAPPED_SUPPORT,
} from './fixtures/emailAudits.js'

// SYNTHETIC, TEST-ONLY credentials.
const TOKEN_A = 'aT9xR4mK7nQ2vL5jW8pY6cB3fH1gD0eZ'
const SECRET_A = 'sA7kX2mNpQ4vR6jL8cY1bT3fH5gD0eWq'

const ACCOUNT: EmailAccountConfig = {
  key: 'acct-a',
  name: 'Account A',
  auth: { type: 'api_token' },
  zendesk: { subdomain: 'sub-a', email: 'agent@example.test', apiToken: TOKEN_A, webhookSecret: SECRET_A },
}

const TICKET_ID = 171
const REQUESTER_ID = 8801
const AUTHOR_ID = 8802
const NAME = 'ticket-split'
const lower = (a: string): string => a.toLowerCase()

interface Call {
  method: string
  args: unknown[]
}

interface StubOptions {
  ticket?: Partial<ZendeskTicket> | null
  comments?: ZendeskComment[]
  /** external_id → existing ticket id, i.e. what a PREVIOUS run already created. */
  existing?: Record<string, number>
  /** Per-address create behaviour: a number id, or a thrown Error. */
  createResult?: (recipient: string, index: number) => number | Error
  users?: ZendeskUser[]
  throwOn?: Partial<Record<string, Error>>
  /** Called after each recorded call — used to advance the injected clock. */
  onCall?: (call: Call) => void
}

const defaultComments: ZendeskComment[] = [
  {
    id: 1,
    public: true,
    author_id: AUTHOR_ID,
    created_at: '2026-07-28T09:00:00Z',
    html_body: '<p>Góðan dag,</p><ul><li>fyrsti liður</li></ul>',
    body: 'Góðan dag, fyrsti liður',
  },
]

function stubZendesk(opts: StubOptions = {}): { zendesk: ZendeskClient; calls: Call[] } {
  const calls: Call[] = []
  let createIndex = 0

  const record = (method: string, ...args: unknown[]): void => {
    const call = { method, args }
    calls.push(call)
    const failure = opts.throwOn?.[method]
    opts.onCall?.(call)
    if (failure) throw failure
  }

  const zendesk = {
    async getTicket(ticketId: number, o: { timeoutMs?: number } = {}) {
      record('getTicket', ticketId, o)
      return {
        id: ticketId,
        subject: 'Fyrirspurn um lóðamörk',
        status: 'new',
        created_at: '2026-07-28T09:00:00Z',
        recipient: lower(SUPPORT_A),
        requester_id: REQUESTER_ID,
        tags: [],
        description: 'Góðan dag, fyrsti liður',
        ...(opts.ticket ?? {}),
      } as ZendeskTicket
    },
    async getTicketComments(ticketId: number, o: { timeoutMs?: number } = {}) {
      record('getTicketComments', ticketId, o)
      return opts.comments ?? defaultComments
    },
    async getTicketByExternalId(externalId: string, o: { timeoutMs?: number } = {}) {
      record('getTicketByExternalId', externalId, o)
      const hit = opts.existing?.[externalId]
      return hit === undefined ? null : { id: hit }
    },
    async createTicket(body: Record<string, unknown>, o: { idempotencyKey?: string; timeoutMs?: number } = {}) {
      record('createTicket', body, o)
      const result = opts.createResult
        ? opts.createResult(String(body.recipient), createIndex++)
        : 9000 + createIndex++
      if (result instanceof Error) throw result
      return { id: result } as ZendeskTicket
    },
    async addTicketComment(ticketId: number, body: string, o: { timeoutMs?: number } = {}) {
      record('addTicketComment', ticketId, body, o)
    },
    async addTicketTags(ticketId: number, tags: string[], o: { timeoutMs?: number } = {}) {
      record('addTicketTags', ticketId, tags, o)
    },
    async getUsersMany(ids: number[], o: { timeoutMs?: number } = {}) {
      record('getUsersMany', ids, o)
      return opts.users ?? [{ id: CC_USER_ID, email: 'annar@borgari.test' } as ZendeskUser]
    },
  } as unknown as ZendeskClient

  return { zendesk, calls }
}

function collectingLogger(): Logger & { entries: { msg: string; data?: Record<string, unknown> }[] } {
  const entries: { msg: string; data?: Record<string, unknown> }[] = []
  const push = (msg: string, data?: Record<string, unknown>): void => { entries.push({ msg, data }) }
  return { entries, debug: push, info: push, warn: push, error: push }
}

function makeCtx(over: Partial<EmailContext> = {}): EmailContext {
  return {
    account: ACCOUNT,
    ticketId: TICKET_ID,
    createAudit: auditMultiRecipient,
    sender: lower(SENDER),
    viaToAddress: lower(SUPPORT_B),
    originalRecipients: [lower(SENDER), lower(SUPPORT_A), lower(SUPPORT_B)],
    otherRecipients: [lower(SUPPORT_A), lower(SUPPORT_B)],
    ccStrings: [],
    ccUserIds: [],
    zendesk: {} as ZendeskClient,
    logger: collectingLogger(),
    startedAt: 1_000_000,
    ...over,
  }
}

function cacheOf(addresses = supportAddressesA): SupportAddressCache {
  return new SupportAddressCache(async () => addresses)
}

/** The inspector under test, with a frozen clock at the context's start time. */
function inspectorAt(cache: SupportAddressCache, now = 1_000_000) {
  return createTicketSplitInspector({ addressCache: cache, now: () => now })
}

const countOf = (calls: Call[], method: string): number => calls.filter(c => c.method === method).length

describe('applies — the bail-fast predicate (SPLT-01)', () => {
  it('is false for a single-recipient erindi and performs no I/O', () => {
    const inspector = inspectorAt(cacheOf())
    expect(inspector.applies(makeCtx({ otherRecipients: [lower(SUPPORT_A)] }))).toBe(false)
    expect(inspector.name).toBe(NAME)
  })

  it('is true from two recipients up', () => {
    const inspector = inspectorAt(cacheOf())
    expect(inspector.applies(makeCtx())).toBe(true)
    expect(inspector.applies(makeCtx({ otherRecipients: [] }))).toBe(false)
  })

  it('a single-recipient event costs ZERO client calls and ZERO cache loads', async () => {
    const loader = vi.fn(async () => supportAddressesA)
    const { zendesk, calls } = stubZendesk()
    const inspector = inspectorAt(new SupportAddressCache(loader))
    const ctx = makeCtx({ otherRecipients: [lower(SUPPORT_A)], zendesk })

    const results = await runInspectors(ctx, [inspector])

    expect(results).toEqual([{ inspector: NAME, outcome: 'skipped' }])
    expect(calls).toHaveLength(0)
    expect(loader).not.toHaveBeenCalled()
  })
})

describe('run — the decision tree before any write', () => {
  it('fewer than two SUPPORT matches is no_action, and the ticket is never fetched', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({ zendesk, otherRecipients: [lower(SUPPORT_A), lower(EXTERNAL_ADDRESS)] })

    const result = await inspectorAt(cacheOf()).run(ctx)

    expect(result).toEqual({
      inspector: NAME,
      outcome: 'no_action',
      detail: { reason: 'single_support_recipient' },
    })
    expect(calls).toHaveLength(0)
  })

  it('fetches the ticket exactly ONCE for the whole run', async () => {
    const { zendesk, calls } = stubZendesk()
    await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))
    expect(countOf(calls, 'getTicket')).toBe(1)
    expect(countOf(calls, 'getTicketComments')).toBe(1)
  })

  it('a ticket already tagged split_origin is no_action with zero writes', async () => {
    const { zendesk, calls } = stubZendesk({ ticket: { tags: ['split_origin', 'annad'] } })

    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result).toEqual({
      inspector: NAME,
      outcome: 'no_action',
      detail: { reason: 'already_split' },
    })
    expect(countOf(calls, 'createTicket')).toBe(0)
    expect(countOf(calls, 'addTicketComment')).toBe(0)
    expect(countOf(calls, 'addTicketTags')).toBe(0)
  })

  it('a missing ticket.recipient is resumable — viaToAddress is never used as a fallback', async () => {
    const { zendesk, calls } = stubZendesk({ ticket: { recipient: undefined } })

    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result.outcome).toBe('resumable')
    expect(countOf(calls, 'createTicket')).toBe(0)
    // viaToAddress held SUPPORT_B on ticket 171 — the OTHER recipient. Using it
    // would have created a duplicate on the address that already received the mail.
    expect(calls.some(c => JSON.stringify(c.args).includes(lower(SUPPORT_B)))).toBe(false)
  })

  it('a missing requester_id is resumable rather than a split authored by the wrong user', async () => {
    const { zendesk, calls } = stubZendesk({ ticket: { requester_id: undefined } })
    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))
    expect(result.outcome).toBe('resumable')
    expect(countOf(calls, 'createTicket')).toBe(0)
  })

  it('subtracts the receiving address: two matches, one extra, one split', async () => {
    const { zendesk, calls } = stubZendesk()
    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result.outcome).toBe('completed')
    expect(countOf(calls, 'createTicket')).toBe(1)
    const create = calls.find(c => c.method === 'createTicket')!
    expect((create.args[0] as Record<string, unknown>).recipient).toBe(lower(SUPPORT_B))
  })

  it('two extra support addresses produce exactly two splits', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({
      zendesk,
      otherRecipients: [lower(SUPPORT_A), lower(SUPPORT_B), lower(CC_SUPPORT)],
    })

    const result = await inspectorAt(cacheOf()).run(ctx)

    expect(result).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 2, failed: 0 },
    })
    expect(countOf(calls, 'createTicket')).toBe(2)
  })

  it('every extra address being the receiving one is no_action', async () => {
    const { zendesk, calls } = stubZendesk({ ticket: { recipient: lower(SUPPORT_A) } })
    // Both matches normalise to the receiving address.
    const ctx = makeCtx({ zendesk, otherRecipients: [lower(SUPPORT_A), ` ${SUPPORT_A} `] })

    const result = await inspectorAt(cacheOf()).run(ctx)

    expect(result).toEqual({
      inspector: NAME,
      outcome: 'no_action',
      detail: { reason: 'no_extra_support_recipients' },
    })
    expect(countOf(calls, 'createTicket')).toBe(0)
  })
})

describe('run — the split body source (SPLT-02)', () => {
  it('takes the first comment html_body and its author', async () => {
    const { zendesk, calls } = stubZendesk()
    await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    const body = calls.find(c => c.method === 'createTicket')!.args[0] as Record<string, unknown>
    expect(body.comment).toEqual({
      html_body: defaultComments[0].html_body,
      public: true,
      author_id: AUTHOR_ID,
    })
    expect(body.requester_id).toBe(REQUESTER_ID)
    expect(body.subject).toBe('Fyrirspurn um lóðamörk')
    expect(body.brand_id).toBe(BRAND_B)
  })

  it('falls back to the comment body, then to ticket.description', async () => {
    const noHtml = [{ ...defaultComments[0], html_body: undefined }]
    const { zendesk, calls } = stubZendesk({ comments: noHtml })
    await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))
    let body = calls.find(c => c.method === 'createTicket')!.args[0] as Record<string, unknown>
    expect((body.comment as { html_body: string }).html_body).toBe(defaultComments[0].body)

    const none = stubZendesk({ comments: [] })
    await inspectorAt(cacheOf()).run(makeCtx({ zendesk: none.zendesk }))
    body = none.calls.find(c => c.method === 'createTicket')!.args[0] as Record<string, unknown>
    expect((body.comment as { html_body: string }).html_body).toBe('Góðan dag, fyrsti liður')
    // No comment means no comment author either — the ticket requester stands in.
    expect((body.comment as { author_id: number }).author_id).toBe(REQUESTER_ID)
  })
})

describe('run — recipients in the note', () => {
  it('resolves end-user CCs and lists the FULL matched set, receiving address included', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({ zendesk, ccUserIds: [CC_USER_ID] })

    await inspectorAt(cacheOf()).run(ctx)

    expect(countOf(calls, 'getUsersMany')).toBe(1)
    const note = calls.find(c => c.method === 'addTicketComment')!.args[1] as string
    expect(note).toContain('Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:')
    expect(note).toContain(lower(SUPPORT_A))
    expect(note).toContain(lower(SUPPORT_B))
    expect(note).toContain('Afrit sent á:')
    expect(note).toContain('annar@borgari.test')
  })

  it('is best-effort about CCs: a failing user lookup still creates every split', async () => {
    const { zendesk, calls } = stubZendesk({
      throwOn: { getUsersMany: new Error('Zendesk API error: 404 - {"error":"RecordNotFound"}') },
    })
    const ctx = makeCtx({ zendesk, ccUserIds: [CC_USER_ID] })

    const result = await inspectorAt(cacheOf()).run(ctx)

    expect(result.outcome).toBe('completed')
    expect(countOf(calls, 'createTicket')).toBe(1)
    const note = calls.find(c => c.method === 'addTicketComment')!.args[1] as string
    expect(note).not.toContain('Afrit sent á:')
  })

  it('posts the note on each created split and once on the original', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({
      zendesk,
      otherRecipients: [lower(SUPPORT_A), lower(SUPPORT_B), lower(CC_SUPPORT)],
    })

    await inspectorAt(cacheOf()).run(ctx)

    const notes = calls.filter(c => c.method === 'addTicketComment')
    expect(notes).toHaveLength(3)
    expect(notes.slice(0, 2).map(n => n.args[0])).toEqual([9000, 9001])
    expect(notes[2].args[0]).toBe(TICKET_ID)
    expect(notes[2].args[1] as string).toContain('Þetta erindi varð einnig til sem miði:')
  })
})

describe('run — fail-closed brands and the fan-out cap (SPLT-08)', () => {
  it('skips an unresolved brand, records it, and continues with the rest', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({
      zendesk,
      otherRecipients: [lower(SUPPORT_A), lower(UNMAPPED_SUPPORT), lower(SUPPORT_B)],
    })

    const result = await inspectorAt(cacheOf()).run(ctx)

    expect(result).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 1, failed: 1 },
    })
    const created = calls.filter(c => c.method === 'createTicket')
    expect(created).toHaveLength(1)
    expect((created[0].args[0] as Record<string, unknown>).recipient).toBe(lower(SUPPORT_B))
    const originNote = calls.filter(c => c.method === 'addTicketComment').pop()!.args[1] as string
    expect(originNote).toContain('Ekki tókst að stofna erindi fyrir:')
    expect(originNote).toContain('vörumerki fannst ekki')
    expect(originNote).toContain(lower(UNMAPPED_SUPPORT))
  })

  it('creates the first ten and records the remainder as fanout_capped', async () => {
    const { zendesk, calls } = stubZendesk({ ticket: { recipient: MANY_SUPPORT[0] } })
    const ctx = makeCtx({ zendesk, otherRecipients: MANY_SUPPORT })

    const result = await inspectorAt(cacheOf(supportAddressesMany)).run(ctx)

    expect(MAX_SPLITS_PER_EVENT).toBe(10)
    expect(result).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 10, failed: 1 },
    })
    expect(countOf(calls, 'createTicket')).toBe(10)
    const originNote = calls.filter(c => c.method === 'addTicketComment').pop()!.args[1] as string
    expect(originNote).toContain('fjöldatakmörkum náð')
    expect(originNote).toContain(MANY_SUPPORT[11])
  })
})

describe('run — the external-id resume pre-flight (SPLT-05, SPLT-06)', () => {
  it('looks each accepted target up once BEFORE the loop, and a first delivery proceeds normally', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({
      zendesk,
      otherRecipients: [lower(SUPPORT_A), lower(SUPPORT_B), lower(CC_SUPPORT)],
    })

    const result = await inspectorAt(cacheOf()).run(ctx)

    expect(result.outcome).toBe('completed')
    expect(countOf(calls, 'getTicketByExternalId')).toBe(2)
    const firstCreateAt = calls.findIndex(c => c.method === 'createTicket')
    const lastLookupAt = calls.map(c => c.method).lastIndexOf('getTicketByExternalId')
    expect(lastLookupAt).toBeLessThan(firstCreateAt)
    expect(calls[lastLookupAt].args[0]).toBe(
      splitIdempotencyKey(ACCOUNT.key, TICKET_ID, lower(CC_SUPPORT))
    )
  })

  it('a redelivery that already created 8 of 10 performs 2 creates and posts 2 split notes', async () => {
    const targets = MANY_SUPPORT.slice(1, 11)
    const existing: Record<string, number> = {}
    targets.slice(0, 8).forEach((address, i) => {
      existing[splitIdempotencyKey(ACCOUNT.key, TICKET_ID, address)] = 7000 + i
    })
    const { zendesk, calls } = stubZendesk({ ticket: { recipient: MANY_SUPPORT[0] }, existing })
    const ctx = makeCtx({ zendesk, otherRecipients: MANY_SUPPORT.slice(0, 11) })

    const result = await inspectorAt(cacheOf(supportAddressesMany)).run(ctx)

    expect(result).toEqual({ inspector: NAME, outcome: 'completed', detail: { created: 10, failed: 0 } })
    expect(countOf(calls, 'createTicket')).toBe(2)
    // Ten notes would mean every skipped split was re-noted; two is the contract.
    const splitNotes = calls.filter(c => c.method === 'addTicketComment' && c.args[0] !== TICKET_ID)
    expect(splitNotes).toHaveLength(2)
    // The skipped splits are still named in the origin note, with the ids the lookups returned.
    const originNote = calls.filter(c => c.method === 'addTicketComment').pop()!.args[1] as string
    expect(originNote).toContain(`#7000 (${targets[0]})`)
  })

  it('a target already created is skipped BEFORE the deadline check, never refused for budget', async () => {
    const targets = [lower(SUPPORT_B), lower(CC_SUPPORT)]
    const existing: Record<string, number> = {
      [splitIdempotencyKey(ACCOUNT.key, TICKET_ID, targets[0])]: 7001,
      [splitIdempotencyKey(ACCOUNT.key, TICKET_ID, targets[1])]: 7002,
    }
    // The clock jumps past the deadline the moment the pre-flight finishes, so
    // every remaining step has zero budget. With the branch order correct both
    // targets are still recognised as created; with the deadline check first the
    // loop would break at the first one and report nothing created.
    let clock = 1_000_000
    const { zendesk, calls } = stubZendesk({
      existing,
      onCall: call => {
        if (call.method === 'getTicketComments') clock = 1_000_000 + SPLIT_DEADLINE_MS + 1
      },
    })
    const ctx = makeCtx({
      zendesk,
      otherRecipients: [lower(SUPPORT_A), lower(SUPPORT_B), lower(CC_SUPPORT)],
    })

    const result = await createTicketSplitInspector({
      addressCache: cacheOf(),
      now: () => clock,
    }).run(ctx)

    expect(result.outcome).toBe('resumable')
    expect(result.detail).toMatchObject({ created: 2 })
    expect(countOf(calls, 'createTicket')).toBe(0)
  })

  it('a throw from a pre-flight lookup is resumable with ZERO writes', async () => {
    const { zendesk, calls } = stubZendesk({
      throwOn: { getTicketByExternalId: new Error('Zendesk API error: 503 - upstream busy') },
    })

    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result.outcome).toBe('resumable')
    expect(countOf(calls, 'createTicket')).toBe(0)
    expect(countOf(calls, 'addTicketComment')).toBe(0)
    expect(countOf(calls, 'addTicketTags')).toBe(0)
  })
})

describe('run — create failures', () => {
  it('a 409 is permanent: named in the origin note, and the run still completes', async () => {
    const { zendesk, calls } = stubZendesk({
      createResult: () => new Error('Zendesk API error: 409 - {"error":"Conflict"}'),
    })

    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result).toEqual({ inspector: NAME, outcome: 'completed', detail: { created: 0, failed: 1 } })
    const originNote = calls.filter(c => c.method === 'addTicketComment').pop()!.args[1] as string
    expect(originNote).toContain('varanleg villa frá Zendesk')
    expect(originNote).toContain('409')
    // Completed means the resume marker IS written — SPLT-08.
    expect(countOf(calls, 'addTicketTags')).toBe(1)
  })

  it('a 429 aborts as rate_limited with no origin note and no split_origin tag', async () => {
    const { zendesk, calls } = stubZendesk({
      createResult: () => new Error('Zendesk API error: 429 - {"retry_after":17}'),
    })

    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result.outcome).toBe('rate_limited')
    expect(result.detail).toMatchObject({ retry_after: 17 })
    expect(countOf(calls, 'addTicketTags')).toBe(0)
    expect(calls.filter(c => c.method === 'addTicketComment' && c.args[0] === TICKET_ID)).toHaveLength(0)
  })

  it('a 500 aborts as resumable with no completion markers', async () => {
    const { zendesk, calls } = stubZendesk({
      createResult: () => new Error('Zendesk API error: 500 - {"error":"boom"}'),
    })

    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result.outcome).toBe('resumable')
    expect(countOf(calls, 'addTicketTags')).toBe(0)
  })

  it('a failing split note aborts the run as resumable — the marker is not written', async () => {
    const { zendesk, calls } = stubZendesk({
      throwOn: { addTicketComment: new Error('Zendesk API error: 502 - gateway') },
    })

    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    expect(result.outcome).toBe('resumable')
    expect(countOf(calls, 'createTicket')).toBe(1)
    expect(countOf(calls, 'addTicketTags')).toBe(0)
  })
})

describe('run — the deadline and the per-call timeout (T-10-09)', () => {
  it('budgets every wire call at min(SPLIT_CALL_TIMEOUT_MS, remaining)', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({ zendesk, ccUserIds: [CC_USER_ID] })

    await inspectorAt(cacheOf()).run(ctx)

    const timeouts = calls.map(call => {
      const last = call.args[call.args.length - 1] as { timeoutMs?: number }
      return { method: call.method, timeoutMs: last?.timeoutMs }
    })
    expect(timeouts.every(t => t.timeoutMs === SPLIT_CALL_TIMEOUT_MS)).toBe(true)
    expect(new Set(timeouts.map(t => t.method))).toEqual(
      new Set([
        'getTicket',
        'getTicketComments',
        'getUsersMany',
        'getTicketByExternalId',
        'createTicket',
        'addTicketComment',
        'addTicketTags',
      ])
    )
  })

  it('shrinks the per-call timeout to what is left of the run budget', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({ zendesk, startedAt: 1_000_000 - (SPLIT_DEADLINE_MS - 500) })

    await inspectorAt(cacheOf()).run(ctx)

    expect((calls[0].args[1] as { timeoutMs: number }).timeoutMs).toBe(500)
  })

  it('never hands a zero or negative timeout to a call — AbortSignal.timeout(0) aborts at once', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({ zendesk, startedAt: 1_000_000 - SPLIT_DEADLINE_MS + 1 })

    await inspectorAt(cacheOf()).run(ctx)

    expect((calls[0].args[1] as { timeoutMs: number }).timeoutMs).toBe(1)
  })

  it('an exhausted budget stops the run BEFORE issuing a call', async () => {
    const { zendesk, calls } = stubZendesk()
    const ctx = makeCtx({ zendesk, startedAt: 1_000_000 - SPLIT_DEADLINE_MS })

    const result = await inspectorAt(cacheOf()).run(ctx)

    expect(result.outcome).toBe('resumable')
    expect(calls).toHaveLength(0)
  })

  it('stops mid-loop once the deadline passes, writing no origin note and no tag', async () => {
    let clock = 1_000_000
    const { zendesk, calls } = stubZendesk({
      ticket: { recipient: MANY_SUPPORT[0] },
      // Each create burns 2 s of the 9 s budget.
      onCall: call => { if (call.method === 'createTicket') clock += 2000 },
    })
    const ctx = makeCtx({ zendesk, otherRecipients: MANY_SUPPORT.slice(0, 11) })

    const result = await createTicketSplitInspector({
      addressCache: cacheOf(supportAddressesMany),
      now: () => clock,
    }).run(ctx)

    expect(result.outcome).toBe('resumable')
    expect(countOf(calls, 'createTicket')).toBeLessThan(10)
    expect(countOf(calls, 'addTicketTags')).toBe(0)
    expect(calls.filter(c => c.method === 'addTicketComment' && c.args[0] === TICKET_ID)).toHaveLength(0)
  })
})

describe('run — the completion markers are written LAST (SPLT-05)', () => {
  it('posts the origin note and then split_origin as the final call', async () => {
    const { zendesk, calls } = stubZendesk()
    await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))

    const last = calls[calls.length - 1]
    expect(last.method).toBe('addTicketTags')
    expect(last.args[0]).toBe(TICKET_ID)
    expect(last.args[1]).toEqual(['split_origin'])
    expect(calls[calls.length - 2].method).toBe('addTicketComment')
    expect(calls[calls.length - 2].args[0]).toBe(TICKET_ID)
  })

  it('a failing tag write leaves the run resumable rather than silently complete', async () => {
    const { zendesk } = stubZendesk({
      throwOn: { addTicketTags: new Error('Zendesk API error: 503 - busy') },
    })
    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))
    expect(result.outcome).toBe('resumable')
  })
})

describe('run — nothing escapes unclassified, and nothing leaks (T-10-11, T-10-11b)', () => {
  const leaky = 'Zendesk API error: 500 - {"description":"kennitala 0101801234 og netfang borgari@borgari.test"}'

  it('classifies a throw from the address-cache load without leaking the upstream body', async () => {
    const logger = collectingLogger()
    const { zendesk } = stubZendesk()
    const cache = new SupportAddressCache(async () => { throw new Error(leaky) })

    const result = await inspectorAt(cache).run(makeCtx({ zendesk, logger }))

    expect(result.inspector).toBe(NAME)
    expect(result.outcome).toBe('resumable')
    expect(JSON.stringify(result)).not.toContain('kennitala')
    expect(JSON.stringify(logger.entries)).not.toContain('kennitala')
  })

  it('classifies a throw from the ticket fetch and keeps the status only', async () => {
    const { zendesk } = stubZendesk({ throwOn: { getTicket: new Error(leaky) } })
    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))
    expect(result.outcome).toBe('resumable')
    expect(result.error).toContain('500')
    expect(result.error).not.toContain('kennitala')
  })

  it('classifies a 429 from a non-create call as rate_limited', async () => {
    const { zendesk } = stubZendesk({
      throwOn: { getTicketComments: new Error('Zendesk API error: 429 - slow down') },
    })
    const result = await inspectorAt(cacheOf()).run(makeCtx({ zendesk }))
    expect(result.outcome).toBe('rate_limited')
  })

  it('logs only ticket ids, counts and reason codes — never an address, subject or body', async () => {
    const logger = collectingLogger()
    const { zendesk } = stubZendesk()
    const ctx = makeCtx({ zendesk, logger, ccUserIds: [CC_USER_ID] })

    await inspectorAt(cacheOf()).run(ctx)

    const serialised = JSON.stringify(logger.entries)
    for (const secret of [
      lower(SUPPORT_A),
      lower(SUPPORT_B),
      'stofnun.test',
      'borgari',
      'Fyrirspurn',
      'Góðan dag',
      String(BRAND_A),
      String(BRAND_B),
    ]) {
      expect(serialised).not.toContain(secret)
    }
    expect(logger.entries.length).toBeGreaterThan(0)
  })
})
