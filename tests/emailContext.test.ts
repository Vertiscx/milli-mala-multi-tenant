/**
 * EmailContext — audit-race tri-state, recipient extraction, data minimisation.
 *
 * The load-bearing assertions here are the NEGATIVE ones: exactly one API
 * call, zero user lookups, no ticket/subject/body on the context, and
 * "audit not ready" never collapsing into "single recipient".
 */

import { describe, it, expect, vi } from 'vitest'
import {
  AUDIT_RETRY_DELAYS_MS,
  buildEmailContext,
  findEmailSource,
  resolveCcUserAddresses,
} from '../src/services/email/context.js'
import type { EmailAccountConfig, EmailContext } from '../src/services/email/types.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type { Logger, ZendeskAudit, ZendeskUser } from '../src/platform/types.js'
import {
  CC_SUPPORT,
  CC_USER_ID,
  SENDER,
  SUPPORT_A,
  SUPPORT_B,
  auditBothEnvelopes,
  auditFollowUpInnerEvent,
  auditMultiRecipient,
  auditNoEmailSource,
  auditSingleRecipient,
  auditsEmpty,
} from './fixtures/emailAudits.js'

const ACCOUNT: EmailAccountConfig = {
  key: 'acct-a',
  name: 'Account A',
  auth: { type: 'api_token' },
  zendesk: {
    subdomain: 'sub-a',
    email: 'agent@example.test',
    apiToken: 'aT9xR4mK7nQ2vL5jW8pY6cB3fH1gD0eZ',
    webhookSecret: 'sA7kX2mNpQ4vR6jL8cY1bT3fH5gD0eWq',
  },
}

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

/** A client whose audit responses are scripted per attempt. */
function fakeClient(responses: ZendeskAudit[][], users: ZendeskUser[] = []) {
  let attempt = 0
  const getTicketAudits = vi.fn(async (_id: number, _opts?: { pageSize?: number }) => {
    const page = responses[attempt] ?? responses[responses.length - 1] ?? []
    attempt += 1
    return page
  })
  const getUsersMany = vi.fn(async (_ids: number[]) => users)
  return { getTicketAudits, getUsersMany } as unknown as ZendeskClient & {
    getTicketAudits: ReturnType<typeof vi.fn>
    getUsersMany: ReturnType<typeof vi.fn>
  }
}

function recordingSleep() {
  const delays: number[] = []
  const sleep = vi.fn(async (ms: number) => { delays.push(ms) })
  return { sleep, delays }
}

async function build(
  responses: ZendeskAudit[][],
  overrides: Partial<Parameters<typeof buildEmailContext>[0]> = {}
) {
  const zendesk = fakeClient(responses)
  const { sleep, delays } = recordingSleep()
  const result = await buildEmailContext({
    account: ACCOUNT,
    ticketId: 171,
    zendesk,
    logger: silentLogger,
    sleep,
    ...overrides,
  })
  return { result, zendesk, sleep, delays }
}

function readyContext(result: Awaited<ReturnType<typeof buildEmailContext>>): EmailContext {
  if (result.state !== 'ready') throw new Error(`expected ready, got ${result.state}`)
  return result.context
}

describe('buildEmailContext — the 99% path costs one API call', () => {
  it('returns state ready after exactly one getTicketAudits call', async () => {
    const { result, zendesk, sleep } = await build([[auditSingleRecipient]])
    expect(result.state).toBe('ready')
    expect(zendesk.getTicketAudits).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('asks for page size 1', async () => {
    const { zendesk } = await build([[auditSingleRecipient]])
    expect(zendesk.getTicketAudits).toHaveBeenCalledWith(171, { pageSize: 1 })
  })

  it('performs no user lookup', async () => {
    const { zendesk } = await build([[auditMultiRecipient]])
    expect(zendesk.getUsersMany).not.toHaveBeenCalled()
  })
})

describe('buildEmailContext — the audit race is a distinct state (T-09-15)', () => {
  it('retries after 250ms then 500ms and succeeds when a later attempt has the audit', async () => {
    const { result, zendesk, delays } = await build([[], [], [auditMultiRecipient]])
    expect(result.state).toBe('ready')
    expect(zendesk.getTicketAudits).toHaveBeenCalledTimes(3)
    expect(delays).toEqual([250, 500])
  })

  it('stops retrying as soon as the audit appears', async () => {
    const { result, zendesk, delays } = await build([[], [auditMultiRecipient], [auditMultiRecipient]])
    expect(result.state).toBe('ready')
    expect(zendesk.getTicketAudits).toHaveBeenCalledTimes(2)
    expect(delays).toEqual([250])
  })

  it('returns not_ready — never ready with an empty recipient list — after three empty responses', async () => {
    const { result, zendesk, delays } = await build([auditsEmpty, auditsEmpty, auditsEmpty])
    expect(result.state).toBe('not_ready')
    expect(result).toEqual({ state: 'not_ready' })
    expect(zendesk.getTicketAudits).toHaveBeenCalledTimes(AUDIT_RETRY_DELAYS_MS.length + 1)
    expect(delays).toEqual([...AUDIT_RETRY_DELAYS_MS])
  })

  it('exposes a bounded retry ladder — total in-request wait stays far under the webhook timeout (T-09-14)', () => {
    expect(AUDIT_RETRY_DELAYS_MS).toEqual([250, 500])
    const total = AUDIT_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)
    expect(total).toBeLessThan(2000)
  })
})

describe('buildEmailContext — no_email_source is not not_ready', () => {
  it('returns no_email_source for a Create audit with no from envelope', async () => {
    const { result, zendesk, sleep } = await build([[auditNoEmailSource]])
    expect(result).toEqual({ state: 'no_email_source' })
    expect(zendesk.getTicketAudits).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('is structurally distinguishable from not_ready', async () => {
    const notReady = await build([auditsEmpty, auditsEmpty, auditsEmpty])
    const noSource = await build([[auditNoEmailSource]])
    expect(notReady.result.state).not.toBe(noSource.result.state)
  })
})

describe('findEmailSource — follow-up envelopes live on inner events (T-09-15b)', () => {
  it('finds the envelope on an inner event when the audit via has none', () => {
    const source = findEmailSource(auditFollowUpInnerEvent)
    expect(source?.from?.original_recipients).toEqual([SUPPORT_A, SUPPORT_B])
  })

  it('prefers the audit own via.source when both carry an envelope', () => {
    const source = findEmailSource(auditBothEnvelopes)
    expect(source?.from?.original_recipients).toEqual([SUPPORT_A])
  })

  it('returns null when neither level carries an envelope', () => {
    expect(findEmailSource(auditNoEmailSource)).toBeNull()
  })

  it('returns null for an audit with no via and no events', () => {
    const bare: ZendeskAudit = { id: 1, ticket_id: 2, created_at: '2026-07-27T00:00:00Z' }
    expect(findEmailSource(bare)).toBeNull()
  })

  it('does not filter on via.channel — the documented value is mail, not email', () => {
    const oddChannel: ZendeskAudit = {
      id: 1,
      ticket_id: 2,
      created_at: '2026-07-27T00:00:00Z',
      events: [{ via: { channel: 'mail', source: { from: { address: SENDER, original_recipients: [SUPPORT_A] } } } }],
    }
    expect(findEmailSource(oddChannel)?.from?.address).toBe(SENDER)
  })
})

describe('buildEmailContext — a follow-up ticket resolves to ready', () => {
  it('is ready from the inner event with no additional API call', async () => {
    const { result, zendesk } = await build([[auditFollowUpInnerEvent]])
    const ctx = readyContext(result)
    expect(zendesk.getTicketAudits).toHaveBeenCalledTimes(1)
    expect(ctx.originalRecipients).toEqual([SUPPORT_A.toLowerCase(), SUPPORT_B.toLowerCase()])
    expect(ctx.otherRecipients).toEqual([SUPPORT_A.toLowerCase(), SUPPORT_B.toLowerCase()])
  })
})

describe('buildEmailContext — recipient extraction (ticket-171 corrected reading)', () => {
  it('lowercases, dedupes and preserves the order of original_recipients', async () => {
    const ctx = readyContext((await build([[auditMultiRecipient]])).result)
    expect(ctx.originalRecipients).toEqual([
      SENDER.toLowerCase(),
      SUPPORT_A.toLowerCase(),
      SUPPORT_B.toLowerCase(),
    ])
  })

  it('otherRecipients is original_recipients minus the sender — no To/Cc split is claimed', async () => {
    const ctx = readyContext((await build([[auditMultiRecipient]])).result)
    expect(ctx.sender).toBe(SENDER.toLowerCase())
    expect(ctx.otherRecipients).toEqual([SUPPORT_A.toLowerCase(), SUPPORT_B.toLowerCase()])
    // The CC'd support address stays OUT of otherRecipients only because it
    // was never in original_recipients — it is not subtracted.
    expect(ctx.otherRecipients).not.toContain(CC_SUPPORT)
  })

  it('splits email_ccs by type: strings into ccStrings, numeric user ids into ccUserIds', async () => {
    const ctx = readyContext((await build([[auditMultiRecipient]])).result)
    expect(ctx.ccStrings).toEqual([CC_SUPPORT])
    expect(ctx.ccUserIds).toEqual([CC_USER_ID])
  })

  it('carries numeric CC ids unresolved — an end-user CC address can legitimately remain unseen in this phase', async () => {
    const { result, zendesk } = await build([[auditFollowUpInnerEvent]])
    const ctx = readyContext(result)
    expect(ctx.ccStrings).toEqual([])
    expect(ctx.ccUserIds).toEqual([CC_USER_ID])
    expect(zendesk.getUsersMany).not.toHaveBeenCalled()
  })

  it('exposes viaToAddress as informational only, and has no matchedAddress field', async () => {
    const ctx = readyContext((await build([[auditMultiRecipient]])).result)
    // On ticket 171 this held the OTHER To-recipient, not the receiving
    // address — which is exactly why nothing may key off it.
    expect(ctx.viaToAddress).toBe(SUPPORT_B.toLowerCase())
    expect(Object.keys(ctx)).not.toContain('matchedAddress')
    expect((ctx as Record<string, unknown>).matchedAddress).toBeUndefined()
  })

  it('treats a genuinely single recipient as ready with one other recipient', async () => {
    const ctx = readyContext((await build([[auditSingleRecipient]])).result)
    expect(ctx.otherRecipients).toEqual([SUPPORT_A])
    expect(ctx.ccStrings).toEqual([])
    expect(ctx.ccUserIds).toEqual([])
  })

  it('handles an audit whose envelope carries no recipients at all without throwing', async () => {
    const audit: ZendeskAudit = {
      id: 9, ticket_id: 9, created_at: '2026-07-27T00:00:00Z',
      via: { channel: 'mail', source: { from: { address: SENDER, original_recipients: [] } } },
    }
    const ctx = readyContext((await build([[audit]])).result)
    expect(ctx.originalRecipients).toEqual([])
    expect(ctx.otherRecipients).toEqual([])
    expect(ctx.viaToAddress).toBeNull()
  })

  it('dedupes repeated recipients and trims surrounding whitespace', async () => {
    const audit: ZendeskAudit = {
      id: 10, ticket_id: 10, created_at: '2026-07-27T00:00:00Z',
      via: {
        channel: 'mail',
        source: {
          from: { address: SENDER, original_recipients: [`  ${SUPPORT_A}  `, SUPPORT_A.toUpperCase(), SUPPORT_B] },
          to: { address: SUPPORT_A, email_ccs: [CC_SUPPORT, CC_SUPPORT.toUpperCase(), 5, 5] },
        },
      },
    }
    const ctx = readyContext((await build([[audit]])).result)
    expect(ctx.originalRecipients).toEqual([SUPPORT_A.toLowerCase(), SUPPORT_B.toLowerCase()])
    expect(ctx.ccStrings).toEqual([CC_SUPPORT])
    expect(ctx.ccUserIds).toEqual([5])
  })
})

describe('EmailContext — data minimisation (T-09-11, SKEL-08)', () => {
  it('holds the Create audit and nothing about the message body', async () => {
    const ctx = readyContext((await build([[auditMultiRecipient]])).result)
    expect(ctx.createAudit).toBe(auditMultiRecipient)
    const keys = Object.keys(ctx)
    for (const forbidden of ['ticket', 'subject', 'description', 'body', 'comments', 'audits']) {
      expect(keys).not.toContain(forbidden)
    }
  })

  it('exposes exactly the contracted key set', async () => {
    const ctx = readyContext((await build([[auditMultiRecipient]])).result)
    expect(Object.keys(ctx).sort()).toEqual([
      'account', 'ccStrings', 'ccUserIds', 'createAudit', 'logger', 'originalRecipients',
      'otherRecipients', 'sender', 'startedAt', 'ticketId', 'viaToAddress', 'zendesk',
    ])
  })

  it('carries the account, ticket id and a numeric startedAt', async () => {
    const ctx = readyContext((await build([[auditMultiRecipient]], { startedAt: 1234 })).result)
    expect(ctx.account).toBe(ACCOUNT)
    expect(ctx.ticketId).toBe(171)
    expect(ctx.startedAt).toBe(1234)
  })
})

describe('resolveCcUserAddresses — the split path only', () => {
  it('resolves numeric CC ids to lowercased addresses when explicitly called', async () => {
    const zendesk = fakeClient([[auditMultiRecipient]], [
      { id: CC_USER_ID, name: 'CC', email: 'CC-User@borgari.test' },
    ])
    const result = await buildEmailContext({
      account: ACCOUNT, ticketId: 171, zendesk, logger: silentLogger, sleep: async () => {},
    })
    const ctx = readyContext(result)
    expect(zendesk.getUsersMany).not.toHaveBeenCalled()
    expect(await resolveCcUserAddresses(ctx)).toEqual(['cc-user@borgari.test'])
    expect(zendesk.getUsersMany).toHaveBeenCalledWith([CC_USER_ID])
  })

  it('returns an empty array without calling Zendesk when there are no numeric ids', async () => {
    const { result, zendesk } = await build([[auditSingleRecipient]])
    const ctx = readyContext(result)
    expect(await resolveCcUserAddresses(ctx)).toEqual([])
    expect(zendesk.getUsersMany).toHaveBeenCalledTimes(0)
  })
})
