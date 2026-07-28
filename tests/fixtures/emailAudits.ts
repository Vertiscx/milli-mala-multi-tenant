/**
 * Create-audit fixtures modelled on the d3v-vertis probe payloads
 * (tickets 168/169, and the ticket-171 experiment that corrected the
 * TO/CC reading). Every fixture below encodes one observed shape — none of
 * them is invented from the API reference.
 *
 * Addresses are synthetic `.test` domains. No real citizen or institution
 * address appears in this repo.
 */

import type { ZendeskAudit, ZendeskRecipientAddress } from '../../src/platform/types.js'

/** The citizen who sent the mail. Appears in `original_recipients` too. */
export const SENDER = 'Borgari@borgari.test'

/** The two support addresses the citizen put on one mail (probe: ticket 168). */
export const SUPPORT_A = 'thjonusta@stofnun.test'
export const SUPPORT_B = 'Annad@stofnun.test'

/** A support address that arrived as a raw STRING inside `email_ccs`. */
export const CC_SUPPORT = 'afrit@stofnun.test'

/** An end-user CC, which Zendesk reports as a numeric user id, not an address. */
export const CC_USER_ID = 90210

/**
 * Probe observation (ticket 168 / 171): one mail addressed to two support
 * addresses produces `original_recipients` containing BOTH of them plus the
 * sender's own address, in the order the mail carried them; `email_ccs` is a
 * MIXED array of "every recipient except the receiving address" — one raw
 * string here, one numeric end-user id — and it is NOT the CC header.
 *
 * `via.source.to.address` is set to the OTHER support address on purpose:
 * on ticket 171 this field held a recipient that was not the receiving
 * address, which is why the context treats it as informational only.
 */
export const auditMultiRecipient: ZendeskAudit = {
  id: 5001,
  ticket_id: 171,
  created_at: '2026-07-27T09:00:00Z',
  via: {
    // Documented channel value is `mail` — NOT `email`. Both donor
    // implementations filter on the wrong string.
    channel: 'mail',
    source: {
      from: {
        address: SENDER,
        name: 'Borgari Borgarason',
        original_recipients: [SENDER, SUPPORT_A, SUPPORT_B],
      },
      to: {
        address: SUPPORT_B,
        name: 'Stofnun',
        email_ccs: [CC_SUPPORT, CC_USER_ID],
      },
    },
  },
}

/**
 * Probe observation: the ordinary 99% case — one recipient, nothing to split.
 * Structurally distinct from an audit that has not materialised yet.
 */
export const auditSingleRecipient: ZendeskAudit = {
  id: 5002,
  ticket_id: 172,
  created_at: '2026-07-27T09:05:00Z',
  via: {
    channel: 'mail',
    source: {
      from: { address: SENDER, original_recipients: [SUPPORT_A] },
      to: { address: SUPPORT_A, email_ccs: [] },
    },
  },
}

/**
 * Probe observation: a web-form / API ticket. The Create audit exists and is
 * complete — there is simply no mail envelope on it. Answering this 200 is
 * correct; answering it 409 would make Zendesk redeliver forever.
 */
export const auditNoEmailSource: ZendeskAudit = {
  id: 5003,
  ticket_id: 173,
  created_at: '2026-07-27T09:10:00Z',
  via: {
    channel: 'web',
    source: { to: { address: SUPPORT_A } },
  },
}

/**
 * Probe observation (the SPLT-07 shape): a FOLLOW-UP ticket. Its ticket-level
 * `via` is the follow-up envelope and carries no `original_recipients`; the
 * mail envelope sits on an INNER `events[]` entry. Treating this as
 * "not an email ticket" would answer 200 and permanently consume the event.
 */
export const auditFollowUpInnerEvent: ZendeskAudit = {
  id: 5004,
  ticket_id: 174,
  created_at: '2026-07-27T09:15:00Z',
  via: {
    channel: 'follow_up',
    source: { to: { address: SUPPORT_A } },
  },
  events: [
    { id: 1, type: 'Create', field_name: 'subject' },
    {
      id: 2,
      type: 'Comment',
      via: {
        channel: 'mail',
        source: {
          from: { address: SENDER, original_recipients: [SUPPORT_A, SUPPORT_B] },
          to: { address: SUPPORT_A, email_ccs: [CC_USER_ID] },
        },
      },
    },
  ],
}

/**
 * Both levels carry an envelope. The audit's OWN via wins — the inner-event
 * walk is a fallback, never an override.
 */
export const auditBothEnvelopes: ZendeskAudit = {
  id: 5005,
  ticket_id: 175,
  created_at: '2026-07-27T09:20:00Z',
  via: {
    channel: 'mail',
    source: { from: { address: SENDER, original_recipients: [SUPPORT_A] } },
  },
  events: [
    {
      id: 1,
      via: {
        channel: 'mail',
        source: { from: { address: SENDER, original_recipients: [CC_SUPPORT] } },
      },
    },
  ],
}

/**
 * The audit race: Zendesk fires the trigger before the Create audit is
 * queryable, so the audits array comes back EMPTY. This is not "no
 * recipients" — conflating the two is the silent-drop bug this phase exists
 * to prevent.
 */
export const auditsEmpty: ZendeskAudit[] = []

// ─── Support-address fixtures (Phase 10) ─────────────────────────────

/** The two brands this account serves. Numeric, as Zendesk reports them. */
export const BRAND_A = 4001
export const BRAND_B = 4002

/**
 * A support address on THIS account that Zendesk reports with no `brand_id`.
 * Brand resolution must fail closed for it — never fall back to the account
 * default brand.
 */
export const UNMAPPED_SUPPORT = 'oskilgreint@stofnun.test'

/**
 * Deliberately NOT in `supportAddressesA`. It stands in for any address the
 * gateway must never write to: an ordinary citizen, an external body, or a
 * support address belonging to ANOTHER of our Zendesk accounts — all three are
 * structurally identical from here, because we hold only this account's list
 * (SPLT-03).
 */
export const EXTERNAL_ADDRESS = 'thjonusta@onnur-stofnun.test'

/**
 * This account's `recipient_addresses` listing, as `listRecipientAddresses`
 * returns it: lowercased emails (Zendesk normalises them), one address per
 * brand, plus the unmapped one. No `enabled` flag — it is not in the schema.
 */
export const supportAddressesA: ZendeskRecipientAddress[] = [
  { id: 701, email: SUPPORT_A.toLowerCase(), brand_id: BRAND_A, default: true },
  { id: 702, email: SUPPORT_B.toLowerCase(), brand_id: BRAND_B },
  { id: 703, email: CC_SUPPORT.toLowerCase(), brand_id: BRAND_A },
  { id: 704, email: UNMAPPED_SUPPORT },
]

/**
 * Twelve support addresses on one brand, for the fan-out cap
 * (`MAX_SPLITS_PER_EVENT` is 10). Not a probe shape — a mail loop or a
 * mass-mailed address list is exactly the case the cap exists for, and it
 * cannot be exercised with the four-address listing above.
 */
export const MANY_SUPPORT: string[] = Array.from(
  { length: 12 },
  (_, i) => `deild${String(i + 1).padStart(2, '0')}@stofnun.test`
)

export const supportAddressesMany: ZendeskRecipientAddress[] = MANY_SUPPORT.map((email, i) => ({
  id: 800 + i,
  email,
  brand_id: BRAND_A,
}))

/**
 * THIRTEEN support addresses. One is the receiving address, so a run built on
 * this list has TWELVE extra targets — the cap is 10, which leaves exactly two
 * to be named `fjöldatakmörkum náð` in the origin note. `MANY_SUPPORT` is
 * deliberately left at twelve: the wave-2 orchestration tests are written
 * against that length.
 */
export const MANY_SUPPORT_13: string[] = [...MANY_SUPPORT, 'deild13@stofnun.test']

export const supportAddressesMany13: ZendeskRecipientAddress[] = MANY_SUPPORT_13.map((email, i) => ({
  id: 820 + i,
  email,
  brand_id: BRAND_A,
}))

/**
 * Build a Create audit whose envelope carries the sender plus `addresses`, in
 * that order. Same shape as `auditMultiRecipient` — the resume and fan-out
 * tests need several recipient counts, and an inlined envelope per case would
 * put the probe-observed shape in a place no one maintains.
 */
export function supportAudit(ticketId: number, addresses: readonly string[]): ZendeskAudit {
  return {
    id: 5900 + ticketId,
    ticket_id: ticketId,
    created_at: '2026-07-28T09:00:00Z',
    via: {
      channel: 'mail',
      source: {
        from: { address: SENDER, original_recipients: [SENDER, ...addresses] },
        to: { address: addresses[1] ?? addresses[0], email_ccs: [] },
      },
    },
  }
}

/** Receiving address plus THREE extra support targets — the crash-resume shape. */
export const auditThreeSupportRecipients: ZendeskAudit = supportAudit(177, MANY_SUPPORT.slice(0, 4))

/** Receiving address plus TEN extra targets — exactly the fan-out cap. */
export const auditTenSupportTargets: ZendeskAudit = supportAudit(178, MANY_SUPPORT.slice(0, 11))

/** Receiving address plus TWELVE extra targets — two beyond the cap. */
export const auditTwelveSupportRecipients: ZendeskAudit = supportAudit(179, MANY_SUPPORT_13)
