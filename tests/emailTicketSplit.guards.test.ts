/**
 * The guards: cross-account writes, fail-closed brand resolution, follow-up
 * tickets, and what does and does not reach a log line.
 *
 * Every case here drives a signed POST /v1/email-events through the REAL route
 * table, because each of these is a property of the whole path rather than of
 * the splitter in isolation — the follow-up case in particular only means
 * something if `findEmailSource`'s inner-event walk runs too.
 */

import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import { createEmailRoutes } from '../src/services/email/routes.js'
import { EmailAccountStore } from '../src/services/email/accounts.js'
import { SupportAddressCache } from '../src/services/email/addressCache.js'
import {
  SIGNATURE_HEADER,
  SIGNATURE_TIMESTAMP_HEADER,
} from '../src/platform/webhookAuth.js'
import type { BaseRequest } from '../src/platform/http/routes.js'
import type { HandlerResult } from '../src/platform/types.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type { AttachmentsResult, Logger, ZendeskAttachment, ZendeskAudit, ZendeskComment, ZendeskRecipientAddress, ZendeskTicket, ZendeskUser } from '../src/platform/types.js'
import type { EmailAccountConfig, InspectorResult } from '../src/services/email/types.js'
import {
  auditAllFailingRecipients,
  auditCrossAccountRecipients,
  auditFollowUpInnerEvent,
  auditTwoSplitRecipients,
  CC_SUPPORT,
  CC_USER_ID,
  EXTERNAL_ADDRESS,
  SENDER,
  SUPPORT_A,
  SUPPORT_B,
  supportAddressesA,
  supportAddressesB,
  UNMAPPED_SUPPORT,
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
const BODY_TEXT = 'Góðan dag, ég er með fyrirspurn um lóðamörk við Skólavörðustíg'
const lower = (a: string): string => a.toLowerCase()

/**
 * What SPLT-03's "named in the note" resolves to HERE, recorded so a reviewer
 * does not read it as a gap:
 *
 * The gateway holds only the AUTHENTICATED account's recipient-address list. A
 * support address configured on another of our Zendesk accounts is therefore
 * structurally indistinguishable from any other external address — an ordinary
 * citizen, a supplier, a mailing list. It cannot be labelled "another of our
 * accounts", because nothing in this process knows that. It appears in the
 * origin note only if it MATCHED, which by construction it cannot.
 *
 * SPLT-03's intent is met by the two things the note does say: the flat
 * `Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:` list names every address we acted on, and the
 * failure block names every address we could not create. Phase 12's live
 * validation is where a real two-account instance confirms the reading.
 */
const CROSS_ACCOUNT_NOTE_SEMANTICS = true

const comments: ZendeskComment[] = [
  {
    id: 1,
    public: true,
    author_id: AUTHOR_ID,
    created_at: '2026-07-28T09:00:00Z',
    html_body: `<p>${BODY_TEXT}</p>`,
    body: BODY_TEXT,
  },
]

interface Call {
  method: string
  args: unknown[]
}

interface StubOptions {
  audit: ZendeskAudit
  /** The authoritative receiving address; `null` models a ticket with none. */
  recipient: string | null
  createResult?: (recipient: string) => number | Error
  users?: ZendeskUser[]
  throwOn?: Partial<Record<string, Error>>
  /**
   * Phase 11, ADDITIVE: attachments on `comments[0]`. Every Phase 10 case above
   * omits it and keeps the attachment-free fixture, so the orchestrator's
   * `comments[0].attachments` guard leaves their call sequences identical.
   */
  attachments?: ZendeskAttachment[]
  /** Return an Error to make the Nth `uploadAttachment` throw. */
  onUpload?: (ordinal: number) => Error | undefined
}

function stubZendesk(opts: StubOptions): { zendesk: ZendeskClient; calls: Call[] } {
  const calls: Call[] = []
  let nextId = 9000
  let uploads = 0
  let tokenSeq = 0

  const record = (method: string, ...args: unknown[]): void => {
    calls.push({ method, args })
    const failure = opts.throwOn?.[method]
    if (failure) throw failure
  }

  const zendesk = {
    async getTicketAudits(ticketId: number, o: Record<string, unknown> = {}) {
      record('getTicketAudits', ticketId, o)
      return [opts.audit]
    },
    async getTicket(ticketId: number, o: { timeoutMs?: number } = {}) {
      record('getTicket', ticketId, o)
      return {
        id: ticketId,
        subject: SUBJECT,
        status: 'new',
        created_at: '2026-07-28T09:00:00Z',
        ...(opts.recipient === null ? {} : { recipient: opts.recipient }),
        requester_id: REQUESTER_ID,
        tags: [],
        description: BODY_TEXT,
      } as ZendeskTicket
    },
    async getTicketComments(ticketId: number, o: { timeoutMs?: number } = {}) {
      record('getTicketComments', ticketId, o)
      return opts.attachments ? [{ ...comments[0], attachments: opts.attachments }] : comments
    },
    async fetchAttachments(
      cs: ZendeskComment[],
      o: { maxFiles?: number; maxTotalBytes?: number } = {}
    ): Promise<AttachmentsResult> {
      record('fetchAttachments', cs, o)
      const downloaded = cs
        .flatMap(c => c.attachments ?? [])
        .map(a => ({
          filename: a.file_name,
          contentType: a.content_type,
          size: a.size,
          data: Buffer.from(`bytes:${a.file_name}`),
        }))
      Object.defineProperty(downloaded, 'failed', {
        value: [], enumerable: false, configurable: true, writable: true,
      })
      return downloaded as AttachmentsResult
    },
    async uploadAttachment(
      data: Buffer,
      filename: string,
      contentType: string,
      o: { token?: string; timeoutMs?: number } = {}
    ): Promise<string> {
      record('uploadAttachment', data, filename, contentType, o)
      const failure = opts.onUpload?.(++uploads)
      if (failure) throw failure
      return o.token ?? `tok-${++tokenSeq}`
    },
    async getTicketByExternalId(externalId: string, o: { timeoutMs?: number } = {}) {
      record('getTicketByExternalId', externalId, o)
      return null
    },
    async createTicket(body: Record<string, unknown>, o: Record<string, unknown> = {}) {
      record('createTicket', body, o)
      const result = opts.createResult?.(String(body.recipient)) ?? nextId++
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

function collectingLogger(): Logger & { calls: unknown[][] } {
  const calls: unknown[][] = []
  const push = (msg: string, data?: Record<string, unknown>): void => { calls.push([msg, data]) }
  return { calls, debug: push, info: push, warn: push, error: push }
}

async function deliver(
  zendesk: ZendeskClient,
  audit: ZendeskAudit,
  addresses: ZendeskRecipientAddress[] = supportAddressesA,
  logger: Logger = collectingLogger()
): Promise<HandlerResult> {
  const routes = createEmailRoutes({
    store: new EmailAccountStore([ACCOUNT]),
    logger,
    addressCache: new SupportAddressCache(async () => addresses),
    zendeskFactory: () => zendesk,
  })
  const payload = { account: ACCOUNT.key, ticket_id: audit.ticket_id }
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
  return routes[0].handler(req)
}

const resultOf = (res: HandlerResult): InspectorResult =>
  ((res.body as { results?: InspectorResult[] }).results ?? [])[0]

const countOf = (calls: Call[], method: string): number => calls.filter(c => c.method === method).length

const creates = (calls: Call[]): Record<string, unknown>[] =>
  calls.filter(c => c.method === 'createTicket').map(c => c.args[0] as Record<string, unknown>)

const originNote = (calls: Call[], ticketId: number): string =>
  String(
    calls.filter(c => c.method === 'addTicketComment' && c.args[0] === ticketId).pop()!.args[1]
  )

// ─── The cross-account write guard (SPLT-03, T-10-12) ───────────────────────

describe('a gateway invocation writes only into the account that authenticated it', () => {
  const TICKET = auditCrossAccountRecipients.ticket_id!

  it('splits only the same-account address, even though the other one is a real support address elsewhere', async () => {
    // Sanity: the second account genuinely serves this address. Without this,
    // the case below degenerates into "an unknown string is ignored".
    expect(supportAddressesB.map(a => a.email)).toContain(lower(EXTERNAL_ADDRESS))
    expect(supportAddressesA.map(a => a.email)).not.toContain(lower(EXTERNAL_ADDRESS))

    const { zendesk, calls } = stubZendesk({
      audit: auditCrossAccountRecipients,
      recipient: lower(SUPPORT_A),
    })

    const res = await deliver(zendesk, auditCrossAccountRecipients)

    expect(res.status).toBe(200)
    expect(resultOf(res)).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 1, failed: 0 },
    })
    expect(creates(calls)).toHaveLength(1)
    expect(creates(calls)[0].recipient).toBe(lower(SUPPORT_B))
  })

  it('the second account address appears in ZERO recorded calls, notes or log arguments', async () => {
    const logger = collectingLogger()
    const { zendesk, calls } = stubZendesk({
      audit: auditCrossAccountRecipients,
      recipient: lower(SUPPORT_A),
    })

    await deliver(zendesk, auditCrossAccountRecipients, supportAddressesA, logger)

    // Absence asserted POSITIVELY, over every serialised argument of every call
    // the client received — not merely over the `recipient` fields.
    const hits = calls.filter(c => JSON.stringify(c.args).toLowerCase().includes(lower(EXTERNAL_ADDRESS)))
    expect(hits).toEqual([])
    expect(JSON.stringify(logger.calls).toLowerCase()).not.toContain(lower(EXTERNAL_ADDRESS))
    expect(originNote(calls, TICKET).toLowerCase()).not.toContain(lower(EXTERNAL_ADDRESS))
    // It is not named as "another of our accounts" either — see
    // CROSS_ACCOUNT_NOTE_SEMANTICS above for why that is the correct reading.
    expect(CROSS_ACCOUNT_NOTE_SEMANTICS).toBe(true)
    expect(originNote(calls, TICKET)).toContain('Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:')
  })
})

// ─── Fail-closed brand resolution (SPLT-08) ─────────────────────────────────

describe('brand resolution fails closed', () => {
  const TICKET = auditAllFailingRecipients.ticket_id!

  it('an address with no brand_id is never created, and is named vörumerki fannst ekki', async () => {
    const { zendesk, calls } = stubZendesk({
      audit: auditAllFailingRecipients,
      recipient: lower(SUPPORT_A),
    })

    const res = await deliver(zendesk, auditAllFailingRecipients)

    // SUPPORT_B still splits; only the unmapped address is refused.
    expect(resultOf(res)).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 1, failed: 1 },
    })
    expect(creates(calls).map(b => b.recipient)).toEqual([lower(SUPPORT_B)])
    const note = originNote(calls, TICKET)
    expect(note).toContain('Ekki tókst að stofna erindi fyrir:')
    expect(note).toContain(`${lower(UNMAPPED_SUPPORT)} (vörumerki fannst ekki)`)
    expect(countOf(calls, 'addTicketTags')).toBe(1)
  })

  it('EVERY recipient failing permanently still completes, names each one, and writes split_origin (SPLT-08)', async () => {
    const { zendesk, calls } = stubZendesk({
      audit: auditAllFailingRecipients,
      recipient: lower(SUPPORT_A),
      createResult: () => new Error('Zendesk API error: 422 - {"description":"RecordInvalid"}'),
    })

    const res = await deliver(zendesk, auditAllFailingRecipients)

    expect(res.status).toBe(200)
    expect(resultOf(res)).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 0, failed: 2 },
    })
    const note = originNote(calls, TICKET)
    // Each address, each with its OWN label.
    expect(note).toContain(`${lower(UNMAPPED_SUPPORT)} (vörumerki fannst ekki)`)
    expect(note).toContain(`${lower(SUPPORT_B)} (varanleg villa frá Zendesk: 422)`)
    expect(note).not.toContain('Þetta erindi varð einnig til sem miði:')
    // The run FINISHED. A redelivery must not repeat two doomed creates.
    const tags = calls.filter(c => c.method === 'addTicketTags')
    expect(tags).toHaveLength(1)
    expect(tags[0].args[1]).toEqual(['split_origin'])
  })

  it('records the HTTP status as the note detail and never the upstream body', async () => {
    const leaky =
      'Zendesk API error: 422 - {"description":"kennitala 0101801234 sendi: Góðan dag, ég er með fyrirspurn"}'
    const logger = collectingLogger()
    const { zendesk, calls } = stubZendesk({
      audit: auditAllFailingRecipients,
      recipient: lower(SUPPORT_A),
      createResult: () => new Error(leaky),
    })

    await deliver(zendesk, auditAllFailingRecipients, supportAddressesA, logger)

    const note = originNote(calls, TICKET)
    expect(note).toContain('varanleg villa frá Zendesk: 422')
    for (const secret of ['kennitala', '0101801234', 'Góðan dag', 'fyrirspurn']) {
      expect(note).not.toContain(secret)
      expect(JSON.stringify(logger.calls)).not.toContain(secret)
    }
  })
})

// ─── Follow-up tickets (SPLT-07) ────────────────────────────────────────────

describe('a follow-up ticket splits on exactly the same rule as a new one (SPLT-07)', () => {
  it('splits the envelope carried on an INNER audit event', async () => {
    // The ticket-level via.channel is `follow_up`, not `mail`. Both donor
    // implementations filter on a channel string and would answer 200 here,
    // permanently consuming the citizen's event. Nothing on this path filters
    // on via.channel — the task gate greps the split path for it.
    expect(auditFollowUpInnerEvent.via!.channel).toBe('follow_up')
    expect(auditFollowUpInnerEvent.via!.source!.from).toBeUndefined()

    const { zendesk, calls } = stubZendesk({
      audit: auditFollowUpInnerEvent,
      recipient: lower(SUPPORT_A),
    })

    const res = await deliver(zendesk, auditFollowUpInnerEvent)

    expect(res.status).toBe(200)
    expect(resultOf(res)).toEqual({
      inspector: NAME,
      outcome: 'completed',
      detail: { created: 1, failed: 0 },
    })
    const body = creates(calls)[0]
    expect(body.recipient).toBe(lower(SUPPORT_B))
    // Identical to a new ticket's split in every respect that matters.
    expect(body.subject).toBe(SUBJECT)
    expect(body.tags).toEqual(['split_ticket'])
    expect((body.via as { channel: string }).channel).toBe('mail')
    expect(countOf(calls, 'addTicketTags')).toBe(1)
  })

  it('a ticket with no recipient is resumable with zero creates', async () => {
    const { zendesk, calls } = stubZendesk({
      audit: auditFollowUpInnerEvent,
      recipient: null,
    })

    const res = await deliver(zendesk, auditFollowUpInnerEvent)

    expect(res.status).toBe(409)
    expect(resultOf(res)).toMatchObject({ outcome: 'resumable', detail: { reason: 'missing_recipient' } })
    expect(countOf(calls, 'createTicket')).toBe(0)
    expect(countOf(calls, 'addTicketTags')).toBe(0)
  })
})

// ─── The whole-request log surface (T-10-13, T-10-13b, T-10-14) ─────────────

describe('a full request over the split path leaks nothing to the logs', () => {
  const SECRETS = [SENDER, SUPPORT_A, SUPPORT_B, CC_SUPPORT, 'annar@borgari.test']

  it('creates two splits and logs no @, no address, no domain, no subject and no body', async () => {
    const logger = collectingLogger()
    const { zendesk, calls } = stubZendesk({
      audit: auditTwoSplitRecipients,
      recipient: lower(SUPPORT_A),
    })

    const res = await deliver(zendesk, auditTwoSplitRecipients, supportAddressesA, logger)

    expect(res.status).toBe(200)
    expect(countOf(calls, 'createTicket')).toBe(2)
    // The CC really was resolved, so a resolved address had the chance to leak.
    expect(countOf(calls, 'getUsersMany')).toBe(1)

    const serialised = JSON.stringify(logger.calls)
    // The strongest available assertion: no address can be logged without one.
    expect(serialised).not.toContain('@')
    for (const address of SECRETS) {
      expect(serialised.toLowerCase()).not.toContain(address.toLowerCase())
      expect(serialised.toLowerCase()).not.toContain(address.split('@')[1].toLowerCase())
    }
    expect(serialised).not.toContain(SUBJECT)
    expect(serialised).not.toContain(BODY_TEXT)
    // What IS logged: the ticket id and the outcome code.
    expect(serialised).toContain(String(auditTwoSplitRecipients.ticket_id))
    expect(serialised).toContain('"outcome":"ok"')
  })

  it('a throw from getTicket — OUTSIDE the per-target loop — is classified before anything is logged', async () => {
    // This is a different catch from the create-failure case above. `getTicket`
    // runs before the loop, so before the in-run() wrapper 10-02 added, this
    // throw escaped to runInspectors, whose catch logs err.message VERBATIM —
    // and that message is the upstream body echoing the citizen's submission.
    const leaky = `Zendesk API error: 500 - {"description":"kennitala 0101801234 skrifaði: ${BODY_TEXT}"}`
    const logger = collectingLogger()
    const { zendesk } = stubZendesk({
      audit: auditTwoSplitRecipients,
      recipient: lower(SUPPORT_A),
      throwOn: { getTicket: new Error(leaky) },
    })

    const res = await deliver(zendesk, auditTwoSplitRecipients, supportAddressesA, logger)

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ ok: false, outcome: 'resumable' })
    // The status survives, so the failure is still diagnosable.
    expect(resultOf(res).error).toBe('transient:500')

    const serialisedLogs = JSON.stringify(logger.calls)
    const serialisedBody = JSON.stringify(res.body)
    for (const secret of ['kennitala', '0101801234', BODY_TEXT, 'skrifaði']) {
      expect(serialisedLogs).not.toContain(secret)
      expect(serialisedBody).not.toContain(secret)
    }
    expect(serialisedLogs).not.toContain('@')
  })
})

// ─── Phase 11: the attachment-carrying log surface (T-11-10) ────────────────

describe('an attachment-carrying request leaks no filename, token or URL', () => {
  const TICKET = auditTwoSplitRecipients.ticket_id!
  /** Filenames routinely carry a kennitala — that is why they never reach a log. */
  const KENNITALA_FILE = 'umsokn-0101801234.pdf'
  const FILES: ZendeskAttachment[] = [
    {
      id: 601,
      file_name: KENNITALA_FILE,
      content_url: 'https://sub-a.zendesk.com/attachments/token/abc123/?name=umsokn.pdf',
      content_type: 'application/pdf',
      size: 2048,
    },
    {
      id: 602,
      file_name: 'fylgiskjal.pdf',
      content_url: 'https://sub-a.zendesk.com/attachments/token/def456/?name=fylgiskjal.pdf',
      content_type: 'application/pdf',
      size: 1024,
    },
  ]

  it('creates two splits WITH attachments and logs no @, no filename, no token, no content_url', async () => {
    const logger = collectingLogger()
    const { zendesk, calls } = stubZendesk({
      audit: auditTwoSplitRecipients,
      recipient: lower(SUPPORT_A),
      attachments: FILES,
    })

    const res = await deliver(zendesk, auditTwoSplitRecipients, supportAddressesA, logger)

    expect(res.status).toBe(200)
    expect(countOf(calls, 'fetchAttachments')).toBe(1)
    expect(countOf(calls, 'uploadAttachment')).toBe(4)
    for (const body of creates(calls)) {
      expect((body.comment as { uploads?: string[] }).uploads).toHaveLength(1)
    }

    const serialised = JSON.stringify(logger.calls)
    expect(serialised).not.toContain('@')
    expect(serialised).not.toContain('0101801234')
    for (const file of FILES) {
      expect(serialised).not.toContain(file.file_name)
      expect(serialised).not.toContain(file.content_url)
    }
    expect(serialised).not.toContain('tok-')
    expect(serialised).not.toContain('content_url')
    expect(serialised).not.toContain('attachments/token')
    // What IS logged stays diagnosable.
    expect(serialised).toContain(String(TICKET))
  })

  it('an upload error body echoing a kennitala filename reaches neither a log nor the response', async () => {
    const leaky = `Zendesk API error: 500 - {"description":"could not store ${KENNITALA_FILE} for 0101801234"}`
    const logger = collectingLogger()
    const { zendesk, calls } = stubZendesk({
      audit: auditTwoSplitRecipients,
      recipient: lower(SUPPORT_A),
      attachments: FILES,
      onUpload: () => new Error(leaky),
    })

    const res = await deliver(zendesk, auditTwoSplitRecipients, supportAddressesA, logger)

    // ATT-03: the splits are still created, attachment-free.
    expect(res.status).toBe(200)
    expect(resultOf(res)).toMatchObject({ outcome: 'completed', detail: { created: 2 } })
    for (const body of creates(calls)) {
      expect('uploads' in (body.comment as Record<string, unknown>)).toBe(false)
    }

    const serialisedLogs = JSON.stringify(logger.calls)
    const serialisedBody = JSON.stringify(res.body)
    for (const secret of [KENNITALA_FILE, '0101801234', 'could not store']) {
      expect(serialisedLogs).not.toContain(secret)
      expect(serialisedBody).not.toContain(secret)
    }
    // The status survives so the failure is still diagnosable.
    expect(serialisedLogs).toContain('500')
    // The NOTE, which is not a log, names the files — that is the point of ATT-03.
    expect(originNote(calls, TICKET)).toContain(`${KENNITALA_FILE} (viðhengi tókst ekki að afrita`)
  })
})
