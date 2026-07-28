/**
 * ATT-01/02/03 — the attachment wiring of the ticket splitter.
 *
 * The load-bearing piece here is the Zendesk double: it MINTS a distinct upload
 * token per bundling sequence and returns the caller's token unchanged when one
 * is passed, which is exactly what Zendesk's `/uploads.json?token=` does. A
 * double returning a constant would make "one token per target, two targets two
 * tokens" a statement about nothing.
 *
 * No `global.fetch` is mocked anywhere in this file. That is deliberate: the
 * 11-01 D-1 hazard is that a pre-queued `mockResolvedValueOnce` the caps then
 * reject leaks into a later case, because `vi.clearAllMocks()` does not drain a
 * once-queue. Hand-rolled doubles cannot leak that way.
 */

import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  createTicketSplitInspector,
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
import type { AttachmentCaps } from '../src/services/email/inspectors/ticketSplit/attachments.js'
import {
  auditThreeSupportRecipients,
  MANY_SUPPORT,
  SENDER,
  supportAddressesMany,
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

const REQUESTER_ID = 8801
const AUTHOR_ID = 8802
const SUBJECT = 'Fyrirspurn um lóðamörk'
const START = 1_000_000

const CAPS: AttachmentCaps = { maxFiles: 8, maxTotalBytes: 5_242_880 }

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

/** A kennitala-shaped filename — the reason filenames never reach a log line. */
const KENNITALA_FILE = 'umsokn-0101801234.pdf'

function attachment(name: string, size = 1024): ZendeskAttachment {
  return {
    id: 600 + name.length,
    file_name: name,
    content_url: `https://sub-a.zendesk.com/attachments/${encodeURIComponent(name)}`,
    content_type: 'application/pdf',
    size,
  }
}

function commentsWith(first: ZendeskAttachment[], second: ZendeskAttachment[] = []): ZendeskComment[] {
  const list: ZendeskComment[] = [
    {
      id: 1,
      public: true,
      author_id: AUTHOR_ID,
      created_at: '2026-07-28T09:00:00Z',
      html_body: '<p>Góðan dag</p>',
      body: 'Góðan dag',
      ...(first.length > 0 ? { attachments: first } : {}),
    },
  ]
  if (second.length > 0) {
    list.push({
      id: 2,
      public: false,
      author_id: 9999,
      created_at: '2026-07-28T10:00:00Z',
      html_body: '<p>Svar til annarrar stofnunar</p>',
      body: 'Svar',
      attachments: second,
    })
  }
  return list
}

const TWO_FILES = [attachment('umsokn.pdf'), attachment('fylgiskjal.pdf')]

interface Call {
  method: string
  args: unknown[]
}

interface FakeOptions {
  audit: ZendeskAudit
  ticketId: number
  recipient: string
  comments: ZendeskComment[]
  /** Return an Error to make the Nth `fetchAttachments` of the process throw. */
  onFetch?: (ordinal: number) => Error | undefined
  /** Return an Error to make the Nth `uploadAttachment` of the process throw. */
  onUpload?: (ordinal: number) => Error | undefined
  onCall?: (call: Call) => void
}

/** One Zendesk account's state, surviving across deliveries of the same event. */
class FakeZendesk {
  readonly calls: Call[] = []
  readonly externalIds = new Map<string, number>()
  readonly splits = new Map<number, { id: number; externalId: string; recipient: string }>()
  readonly originTags: string[] = []
  fetchCount = 0
  uploadCount = 0
  private tokenSeq = 0
  private nextId = 9000

  constructor(private readonly opts: FakeOptions) {}

  private record(method: string, args: unknown[]): void {
    const call: Call = { method, args }
    this.calls.push(call)
    this.opts.onCall?.(call)
  }

  /** Model a target an EARLIER delivery already created. */
  preCreate(recipient: string): number {
    const externalId = splitIdempotencyKey(ACCOUNT.key, this.opts.ticketId, recipient)
    const id = this.nextId++
    this.splits.set(id, { id, externalId, recipient })
    this.externalIds.set(externalId, id)
    return id
  }

  count(method: string, from = 0): number {
    return this.calls.slice(from).filter(c => c.method === method).length
  }

  callsOf(method: string, from = 0): Call[] {
    return this.calls.slice(from).filter(c => c.method === method)
  }

  createBodies(from = 0): Record<string, unknown>[] {
    return this.callsOf('createTicket', from).map(c => c.args[0] as Record<string, unknown>)
  }

  /** `(body, opts)` of every recorded create — the header proof reads this. */
  createCalls(from = 0): { body: Record<string, unknown>; opts: { idempotencyKey?: string } }[] {
    return this.callsOf('createTicket', from).map(c => ({
      body: c.args[0] as Record<string, unknown>,
      opts: c.args[1] as { idempotencyKey?: string },
    }))
  }

  uploadsOf(from = 0): { filename: string; token?: string }[] {
    return this.callsOf('uploadAttachment', from).map(c => ({
      filename: String(c.args[1]),
      token: (c.args[3] as { token?: string }).token,
    }))
  }

  originNotes(from = 0): string[] {
    return this.callsOf('addTicketComment', from)
      .filter(c => c.args[0] === this.opts.ticketId)
      .map(c => String(c.args[1]))
  }

  splitNotes(from = 0): { ticketId: number; body: string }[] {
    return this.callsOf('addTicketComment', from)
      .filter(c => c.args[0] !== this.opts.ticketId)
      .map(c => ({ ticketId: Number(c.args[0]), body: String(c.args[1]) }))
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
        return self.opts.comments
      },
      async getTicketByExternalId(externalId: string, o: { timeoutMs?: number } = {}) {
        self.record('getTicketByExternalId', [externalId, o])
        const id = self.externalIds.get(externalId)
        return id === undefined ? null : { id }
      },
      async fetchAttachments(
        comments: ZendeskComment[],
        o: {
          maxFiles?: number
          maxTotalBytes?: number
          timeoutMs?: number
          remainingMs?: () => number
        } = {}
      ): Promise<AttachmentsResult> {
        self.record('fetchAttachments', [comments, o])
        const failure = self.opts.onFetch?.(++self.fetchCount)
        if (failure) throw failure
        // Honours maxFiles honestly, so a capped file arrives in `.failed`
        // the same way the platform layer produces it.
        const all = comments.flatMap(c => c.attachments ?? [])
        const max = o.maxFiles ?? 50
        const downloaded = all.slice(0, max).map(a => ({
          filename: a.file_name,
          contentType: a.content_type,
          size: a.size,
          data: Buffer.from(`bytes:${a.file_name}`),
        }))
        const failed = all.slice(max).map(a => ({
          filename: a.file_name,
          reason: 'file count limit reached',
        }))
        Object.defineProperty(downloaded, 'failed', {
          value: failed,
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
        // Zendesk answers a `?token=` request with that SAME token — which is
        // what makes one bundling sequence one token.
        return o.token ?? `tok-${++self.tokenSeq}`
      },
      async createTicket(
        body: Record<string, unknown>,
        o: { idempotencyKey?: string; timeoutMs?: number } = {}
      ) {
        self.record('createTicket', [body, o])
        const externalId = String(body.external_id)
        const id = self.nextId++
        self.splits.set(id, { id, externalId, recipient: String(body.recipient) })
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

const cacheOf = (): SupportAddressCache => new SupportAddressCache(async () => supportAddressesMany)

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
  ticketId: number,
  logger: Logger = silentLogger
): Promise<InspectorResult> {
  const routes = createEmailRoutes({
    store: new EmailAccountStore([ACCOUNT]),
    logger,
    addressCache: cacheOf(),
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

/** The three-target fixture every case below is built on. */
const TICKET = auditThreeSupportRecipients.ticket_id!
const RECEIVING = MANY_SUPPORT[0]
const TARGETS = MANY_SUPPORT.slice(1, 4)

function scenario(over: Partial<FakeOptions> = {}): FakeZendesk {
  return new FakeZendesk({
    audit: auditThreeSupportRecipients,
    ticketId: TICKET,
    recipient: RECEIVING,
    comments: commentsWith(TWO_FILES),
    ...over,
  })
}

/**
 * `now` defaults to a FROZEN clock at `ctx.startedAt`, not to `Date.now()`:
 * the context's `startedAt` is a fixed literal, so a real clock would put every
 * run past its deadline before the first call.
 */
const runWith = (fake: FakeZendesk, now: () => number = () => START): Promise<InspectorResult> =>
  createTicketSplitInspector({
    addressCache: cacheOf(),
    attachmentCaps: CAPS,
    now,
  }).run(makeCtx(fake, auditThreeSupportRecipients))

// ─── ATT-01: download once, upload per target ───────────────────────────────

describe('one download feeds every split, and each split gets its own upload sequence', () => {
  it('downloads ONCE and uploads once per file per target', async () => {
    const fake = scenario()

    const result = await runWith(fake)

    expect(result.outcome).toBe('completed')
    expect(fake.count('fetchAttachments')).toBe(1)
    // 2 files x 3 targets. The token is single-use across tickets, so the
    // bytes genuinely are paid for N times — that is LD-04, not a defect.
    expect(fake.count('uploadAttachment')).toBe(6)
    expect(fake.count('createTicket')).toBe(3)
  })

  it('threads the previous call token so ONE target mints ONE token', async () => {
    const fake = scenario()

    await runWith(fake)

    const uploads = fake.uploadsOf()
    // First upload of each target starts a fresh sequence with no token.
    expect(uploads.map(u => u.token)).toEqual([
      undefined,
      'tok-1',
      undefined,
      'tok-2',
      undefined,
      'tok-3',
    ])
  })

  it('spends a DISTINCT token in each target create, in target order', async () => {
    const fake = scenario()

    await runWith(fake)

    const tokens = fake.createBodies().map(b => (b.comment as { uploads?: string[] }).uploads)
    expect(tokens).toEqual([['tok-1'], ['tok-2'], ['tok-3']])
    expect(new Set(tokens.flat()).size).toBe(3)
    expect(fake.createBodies().map(b => b.recipient)).toEqual(TARGETS)
  })

  it('sends NO Idempotency-Key on an attachment-carrying create, but keeps external_id', async () => {
    const fake = scenario()

    await runWith(fake)

    for (const call of fake.createCalls()) {
      expect((call.body.comment as { uploads?: string[] }).uploads).toBeDefined()
      expect(call.opts.idempotencyKey).toBeUndefined()
      expect(call.body.external_id).toBe(
        splitIdempotencyKey(ACCOUNT.key, TICKET, String(call.body.recipient))
      )
    }
  })
})

// ─── LD-05: the FIRST comment only ──────────────────────────────────────────

describe('only the citizen first comment travels (LD-05, T-11-06)', () => {
  it('passes an array of length 1 whose element is comments[0]', async () => {
    const comments = commentsWith(TWO_FILES, [attachment('svar-til-annarrar.pdf')])
    const fake = scenario({ comments })

    await runWith(fake)

    const passed = fake.callsOf('fetchAttachments')[0].args[0] as ZendeskComment[]
    expect(passed).toHaveLength(1)
    expect(passed[0]).toBe(comments[0])
  })

  it('never downloads, uploads or names a later comment attachment', async () => {
    const later = attachment('svar-til-annarrar.pdf')
    const fake = scenario({ comments: commentsWith(TWO_FILES, [later]) })

    await runWith(fake)

    expect(fake.uploadsOf().map(u => u.filename)).not.toContain(later.file_name)
    const everyNote = [...fake.originNotes(), ...fake.splitNotes().map(n => n.body)]
    for (const note of everyNote) expect(note).not.toContain(later.file_name)
  })
})

// ─── The attachment-free path stays exactly Phase 10 ────────────────────────

describe('a ticket with no first-comment attachments costs nothing', () => {
  it('makes ZERO attachment calls of any kind and still sends the Idempotency-Key', async () => {
    const fake = scenario({ comments: commentsWith([]) })

    const result = await runWith(fake)

    expect(result.outcome).toBe('completed')
    expect(fake.count('fetchAttachments')).toBe(0)
    expect(fake.count('uploadAttachment')).toBe(0)
    for (const call of fake.createCalls()) {
      expect('uploads' in (call.body.comment as Record<string, unknown>)).toBe(false)
      expect(call.opts.idempotencyKey).toBe(
        splitIdempotencyKey(ACCOUNT.key, TICKET, String(call.body.recipient))
      )
    }
  })

  it('makes ZERO attachment calls when every target already exists, even WITH attachments', async () => {
    const fake = scenario()
    for (const target of TARGETS) fake.preCreate(target)

    const result = await runWith(fake)

    expect(result.outcome).toBe('completed')
    expect(fake.count('fetchAttachments')).toBe(0)
    expect(fake.count('uploadAttachment')).toBe(0)
    expect(fake.count('createTicket')).toBe(0)
  })

  it('costs ZERO uploads for the targets the pre-flight skipped, and uploads only for the rest', async () => {
    const fake = scenario()
    fake.preCreate(TARGETS[0])
    fake.preCreate(TARGETS[1])

    await runWith(fake)

    expect(fake.count('fetchAttachments')).toBe(1)
    expect(fake.count('uploadAttachment')).toBe(2)
    expect(fake.count('createTicket')).toBe(1)
    expect(fake.createBodies()[0].recipient).toBe(TARGETS[2])
  })
})

// ─── The budget seams reach the platform layer ──────────────────────────────

describe('the download is bounded by the caps AND by the run budget', () => {
  it('passes deps.attachmentCaps, a budgeted timeoutMs and the remainingMs closure', async () => {
    const fake = scenario()

    await runWith(fake, () => START)

    const opts = fake.callsOf('fetchAttachments')[0].args[1] as {
      maxFiles?: number
      maxTotalBytes?: number
      timeoutMs?: number
      remainingMs?: () => number
    }
    expect(opts.maxFiles).toBe(CAPS.maxFiles)
    expect(opts.maxTotalBytes).toBe(CAPS.maxTotalBytes)
    expect(opts.timeoutMs).toBeGreaterThan(0)
    expect(opts.timeoutMs).toBeLessThanOrEqual(SPLIT_DEADLINE_MS)
    expect(typeof opts.remainingMs).toBe('function')
  })

  it('passes the LIVE budget closure, not a snapshot — the seam would be inert otherwise', async () => {
    let clock = START
    const fake = scenario()

    await runWith(fake, () => clock)

    const opts = fake.callsOf('fetchAttachments')[0].args[1] as { remainingMs?: () => number }
    const before = opts.remainingMs!()
    clock = START + 3000
    expect(opts.remainingMs!()).toBe(before - 3000)
  })

  it('gives every upload a budgeted timeoutMs', async () => {
    const fake = scenario()

    await runWith(fake)

    for (const call of fake.callsOf('uploadAttachment')) {
      const opts = call.args[3] as { timeoutMs?: number }
      expect(opts.timeoutMs).toBeGreaterThan(0)
      expect(opts.timeoutMs).toBeLessThanOrEqual(SPLIT_DEADLINE_MS)
    }
  })
})

// ─── ATT-02: capped files are NAMED, never silently dropped ─────────────────

describe('capped files are named on every split note and on the origin note (ATT-02)', () => {
  const CAPPED_CAPS: AttachmentCaps = { maxFiles: 1, maxTotalBytes: 5_242_880 }

  it('names the over-cap file with the viðhengi yfir mörkum label everywhere', async () => {
    const fake = scenario()
    const result = await createTicketSplitInspector({
      addressCache: cacheOf(),
      attachmentCaps: CAPPED_CAPS,
      now: () => START,
    }).run(makeCtx(fake, auditThreeSupportRecipients))

    expect(result.outcome).toBe('completed')
    const expected = 'fylgiskjal.pdf (viðhengi yfir mörkum)'
    const splitNotes = fake.splitNotes()
    expect(splitNotes).toHaveLength(3)
    for (const note of splitNotes) {
      expect(note.body).toContain('Viðhengi sem fylgdu ekki með:')
      expect(note.body).toContain(expected)
      // The origin reference stays the last line an agent reads.
      expect(note.body.trimEnd()).toContain(`Þetta erindi varð einnig til sem miði:\n- #${TICKET} (`)
    }
    const origin = fake.originNotes()[0]
    expect(origin).toContain('Viðhengi sem fylgdu ekki með:')
    expect(origin).toContain(expected)
  })

  it('still attaches the file that fit — a cap on one does not degrade the rest', async () => {
    const fake = scenario()
    await createTicketSplitInspector({
      addressCache: cacheOf(),
      attachmentCaps: CAPPED_CAPS,
      now: () => START,
    }).run(makeCtx(fake, auditThreeSupportRecipients))

    expect(fake.uploadsOf().map(u => u.filename)).toEqual([
      'umsokn.pdf',
      'umsokn.pdf',
      'umsokn.pdf',
    ])
    for (const body of fake.createBodies()) {
      expect((body.comment as { uploads?: string[] }).uploads).toHaveLength(1)
    }
  })
})

// ─── ATT-03: an upload THROW degrades that target, all-or-nothing ───────────

describe('an upload throw degrades ONE target to attachment-free and names its files (ATT-03)', () => {
  const THREE_FILES = [attachment('a.pdf'), attachment('b.pdf'), attachment(KENNITALA_FILE)]

  /** Throw on the THIRD upload — i.e. mid-sequence for the first target. */
  const midSequence = (): FakeZendesk =>
    scenario({
      comments: commentsWith(THREE_FILES),
      onUpload: ordinal =>
        ordinal === 3 ? new Error('Zendesk API error: 500 - upload backend unavailable') : undefined,
    })

  it('still creates the split, with NO uploads key at all — never a partial set', async () => {
    const fake = midSequence()

    const result = await runWith(fake)

    expect(result.outcome).toBe('completed')
    expect(fake.count('createTicket')).toBe(3)
    const first = fake.createBodies()[0]
    expect(first.recipient).toBe(TARGETS[0])
    expect('uploads' in (first.comment as Record<string, unknown>)).toBe(false)
    expect(JSON.stringify(first)).not.toContain('tok-')
  })

  it('names ALL of that target files on its split note with viðhengi tókst ekki að afrita', async () => {
    const fake = midSequence()

    await runWith(fake)

    const note = fake.splitNotes()[0].body
    for (const file of THREE_FILES) {
      expect(note).toContain(`${file.file_name} (viðhengi tókst ekki að afrita)`)
    }
  })

  it('names them on the ORIGIN note too, carrying the address as detail', async () => {
    const fake = midSequence()

    await runWith(fake)

    const origin = fake.originNotes()[0]
    for (const file of THREE_FILES) {
      expect(origin).toContain(
        `${file.file_name} (viðhengi tókst ekki að afrita: ${TARGETS[0]})`
      )
    }
  })

  it('does not infect the OTHER targets — they still get their attachments', async () => {
    const fake = midSequence()

    await runWith(fake)

    const bodies = fake.createBodies()
    expect((bodies[1].comment as { uploads?: string[] }).uploads).toHaveLength(1)
    expect((bodies[2].comment as { uploads?: string[] }).uploads).toHaveLength(1)
    // …and their notes name no failed file.
    for (const note of fake.splitNotes().slice(1)) {
      expect(note.body).not.toContain('viðhengi tókst ekki að afrita')
    }
  })

  it('a degraded create carries the Idempotency-Key again — it has no uploads', async () => {
    const fake = midSequence()

    await runWith(fake)

    const [degraded, ...rest] = fake.createCalls()
    expect(degraded.opts.idempotencyKey).toBe(
      splitIdempotencyKey(ACCOUNT.key, TICKET, TARGETS[0])
    )
    for (const call of rest) expect(call.opts.idempotencyKey).toBeUndefined()
  })
})

// ─── The DOWNLOAD failing degrades the whole run, but still ships tickets ───

describe('a failing download is retried once, then degrades the run rather than losing it', () => {
  it('retries ONCE in-run when the budget allows, and the retry succeeds', async () => {
    const fake = scenario({
      onFetch: ordinal => (ordinal === 1 ? new Error('Zendesk API error: 503 - busy') : undefined),
    })

    const result = await runWith(fake)

    expect(result.outcome).toBe('completed')
    expect(fake.count('fetchAttachments')).toBe(2)
    expect(fake.count('uploadAttachment')).toBe(6)
  })

  it('a SECOND throw degrades every split to attachment-free with each file named', async () => {
    const fake = scenario({
      onFetch: () => new Error('Zendesk API error: 503 - busy'),
    })

    const result = await runWith(fake)

    expect(result.outcome).toBe('completed')
    expect(fake.count('fetchAttachments')).toBe(2)
    expect(fake.count('uploadAttachment')).toBe(0)
    expect(fake.count('createTicket')).toBe(3)
    for (const body of fake.createBodies()) {
      expect('uploads' in (body.comment as Record<string, unknown>)).toBe(false)
    }
    for (const note of fake.splitNotes()) {
      for (const file of TWO_FILES) {
        expect(note.body).toContain(`${file.file_name} (viðhengi tókst ekki að afrita)`)
      }
    }
    const origin = fake.originNotes()[0]
    for (const file of TWO_FILES) {
      expect(origin).toContain(`${file.file_name} (viðhengi tókst ekki að afrita)`)
    }
  })

  it('skips the retry when the budget is already spent — a slow run never becomes a ticketless one', async () => {
    let clock = START
    const fake = scenario({
      onFetch: () => {
        clock = START + SPLIT_DEADLINE_MS + 1
        return new Error('Zendesk API error: 503 - busy')
      },
    })

    const result = await runWith(fake, () => clock)

    // One attempt only. The throw was ABSORBED — the run answers resumable on
    // the budget, not by propagating a download failure as the event's outcome.
    expect(fake.count('fetchAttachments')).toBe(1)
    expect(result.inspector).toBe('ticket-split')
    expect(result.outcome).toBe('resumable')
    expect(result.detail).toMatchObject({ reason: 'deadline' })
  })
})

// ─── T-11-13: exhaustion creates NOTHING for that target ────────────────────

describe('a budget exhausted before or during a target uploads creates nothing for it', () => {
  /** Trip the deadline on the Nth upload of the process. */
  function exhaustOn(nth: number): { fake: FakeZendesk; now: () => number } {
    let clock = START
    let uploads = 0
    const fake = scenario({
      onCall: call => {
        if (call.method === 'uploadAttachment') {
          uploads += 1
          if (uploads === nth) clock = START + SPLIT_DEADLINE_MS + 1
        }
      },
    })
    return { fake, now: () => clock }
  }

  it('exhausted BETWEEN two of the FIRST target uploads: no create at all, resumable, no markers', async () => {
    // The deadline trips inside the first target's first upload, so its second
    // upload is refused and the target is abandoned untouched.
    const { fake, now } = exhaustOn(1)

    const result = await runWith(fake, now)

    expect(result.outcome).toBe('resumable')
    expect(result.detail).toMatchObject({ reason: 'deadline', step: 'split_uploads', created: 0 })
    expect(fake.count('createTicket')).toBe(0)
    expect(fake.originNotes()).toHaveLength(0)
    expect(fake.count('addTicketTags')).toBe(0)
    expect(fake.originTags).toEqual([])
  })

  it('exhausted mid-sequence on a LATER target: the earlier split stands, the cut one is untouched', async () => {
    // Uploads 1–2 are target 1, uploads 3–4 are target 2. Tripping inside
    // upload 3 abandons target 2 after it had already spent a request.
    const { fake, now } = exhaustOn(3)

    const result = await runWith(fake, now)

    expect(result.outcome).toBe('resumable')
    expect(result.detail).toMatchObject({ step: 'split_uploads', created: 1 })
    expect(fake.count('createTicket')).toBe(1)
    expect(fake.createBodies()[0].recipient).toBe(TARGETS[0])
    expect((fake.createBodies()[0].comment as { uploads?: string[] }).uploads).toEqual(['tok-1'])
    expect(fake.originNotes()).toHaveLength(0)
    expect(fake.originTags).toEqual([])
  })

  it('exhausted BEFORE a target first upload: that target spends zero upload requests', async () => {
    // A real clock advances between the loop budget check and the first upload,
    // which is the only way this guard is reached — so the injected clock is
    // made to advance the same way: it trips on the SECOND read after target 1
    // has been noted, i.e. after the loop check for target 2 and before that
    // target's first upload check.
    let clock = START
    let reads = 0
    let tripAt: number | null = null
    const fake = scenario({
      onCall: call => {
        if (call.method === 'addTicketComment') tripAt ??= reads + 2
      },
    })
    const now = (): number => {
      reads += 1
      if (tripAt !== null && reads >= tripAt) clock = START + SPLIT_DEADLINE_MS + 1
      return clock
    }

    const result = await runWith(fake, now)

    expect(result.outcome).toBe('resumable')
    expect(result.detail).toMatchObject({ step: 'split_uploads', created: 1 })
    // Two uploads only — target 1's. Target 2 never touched the upload endpoint.
    expect(fake.count('uploadAttachment')).toBe(2)
    expect(fake.count('createTicket')).toBe(1)
    expect(fake.originNotes()).toHaveLength(0)
  })

  it('the redelivery with a fresh clock creates the cut target WITH its attachments', async () => {
    const { fake, now } = exhaustOn(3)
    await runWith(fake, now)
    const mark = fake.calls.length

    const second = await runWith(fake)

    expect(second.outcome).toBe('completed')
    expect(fake.count('createTicket', mark)).toBe(2)
    for (const body of fake.createBodies(mark)) {
      expect((body.comment as { uploads?: string[] }).uploads).toHaveLength(1)
    }
    expect(new Set([...fake.splits.values()].map(s => s.recipient))).toEqual(new Set(TARGETS))
    expect(fake.originTags).toEqual(['split_origin'])
  })

  it('exhaustion is DISTINGUISHABLE from a throw: throw ⇒ a create with no uploads, exhaustion ⇒ no create', async () => {
    const thrown = scenario({
      onUpload: ordinal => (ordinal === 1 ? new Error('Zendesk API error: 500 - boom') : undefined),
    })
    await runWith(thrown)
    const throwBodies = thrown.createBodies().filter(b => b.recipient === TARGETS[0])

    const { fake: cut, now } = exhaustOn(1)
    await runWith(cut, now)
    const cutBodies = cut.createBodies().filter(b => b.recipient === TARGETS[0])

    expect(throwBodies).toHaveLength(1)
    expect('uploads' in (throwBodies[0].comment as Record<string, unknown>)).toBe(false)
    expect(cutBodies).toHaveLength(0)
  })
})

// ─── T-11-10: no filename, token or URL in a log ────────────────────────────

describe('no filename, upload token or content_url reaches a log line (T-11-10)', () => {
  function recordingLogger(): { logger: Logger; args: unknown[][] } {
    const args: unknown[][] = []
    const push = (...a: unknown[]): void => {
      args.push(a)
    }
    return { logger: { debug: push, info: push, warn: push, error: push }, args }
  }

  it('over a full signed request that creates three splits WITH attachments', async () => {
    const { logger, args } = recordingLogger()
    const fake = scenario({ comments: commentsWith([attachment(KENNITALA_FILE), ...TWO_FILES]) })

    const result = await deliverOverHttp(fake, TICKET, logger)

    expect(result.outcome).toBe('completed')
    expect(fake.count('uploadAttachment')).toBe(9)
    const serialised = JSON.stringify(args)
    expect(serialised).not.toContain('@')
    expect(serialised).not.toContain('.pdf')
    expect(serialised).not.toContain('tok-')
    expect(serialised).not.toContain('content_url')
    expect(serialised).not.toContain('zendesk.com/attachments')
  })

  it('an upload error body echoing a kennitala filename reaches neither a log nor the result', async () => {
    const { logger, args } = recordingLogger()
    const fake = scenario({
      comments: commentsWith([attachment(KENNITALA_FILE)]),
      onUpload: () =>
        new Error(`Zendesk API error: 500 - {"description":"could not store ${KENNITALA_FILE}"}`),
    })

    const result = await deliverOverHttp(fake, TICKET, logger)

    expect(JSON.stringify(args)).not.toContain('0101801234')
    expect(JSON.stringify(result)).not.toContain('0101801234')
    // The note, which is not a log, DOES name it — that is the point of ATT-03.
    expect(fake.splitNotes()[0].body).toContain(KENNITALA_FILE)
  })
})
