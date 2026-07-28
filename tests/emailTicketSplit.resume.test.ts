/**
 * Crash-resume, idempotency determinism, the deadline and the fan-out cap.
 *
 * The load-bearing piece of this file is the in-memory Zendesk double below.
 * It models BOTH idempotency layers SEPARATELY, because the whole point of the
 * design is that they are not the same thing:
 *
 *   - `window`      — `Idempotency-Key` → ticket id. Zendesk's ~2 h replay
 *                     window, probe-confirmed live on d3v-vertis (replay →
 *                     `x-idempotency-lookup: hit`, same ticket id, no
 *                     duplicate). It is CLEARABLE here, which is how a test
 *                     simulates the window lapsing.
 *   - `externalIds` — `external_id` → ticket id. DURABLE, and what the
 *                     pre-flight reads back. This is what still holds after the
 *                     window has gone.
 *
 * A stub that merely returned what the test told it to would make every
 * assertion here circular. This double actually creates tickets, actually
 * dedupes on the key, and answers `getTicketByExternalId` out of its own map —
 * so "no fourth ticket" is a statement about its ticket store, not about a
 * canned return value.
 */

import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  createTicketSplitInspector,
  MAX_SPLITS_PER_EVENT,
  SPLIT_DEADLINE_MS,
} from '../src/services/email/inspectors/ticketSplit/index.js'
import { splitIdempotencyKey } from '../src/services/email/inspectors/ticketSplit/split.js'
import { createEmailRoutes } from '../src/services/email/routes.js'
import { EmailAccountStore } from '../src/services/email/accounts.js'
import { SupportAddressCache } from '../src/services/email/addressCache.js'
import {
  SIGNATURE_HEADER,
  SIGNATURE_TIMESTAMP_HEADER,
} from '../src/platform/webhookAuth.js'
import type { BaseRequest } from '../src/platform/http/routes.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type {
  AttachmentsResult,
  Logger,
  ZendeskAttachment,
  ZendeskAudit,
  ZendeskComment,
  ZendeskTicket,
} from '../src/platform/types.js'
import type { EmailAccountConfig, EmailContext, InspectorResult } from '../src/services/email/types.js'
import {
  auditTenSupportTargets,
  auditThreeSupportRecipients,
  auditTwelveSupportRecipients,
  MANY_SUPPORT,
  MANY_SUPPORT_13,
  SENDER,
  supportAddressesMany,
  supportAddressesMany13,
} from './fixtures/emailAudits.js'

// SYNTHETIC, TEST-ONLY credentials.
const SECRET_A = 'sA7kX2mNpQ4vR6jL8cY1bT3fH5gD0eWq'
const TOKEN_A = 'aT9xR4mK7nQ2vL5jW8pY6cB3fH1gD0eZ'

const ACCOUNT: EmailAccountConfig = {
  key: 'acct-a',
  name: 'Account A',
  auth: { type: 'api_token' },
  zendesk: { subdomain: 'sub-a', email: 'agent@example.test', apiToken: TOKEN_A, webhookSecret: SECRET_A },
}

const NAME = 'ticket-split'
const REQUESTER_ID = 8801
const AUTHOR_ID = 8802
const SUBJECT = 'Fyrirspurn um lóðamörk'
const START = 1_000_000

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

const comments: ZendeskComment[] = [
  {
    id: 1,
    public: true,
    author_id: AUTHOR_ID,
    created_at: '2026-07-28T09:00:00Z',
    html_body: '<p>Góðan dag</p>',
    body: 'Góðan dag',
  },
]

/**
 * Phase 11 additions to this file are ADDITIVE. Every Phase 10 case below uses
 * the attachment-free `comments` fixture above, so the orchestrator's
 * `comments[0].attachments` guard keeps their call sequences byte-identical —
 * no existing case was edited.
 */
function attachment(name: string, size = 1024): ZendeskAttachment {
  return {
    id: 600 + name.length,
    file_name: name,
    content_url: `https://sub-a.zendesk.com/attachments/${encodeURIComponent(name)}`,
    content_type: 'application/pdf',
    size,
  }
}

/** Two ordinary citizen documents. */
const TWO_FILES = [attachment('umsokn.pdf'), attachment('fylgiskjal.pdf')]

/**
 * The SC-4 worst case: the cap-shaped set — `DEFAULT_MAX_ATTACHMENT_FILES`
 * files whose DECLARED sizes sum to `DEFAULT_MAX_ATTACHMENT_BYTES`. The bytes
 * are declared rather than materialised: enforcing them is the platform layer's
 * job and `tests/zendesk.test.ts` already pins it, while allocating 5 MB of
 * buffers here would only slow the suite down.
 */
const CAP_SHAPED_FILES = Array.from({ length: 8 }, (_, i) =>
  attachment(`fylgiskjal-${i + 1}.pdf`, 655_360)
)

interface Call {
  method: string
  args: unknown[]
  /** What the double actually answered — recorded, not asserted into existence. */
  result?: unknown
  /** The double's OWN external-id index at the moment of a lookup. */
  knownExternalIds?: string[]
}

interface FakeOptions {
  audit: ZendeskAudit
  ticketId: number
  /** The authoritative receiving address, as `ticket.recipient` reports it. */
  recipient: string
  /** Return an Error to make Zendesk answer the Nth create with it. */
  onCreate?: (recipient: string, ordinal: number) => Error | undefined
  throwOn?: Partial<Record<string, Error>>
  onCall?: (call: Call) => void
  /** Attachments on `comments[0]`. Absent ⇒ the Phase 10 attachment-free shape. */
  attachments?: ZendeskAttachment[]
  /** Return an Error to make the Nth `uploadAttachment` of the process throw. */
  onUpload?: (ordinal: number) => Error | undefined
}

const conflict = (): Error =>
  new Error('Zendesk API error: 409 - {"error":"RecordInvalid","description":"External id has already been taken"}')

/** One Zendesk account's state, surviving across deliveries of the same event. */
class FakeZendesk {
  readonly calls: Call[] = []
  /** Idempotency-Key → ticket id. The 2 h window; `lapseIdempotencyWindow` clears it. */
  readonly window = new Map<string, number>()
  /** external_id → ticket id. Durable. */
  readonly externalIds = new Map<string, number>()
  /** Every ticket this double has created, by id. */
  readonly splits = new Map<number, { id: number; externalId: string; recipient: string }>()
  /** external_ids written by a CONCURRENT delivery that this one cannot see yet. */
  readonly invisible = new Set<string>()
  readonly originTags: string[] = []
  createCount = 0
  uploadCount = 0
  private tokenSeq = 0
  private nextId = 9000

  constructor(private readonly opts: FakeOptions) {}

  private record(method: string, args: unknown[], extra: Partial<Call> = {}): void {
    const call: Call = { method, args, ...extra }
    this.calls.push(call)
    this.opts.onCall?.(call)
    const failure = this.opts.throwOn?.[method]
    if (failure) throw failure
  }

  /** Simulate the ~2 h replay window lapsing. The external-id index is UNTOUCHED. */
  lapseIdempotencyWindow(): void {
    this.window.clear()
  }

  /** Model a ticket a concurrent delivery created whose external_id is not visible yet. */
  createInvisible(recipient: string): number {
    const externalId = splitIdempotencyKey(ACCOUNT.key, this.opts.ticketId, recipient)
    const id = this.nextId++
    this.splits.set(id, { id, externalId, recipient })
    this.externalIds.set(externalId, id)
    this.invisible.add(externalId)
    return id
  }

  count(method: string, from = 0): number {
    return this.calls.slice(from).filter(c => c.method === method).length
  }

  callsOf(method: string, from = 0): Call[] {
    return this.calls.slice(from).filter(c => c.method === method)
  }

  /** `(body, opts)` of every recorded create — the header proof reads this. */
  createCalls(from = 0): { body: Record<string, unknown>; opts: { idempotencyKey?: string } }[] {
    return this.callsOf('createTicket', from).map(c => ({
      body: c.args[0] as Record<string, unknown>,
      opts: c.args[1] as { idempotencyKey?: string },
    }))
  }

  /** The `uploads` array of a recorded create body, or undefined when absent. */
  static uploadsOf(body: Record<string, unknown>): string[] | undefined {
    return (body.comment as { uploads?: string[] }).uploads
  }

  /** Notes posted on the ORIGINAL ticket, i.e. origin notes. */
  originNotes(from = 0): string[] {
    return this.callsOf('addTicketComment', from)
      .filter(c => c.args[0] === this.opts.ticketId)
      .map(c => String(c.args[1]))
  }

  /** Notes posted on a SPLIT ticket. */
  splitNotes(from = 0): Call[] {
    return this.callsOf('addTicketComment', from).filter(c => c.args[0] !== this.opts.ticketId)
  }

  get client(): ZendeskClient {
    const self = this
    return {
      async getTicketAudits(ticketId: number, o: Record<string, unknown> = {}) {
        self.record('getTicketAudits', [ticketId, o])
        return [self.opts.audit]
      },
      async getTicket(ticketId: number, o: { timeoutMs?: number } = {}) {
        self.record('getTicket', [ticketId, o])
        return {
          id: ticketId,
          subject: SUBJECT,
          status: 'new',
          created_at: '2026-07-28T09:00:00Z',
          recipient: self.opts.recipient,
          requester_id: REQUESTER_ID,
          tags: [...self.originTags],
          description: 'Góðan dag',
        } as ZendeskTicket
      },
      async getTicketComments(ticketId: number, o: { timeoutMs?: number } = {}) {
        self.record('getTicketComments', [ticketId, o])
        return self.opts.attachments
          ? [{ ...comments[0], attachments: self.opts.attachments }]
          : comments
      },
      async fetchAttachments(
        cs: ZendeskComment[],
        o: { maxFiles?: number; maxTotalBytes?: number } = {}
      ): Promise<AttachmentsResult> {
        self.record('fetchAttachments', [cs, o])
        const all = cs.flatMap(c => c.attachments ?? [])
        const downloaded = all.slice(0, o.maxFiles ?? 50).map(a => ({
          filename: a.file_name,
          contentType: a.content_type,
          size: a.size,
          data: Buffer.from(`bytes:${a.file_name}`),
        }))
        Object.defineProperty(downloaded, 'failed', {
          value: all.slice(o.maxFiles ?? 50).map(a => ({
            filename: a.file_name,
            reason: 'file count limit reached',
          })),
          enumerable: false,
          configurable: true,
          writable: true,
        })
        return downloaded as AttachmentsResult
      },
      async uploadAttachment(
        data: Buffer,
        filename: string,
        contentType: string,
        o: { token?: string; timeoutMs?: number } = {}
      ): Promise<string> {
        self.record('uploadAttachment', [data, filename, contentType, o])
        const failure = self.opts.onUpload?.(++self.uploadCount)
        if (failure) throw failure
        // A `?token=` request answers with that SAME token — which is what
        // makes one bundling sequence exactly one token.
        return o.token ?? `tok-${++self.tokenSeq}`
      },
      async getTicketByExternalId(externalId: string, o: { timeoutMs?: number } = {}) {
        // The answer comes out of the double's OWN index, and the index as it
        // stood at this instant is recorded alongside the call — so a test can
        // prove a `null` was a genuine miss rather than a canned reply.
        const known = [...self.externalIds.keys()].filter(k => !self.invisible.has(k))
        const id = self.invisible.has(externalId) ? undefined : self.externalIds.get(externalId)
        const result = id === undefined ? null : { id }
        self.record('getTicketByExternalId', [externalId, o], { result, knownExternalIds: known })
        return result
      },
      async createTicket(
        body: Record<string, unknown>,
        o: { idempotencyKey?: string; timeoutMs?: number } = {}
      ) {
        const ordinal = ++self.createCount
        const recipient = String(body.recipient)
        const externalId = String(body.external_id)
        const failure = self.opts.onCreate?.(recipient, ordinal)
        // Recorded BEFORE the throw: the crashed run's attempted key and
        // external_id are what the determinism assertions compare against.
        self.record('createTicket', [body, o])
        if (failure) throw failure

        // The 2 h replay window: the same key answers with the same ticket and
        // creates nothing. This is the layer that lapses.
        const key = o.idempotencyKey
        const replayed = key === undefined ? undefined : self.window.get(key)
        if (replayed !== undefined) return { id: replayed } as ZendeskTicket

        const id = self.nextId++
        self.splits.set(id, { id, externalId, recipient })
        if (key !== undefined) self.window.set(key, id)
        self.externalIds.set(externalId, id)
        return { id } as ZendeskTicket
      },
      async addTicketComment(ticketId: number, body: string, o: { timeoutMs?: number } = {}) {
        self.record('addTicketComment', [ticketId, body, o])
      },
      async addTicketTags(ticketId: number, tags: string[], o: { timeoutMs?: number } = {}) {
        self.record('addTicketTags', [ticketId, tags, o])
        if (ticketId === self.opts.ticketId) self.originTags.push(...tags)
      },
      async getUsersMany(ids: number[], o: { timeoutMs?: number } = {}) {
        self.record('getUsersMany', [ids, o])
        return []
      },
    } as unknown as ZendeskClient
  }
}

const cacheOf = (addresses = supportAddressesMany): SupportAddressCache =>
  new SupportAddressCache(async () => addresses)

/** Everything on the envelope except the sender, as the context derives it. */
function recipientsOf(audit: ZendeskAudit): string[] {
  return (audit.via!.source!.from!.original_recipients ?? [])
    .map(a => a.trim().toLowerCase())
    .filter(a => a !== SENDER.toLowerCase())
}

function makeCtx(fake: FakeZendesk, audit: ZendeskAudit, over: Partial<EmailContext> = {}): EmailContext {
  return {
    account: ACCOUNT,
    ticketId: audit.ticket_id!,
    createAudit: audit,
    sender: SENDER.toLowerCase(),
    viaToAddress: null,
    originalRecipients: [SENDER.toLowerCase(), ...recipientsOf(audit)],
    otherRecipients: recipientsOf(audit),
    ccStrings: [],
    ccUserIds: [],
    zendesk: fake.client,
    logger: silentLogger,
    startedAt: START,
    ...over,
  }
}

/** A signed POST /v1/email-events through the REAL route table. */
async function deliverOverHttp(
  fake: FakeZendesk,
  cache: SupportAddressCache,
  ticketId: number
): Promise<InspectorResult> {
  const routes = createEmailRoutes({
    store: new EmailAccountStore([ACCOUNT]),
    logger: silentLogger,
    addressCache: cache,
    zendeskFactory: () => fake.client,
  })
  const payload = { account: ACCOUNT.key, ticket_id: ticketId }
  const rawBody = JSON.stringify(payload)
  const timestamp = new Date().toISOString()
  const req: BaseRequest = {
    body: payload,
    rawBody,
    headers: {
      [SIGNATURE_HEADER]: createHmac('sha256', SECRET_A).update(timestamp + rawBody).digest('base64'),
      [SIGNATURE_TIMESTAMP_HEADER]: timestamp,
    },
  }
  const res = await routes[0].handler(req)
  const results = (res.body as { results?: InspectorResult[] }).results ?? []
  return results[0]
}

const keyFor = (ticketId: number, address: string): string =>
  splitIdempotencyKey(ACCOUNT.key, ticketId, address)

// ─── Crash at split 3 of 3, then redeliver ──────────────────────────────────

describe('crash between split 2 and split 3, then a redelivery (SPLT-05, SPLT-06)', () => {
  const TICKET = auditThreeSupportRecipients.ticket_id!
  const RECEIVING = MANY_SUPPORT[0]
  const TARGETS = MANY_SUPPORT.slice(1, 4)

  function scenario() {
    let failThirdCreate = true
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: RECEIVING,
      onCreate: (_recipient, ordinal) =>
        failThirdCreate && ordinal === 3
          ? new Error('Zendesk API error: 503 - upstream unavailable')
          : undefined,
    })
    return { fake, cache: cacheOf(), heal: () => { failThirdCreate = false } }
  }

  it('the crashed run is resumable, has two splits, and wrote NO completion marker', async () => {
    const { fake, cache } = scenario()

    const result = await deliverOverHttp(fake, cache, TICKET)

    expect(result.outcome).toBe('resumable')
    expect(result.detail).toMatchObject({ created: 2 })
    expect(fake.splits.size).toBe(2)
    // Return-value assertions cannot see a marker written too early — these can.
    expect(fake.originNotes()).toHaveLength(0)
    expect(fake.count('addTicketTags')).toBe(0)
    expect(fake.originTags).toEqual([])
  })

  it('the redelivery creates ONE ticket and notes ONE split — the other two are neither re-created nor re-noted', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    const mark = fake.calls.length

    const result = await deliverOverHttp(fake, cache, TICKET)

    expect(result.outcome).toBe('completed')
    expect(fake.count('createTicket', mark)).toBe(1)
    expect(fake.splitNotes(mark)).toHaveLength(1)
    const created = fake.callsOf('createTicket', mark)[0].args[0] as Record<string, unknown>
    expect(created.recipient).toBe(TARGETS[2])
  })

  it('yields exactly three distinct split ids, one per address', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    await deliverOverHttp(fake, cache, TICKET)

    // Both sets are asserted: a duplicate on one address plus a miss on another
    // would cancel out in a bare count.
    expect(new Set([...fake.splits.values()].map(s => s.id)).size).toBe(3)
    expect(new Set([...fake.splits.values()].map(s => s.recipient))).toEqual(new Set(TARGETS))
  })

  it('looks each accepted target up once per delivery, and an unknown key is a genuine miss', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    expect(fake.count('getTicketByExternalId')).toBe(3)

    // The third target's lookup on the FIRST delivery: nothing had been created
    // for it, so the double's own index did not hold the key and the recorded
    // answer was null. Both halves are asserted — the recorded call and the map.
    const missed = fake
      .callsOf('getTicketByExternalId')
      .find(c => c.args[0] === keyFor(TICKET, TARGETS[2]))!
    expect(missed.result).toBeNull()
    expect(missed.knownExternalIds).not.toContain(missed.args[0])

    heal()
    const mark = fake.calls.length
    await deliverOverHttp(fake, cache, TICKET)
    expect(fake.count('getTicketByExternalId', mark)).toBe(3)
    // On the redelivery the first two are HITS out of the same index.
    const hits = fake
      .callsOf('getTicketByExternalId', mark)
      .filter(c => c.knownExternalIds!.includes(String(c.args[0])))
    expect(hits).toHaveLength(2)
    expect(hits.every(c => c.result !== null)).toBe(true)
  })

  it('sends an identical Idempotency-Key and external_id for a recipient across both runs', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    await deliverOverHttp(fake, cache, TICKET)

    // The third target was ATTEMPTED on the crashed run and CREATED on the
    // resumed one, so it is the recipient both runs recorded a create for.
    const attempts = fake.callsOf('createTicket').filter(c => {
      const body = c.args[0] as Record<string, unknown>
      return body.recipient === TARGETS[2]
    })
    expect(attempts).toHaveLength(2)
    const keys = attempts.map(c => (c.args[1] as { idempotencyKey?: string }).idempotencyKey)
    const externals = attempts.map(c => (c.args[0] as Record<string, unknown>).external_id)
    expect(new Set(keys).size).toBe(1)
    expect(new Set(externals).size).toBe(1)
    expect(keys[0]).toBe(keyFor(TICKET, TARGETS[2]))
    // The header and the durable field are the SAME value by construction.
    expect(externals[0]).toBe(keys[0])
  })

  it('writes split_origin and exactly one origin note naming all three splits', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    await deliverOverHttp(fake, cache, TICKET)

    expect(fake.originTags).toEqual(['split_origin'])
    const notes = fake.originNotes()
    expect(notes).toHaveLength(1)
    for (const split of fake.splits.values()) {
      expect(notes[0]).toContain(`#${split.id} (${split.recipient})`)
    }
    expect(notes[0]).toContain('Þetta erindi varð einnig til sem miði:')
  })

  it('a third delivery after completion is no_action already_split with zero writes', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    await deliverOverHttp(fake, cache, TICKET)
    const mark = fake.calls.length

    const result = await deliverOverHttp(fake, cache, TICKET)

    expect(result).toEqual({
      inspector: NAME,
      outcome: 'no_action',
      detail: { reason: 'already_split' },
    })
    expect(fake.count('createTicket', mark)).toBe(0)
    expect(fake.count('addTicketComment', mark)).toBe(0)
    expect(fake.count('addTicketTags', mark)).toBe(0)
    expect(fake.splits.size).toBe(3)
  })

  it('a pre-flight lookup that throws is resumable with ZERO writes', async () => {
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: RECEIVING,
      throwOn: { getTicketByExternalId: new Error('Zendesk API error: 503 - upstream busy') },
    })

    const result = await deliverOverHttp(fake, cacheOf(), TICKET)

    expect(result.outcome).toBe('resumable')
    expect(fake.count('createTicket')).toBe(0)
    expect(fake.count('addTicketComment')).toBe(0)
    expect(fake.count('addTicketTags')).toBe(0)
    expect(fake.splits.size).toBe(0)
  })
})

// ─── The two idempotency layers, told apart ─────────────────────────────────

describe('the durable external_id, not the 2 h header window, is what stops a duplicate', () => {
  const TICKET = auditThreeSupportRecipients.ticket_id!

  it('a redelivery after the window has lapsed still creates no fourth ticket', async () => {
    // The first delivery creates all three splits and then fails on the TAG,
    // so no `split_origin` exists and the redelivery genuinely re-enters the
    // fan-out rather than bailing at the entry guard.
    let failTag = true
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: MANY_SUPPORT[0],
      throwOn: {},
      onCall: call => {
        if (failTag && call.method === 'addTicketTags') {
          throw new Error('Zendesk API error: 502 - gateway')
        }
      },
    })
    const cache = cacheOf()

    const first = await deliverOverHttp(fake, cache, TICKET)
    expect(first.outcome).toBe('resumable')
    expect(fake.splits.size).toBe(3)
    expect(fake.originTags).toEqual([])

    // Two hours pass. The header can protect nothing now; only the durable
    // external_id index survives.
    fake.lapseIdempotencyWindow()
    expect(fake.window.size).toBe(0)
    expect(fake.externalIds.size).toBe(3)
    failTag = false
    const mark = fake.calls.length

    const second = await deliverOverHttp(fake, cache, TICKET)

    expect(second.outcome).toBe('completed')
    // The pre-flight converted every target into a skip: no create was issued
    // at all, so the lapsed window was never even consulted.
    expect(fake.count('createTicket', mark)).toBe(0)
    expect(fake.splits.size).toBe(3)
    expect(fake.originTags).toEqual(['split_origin'])
  })

  it('two interleaved deliveries: the loser is answered 409, named in the note, and no duplicate exists', async () => {
    const TARGETS = MANY_SUPPORT.slice(1, 4)
    const contested = TARGETS[1]
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: MANY_SUPPORT[0],
      // The winning delivery already created this split; Zendesk answers our
      // create for the same external_id with 409.
      onCreate: recipient => (recipient === contested ? conflict() : undefined),
    })
    // …and its external_id is not visible to us yet, which is precisely the
    // interleaving the pre-flight deliberately does not cover.
    const winnerId = fake.createInvisible(contested)

    const result = await deliverOverHttp(fake, cacheOf(), TICKET)

    expect(result.outcome).toBe('completed')
    const lookup = fake
      .callsOf('getTicketByExternalId')
      .find(c => c.args[0] === keyFor(TICKET, contested))!
    expect(lookup.result).toBeNull()

    const note = fake.originNotes()[0]
    expect(note).toContain('Ekki tókst að stofna erindi fyrir:')
    expect(note).toContain(contested)
    expect(note).toContain('varanleg villa frá Zendesk')

    // Exactly one ticket carries that external_id — the winner's.
    const forContested = [...fake.splits.values()].filter(s => s.recipient === contested)
    expect(forContested.map(s => s.id)).toEqual([winnerId])
    expect(fake.originTags).toEqual(['split_origin'])
  })
})

// ─── Aborts that must leave no marker ───────────────────────────────────────

describe('abort paths write no split_origin', () => {
  const TICKET = auditThreeSupportRecipients.ticket_id!

  it('a rate-limited create aborts the run and surfaces the upstream backoff hint', async () => {
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: MANY_SUPPORT[0],
      onCreate: () => new Error('Zendesk API error: 429 - {"retry_after":17}'),
    })

    const result = await deliverOverHttp(fake, cacheOf(), TICKET)

    expect(result.outcome).toBe('rate_limited')
    expect(result.detail).toMatchObject({ retry_after: 17, created: 0 })
    expect(fake.count('addTicketTags')).toBe(0)
    expect(fake.originNotes()).toHaveLength(0)
  })

  it('a deadline reached after the first split never attempts the second', async () => {
    let clock = START
    let creates = 0
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: MANY_SUPPORT[0],
      onCall: call => {
        if (call.method === 'createTicket') {
          creates += 1
          if (creates === 1) clock = START + SPLIT_DEADLINE_MS + 1
        }
      },
    })

    const result = await createTicketSplitInspector({
      addressCache: cacheOf(),
      now: () => clock,
    }).run(makeCtx(fake, auditThreeSupportRecipients))

    expect(result.outcome).toBe('resumable')
    expect(result.detail).toMatchObject({ reason: 'deadline', created: 1 })
    expect(fake.count('createTicket')).toBe(1)
    expect(fake.count('addTicketTags')).toBe(0)
    expect(fake.originNotes()).toHaveLength(0)
    expect(fake.originTags).toEqual([])
  })
})

// ─── The fan-out cap ────────────────────────────────────────────────────────

describe('twelve extra support addresses hit the cap and the remainder is NAMED', () => {
  const TICKET = auditTwelveSupportRecipients.ticket_id!

  it('creates exactly ten and names the other two as fjöldatakmörkum náð', async () => {
    const fake = new FakeZendesk({
      audit: auditTwelveSupportRecipients,
      ticketId: TICKET,
      recipient: MANY_SUPPORT_13[0],
    })

    const result = await deliverOverHttp(fake, cacheOf(supportAddressesMany13), TICKET)

    expect(MAX_SPLITS_PER_EVENT).toBe(10)
    expect(result).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 10, failed: 2 },
    })
    expect(fake.count('createTicket')).toBe(10)
    expect(fake.splits.size).toBe(10)
    const note = fake.originNotes()[0]
    expect(note).toContain('Ekki tókst að stofna erindi fyrir:')
    for (const capped of MANY_SUPPORT_13.slice(11)) {
      expect(note).toContain(`${capped} (fjöldatakmörkum náð)`)
    }
    // A capped target is never written to.
    const written = fake.callsOf('createTicket').map(c => (c.args[0] as Record<string, unknown>).recipient)
    for (const capped of MANY_SUPPORT_13.slice(11)) expect(written).not.toContain(capped)
  })
})

// ─── The composed proof: a deadline cannot livelock an event ────────────────

describe('COMPOSED — deadline at target 8 of 10, then a redelivery that finishes (SPLT-05, SPLT-06)', () => {
  const TICKET = auditTenSupportTargets.ticket_id!
  const TARGETS = MANY_SUPPORT.slice(1, 11)

  it('deadlines at eight, resumes cheaply, and completes with ten distinct splits', async () => {
    let clock = START
    let creates = 0
    const fake = new FakeZendesk({
      audit: auditTenSupportTargets,
      ticketId: TICKET,
      recipient: MANY_SUPPORT[0],
      onCall: call => {
        if (call.method === 'createTicket') {
          creates += 1
          if (creates === 8) clock = START + SPLIT_DEADLINE_MS + 1
        }
      },
    })
    const cache = cacheOf()

    // ── First delivery: the budget runs out part-way through the fan-out.
    const first = await createTicketSplitInspector({ addressCache: cache, now: () => clock }).run(
      makeCtx(fake, auditTenSupportTargets)
    )

    expect(first.outcome).toBe('resumable')
    expect(first.detail).toMatchObject({ reason: 'deadline', created: 8 })
    expect(fake.splits.size).toBe(8)
    expect(fake.originNotes()).toHaveLength(0)
    expect(fake.originTags).toEqual([])

    // ── Second delivery, fresh clock. WITHOUT the external-id pre-flight this
    //    run would replay all eight completed targets, spend its whole budget
    //    doing so, and never reach targets 9 and 10 — the same event deadlining
    //    forever. THIS is the assertion the whole design turns on.
    const mark = fake.calls.length
    const second = await createTicketSplitInspector({ addressCache: cache, now: () => START }).run(
      makeCtx(fake, auditTenSupportTargets)
    )

    expect(fake.count('createTicket', mark)).toBe(2)
    // The saving is in the CREATES and the notes, not in the GETs: the
    // pre-flight is per-target, so all ten lookups are still issued.
    expect(fake.count('getTicketByExternalId', mark)).toBe(10)
    expect(fake.splitNotes(mark)).toHaveLength(2)

    // ── And the run COMPLETES, end to end.
    expect(second).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 10, failed: 0 },
    })
    expect(new Set([...fake.splits.values()].map(s => s.id)).size).toBe(10)
    expect(new Set([...fake.splits.values()].map(s => s.recipient))).toEqual(new Set(TARGETS))
    const notes = fake.originNotes()
    expect(notes).toHaveLength(1)
    for (const split of fake.splits.values()) {
      expect(notes[0]).toContain(`#${split.id} (${split.recipient})`)
    }
    expect(fake.originTags).toEqual(['split_origin'])
  })
})

// ─── Phase 11: the crash/resume interplay WITH attachments ──────────────────

describe('an attachment-carrying crash resumes to exactly N splits, on external_id alone', () => {
  const TICKET = auditThreeSupportRecipients.ticket_id!
  const RECEIVING = MANY_SUPPORT[0]
  const TARGETS = MANY_SUPPORT.slice(1, 4)

  function scenario() {
    let failThirdCreate = true
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: RECEIVING,
      attachments: TWO_FILES,
      onCreate: (_recipient, ordinal) =>
        failThirdCreate && ordinal === 3
          ? new Error('Zendesk API error: 503 - upstream unavailable')
          : undefined,
    })
    return { fake, cache: cacheOf(), heal: () => { failThirdCreate = false } }
  }

  it('the crashed run leaves two splits WITH attachments and no completion marker', async () => {
    const { fake, cache } = scenario()

    const result = await deliverOverHttp(fake, cache, TICKET)

    expect(result.outcome).toBe('resumable')
    expect(fake.splits.size).toBe(2)
    expect(fake.count('fetchAttachments')).toBe(1)
    // Three targets were attempted, so three bundling sequences were spent.
    expect(fake.count('uploadAttachment')).toBe(6)
    for (const call of fake.createCalls()) {
      expect(FakeZendesk.uploadsOf(call.body)).toHaveLength(1)
    }
    expect(fake.originNotes()).toHaveLength(0)
    expect(fake.originTags).toEqual([])
  })

  it('the redelivery uploads for the ONE remaining target and no other', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    const mark = fake.calls.length

    const result = await deliverOverHttp(fake, cache, TICKET)

    expect(result.outcome).toBe('completed')
    // The two pre-flight hits cost ZERO uploads and ZERO creates (T-11-11).
    expect(fake.count('createTicket', mark)).toBe(1)
    expect(fake.count('uploadAttachment', mark)).toBe(2)
    expect(fake.count('fetchAttachments', mark)).toBe(1)
    const resumed = fake.createCalls(mark)[0]
    expect(resumed.body.recipient).toBe(TARGETS[2])
    expect(FakeZendesk.uploadsOf(resumed.body)).toHaveLength(1)
  })

  it('yields three distinct splits, one per address, and no duplicate', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    await deliverOverHttp(fake, cache, TICKET)

    expect(new Set([...fake.splits.values()].map(s => s.id)).size).toBe(3)
    expect(new Set([...fake.splits.values()].map(s => s.recipient))).toEqual(new Set(TARGETS))
    expect(fake.originTags).toEqual(['split_origin'])
  })

  it('EVERY attachment-carrying create was made with NO Idempotency-Key', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    await deliverOverHttp(fake, cache, TICKET)

    const withUploads = fake.createCalls().filter(c => FakeZendesk.uploadsOf(c.body) !== undefined)
    // Four attempts: three on the crashed run, one on the resumed one.
    expect(withUploads).toHaveLength(4)
    for (const call of withUploads) expect(call.opts.idempotencyKey).toBeUndefined()
  })

  it('an attachment-FREE run in the same suite still sends the header — the omission is not global', async () => {
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: RECEIVING,
    })

    await deliverOverHttp(fake, cacheOf(), TICKET)

    const calls = fake.createCalls()
    expect(calls).toHaveLength(3)
    for (const call of calls) {
      expect(FakeZendesk.uploadsOf(call.body)).toBeUndefined()
      expect(call.opts.idempotencyKey).toBe(keyFor(TICKET, String(call.body.recipient)))
    }
  })

  it('external_id is present on every attachment-carrying create and identical across runs', async () => {
    const { fake, cache, heal } = scenario()
    await deliverOverHttp(fake, cache, TICKET)
    heal()
    await deliverOverHttp(fake, cache, TICKET)

    const attempts = fake.createCalls().filter(c => c.body.recipient === TARGETS[2])
    expect(attempts).toHaveLength(2)
    expect(new Set(attempts.map(c => c.body.external_id)).size).toBe(1)
    expect(attempts[0].body.external_id).toBe(keyFor(TICKET, TARGETS[2]))
    // …and neither attempt carried a header to fall back on.
    for (const call of attempts) expect(call.opts.idempotencyKey).toBeUndefined()
  })

  it('a redelivery after the 2 h window lapsed still creates no fourth ticket', async () => {
    let failTag = true
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: RECEIVING,
      attachments: TWO_FILES,
      onCall: call => {
        if (failTag && call.method === 'addTicketTags') {
          throw new Error('Zendesk API error: 502 - gateway')
        }
      },
    })
    const cache = cacheOf()

    const first = await deliverOverHttp(fake, cache, TICKET)
    expect(first.outcome).toBe('resumable')
    expect(fake.splits.size).toBe(3)

    // The window lapses; the durable external-id index is untouched. For an
    // attachment-carrying create the window never held anything anyway — no
    // header was ever sent — which is exactly the point being proved.
    fake.lapseIdempotencyWindow()
    expect(fake.window.size).toBe(0)
    expect(fake.externalIds.size).toBe(3)
    failTag = false
    const mark = fake.calls.length

    const second = await deliverOverHttp(fake, cache, TICKET)

    expect(second.outcome).toBe('completed')
    expect(fake.count('createTicket', mark)).toBe(0)
    expect(fake.count('uploadAttachment', mark)).toBe(0)
    expect(fake.splits.size).toBe(3)
    expect(fake.originTags).toEqual(['split_origin'])
  })

  it('a 409 from a simultaneous delivery is named in the note and the run completes (LD-02)', async () => {
    const contested = TARGETS[1]
    const fake = new FakeZendesk({
      audit: auditThreeSupportRecipients,
      ticketId: TICKET,
      recipient: RECEIVING,
      attachments: TWO_FILES,
      onCreate: recipient => (recipient === contested ? conflict() : undefined),
    })
    const winnerId = fake.createInvisible(contested)

    const result = await deliverOverHttp(fake, cacheOf(), TICKET)

    expect(result.outcome).toBe('completed')
    const note = fake.originNotes()[0]
    expect(note).toContain(`${contested} (varanleg villa frá Zendesk: 409)`)
    const forContested = [...fake.splits.values()].filter(s => s.recipient === contested)
    expect(forContested.map(s => s.id)).toEqual([winnerId])
    expect(fake.originTags).toEqual(['split_origin'])
  })
})

// ─── SC-4: the worst case — ten targets x the cap-shaped attachment set ─────

describe('WORST CASE — ten targets, 8 files / 5 MB, deadline inside an upload sequence (SC-4)', () => {
  const TICKET = auditTenSupportTargets.ticket_id!
  const TARGETS = MANY_SUPPORT.slice(1, 11)

  /**
   * One delivery with a fresh budget that trips `SPLIT_DEADLINE_MS` on the Nth
   * upload OF THIS RUN. Wall-clock timing is never asserted — real upload
   * latency is a Phase 12 measurement (RESEARCH A1); what is assertable here is
   * that the run answers before the injected deadline rather than hanging, and
   * that it leaves nothing half-written.
   */
  const deliverWithBudget = (fake: FakeZendesk, tripOnUpload: number) => {
    let clock = START
    let uploads = 0
    trip.current = () => {
      uploads += 1
      if (uploads === tripOnUpload) clock = START + SPLIT_DEADLINE_MS + 1
    }
    return createTicketSplitInspector({ addressCache: cacheOf(), now: () => clock }).run(
      makeCtx(fake, auditTenSupportTargets)
    )
  }
  const trip: { current: () => void } = { current: () => {} }

  const makeFake = (): FakeZendesk =>
    new FakeZendesk({
      audit: auditTenSupportTargets,
      ticketId: TICKET,
      recipient: MANY_SUPPORT[0],
      attachments: CAP_SHAPED_FILES,
      onCall: call => {
        if (call.method === 'uploadAttachment') trip.current()
      },
    })

  it('returns resumable with the cut target untouched, then completes across redeliveries', async () => {
    const fake = makeFake()

    // Targets 1 and 2 cost 8 uploads each; the deadline trips inside target 3's
    // fourth upload, so target 3 is abandoned before any create.
    const first = await deliverWithBudget(fake, 20)

    expect(first.outcome).toBe('resumable')
    expect(first.detail).toMatchObject({ reason: 'deadline', step: 'split_uploads', created: 2 })
    expect(fake.count('createTicket')).toBe(2)
    expect(fake.createCalls().map(c => c.body.recipient)).toEqual(TARGETS.slice(0, 2))
    // No target is half-attached, and none was created attachment-free merely
    // because the budget ran out (T-11-13).
    for (const call of fake.createCalls()) {
      expect(FakeZendesk.uploadsOf(call.body)).toHaveLength(1)
    }
    expect(fake.originNotes()).toHaveLength(0)
    expect(fake.originTags).toEqual([])

    // ── Successive redeliveries, each with a fresh clock and the same budget.
    let result = first
    let deliveries = 1
    while (result.outcome === 'resumable' && deliveries < 10) {
      result = await deliverWithBudget(fake, 20)
      deliveries += 1
    }

    expect(result).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 10, failed: 0 },
    })
    // Strict progress: no livelock, and comfortably inside the bound.
    expect(deliveries).toBeLessThanOrEqual(6)
    expect(new Set([...fake.splits.values()].map(s => s.id)).size).toBe(10)
    expect(new Set([...fake.splits.values()].map(s => s.recipient))).toEqual(new Set(TARGETS))
    // Every one of the ten carries its attachments.
    const successful = fake.createCalls().filter(c => FakeZendesk.uploadsOf(c.body) !== undefined)
    expect(successful).toHaveLength(10)
    expect(fake.originNotes()).toHaveLength(1)
    expect(fake.originTags).toEqual(['split_origin'])
  })
})
