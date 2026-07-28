/**
 * EmailContext — built once per event, from exactly ONE Zendesk API call.
 *
 * Three things make this file load-bearing:
 *
 * 1. Tri-state readiness. Zendesk fires the trigger before the Create audit is
 *    queryable, so an empty audits array means "not yet", not "no recipients".
 *    Collapsing the two would answer 200, permanently consume the delivery and
 *    silently drop every recipient but one — the exact bug this milestone
 *    exists to fix (T-09-15).
 * 2. The recipient reading is the CORRECTED one (ticket-171 experiment). There
 *    is no To/Cc split and no matched address; see buildEmailContext.
 * 3. Data minimisation. Beyond the one already-fetched audit and the derived
 *    address sets, nothing is retained (SKEL-08, T-09-11).
 */

import type { ZendeskAudit, ZendeskVia } from '../../platform/types.js'
import type { EmailContext, EmailContextArgs, EmailContextResult } from './types.js'

/**
 * The audit race is bounded IN-REQUEST: two extra attempts, ~250ms then
 * ~500ms. After that the answer is 409, so Zendesk redelivers the event — it
 * is never 200. The ladder is deliberately short: the total added latency
 * stays far inside Zendesk's webhook timeout, and a longer wait would trade a
 * cheap redelivery for a held-open connection (T-09-14).
 */
export const AUDIT_RETRY_DELAYS_MS: readonly number[] = [250, 500]

/** Default sleep. Injected in tests so the retry ladder is asserted, not waited on. */
const defaultSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function hasEnvelope(via: ZendeskVia | undefined): boolean {
  return Array.isArray(via?.source?.from?.original_recipients)
}

/**
 * Resolve the mail envelope for an audit.
 *
 * The audit's own `via.source` wins when it carries `from.original_recipients`.
 * Otherwise the audit's inner `events[]` are walked and the first entry with an
 * envelope is used.
 *
 * That walk is NOT defensive padding. A follow-up ticket's ticket-level `via`
 * is the follow-up envelope and carries no recipients; the mail envelope sits
 * on an inner event. Skipping the walk would classify every follow-up as
 * "not an email ticket", answer 200, permanently consume the event and
 * silently drop the citizen's other inquiries (T-09-15b). SPLT-07 in Phase 10
 * is written against this seam. The walk costs zero extra API calls — the
 * events are already inside the audit we fetched.
 *
 * Never filter on `via.channel` while walking: the documented value is `mail`,
 * and both reference implementations wrongly filter on `'email'`.
 */
export function findEmailSource(audit: ZendeskAudit): ZendeskVia['source'] | null {
  if (hasEnvelope(audit.via)) return audit.via!.source!
  for (const event of audit.events ?? []) {
    if (hasEnvelope(event.via)) return event.via!.source!
  }
  return null
}

/** Lowercase + trim + dedupe, preserving first-seen order. */
function normalizeAddresses(values: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const normalized = value.trim().toLowerCase()
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    out.push(normalized)
  }
  return out
}

/**
 * Build the context for one event, or explain why there is none.
 *
 * The recipient reading below is the CORRECTED one. The ticket-171 experiment
 * revoked two earlier assumptions:
 *
 *   - `email_ccs` is "all recipients EXCEPT the receiving address", not the Cc
 *     header. Its string entries can be To-recipients. So no To/Cc split is
 *     claimed here — it is not recoverable from the API.
 *   - `via.source.to.address` held the OTHER To-recipient, not the receiving
 *     address. `viaToAddress` is therefore informational and untrusted; there
 *     is no `matchedAddress` field, and nothing may key off it.
 *
 * The authoritative receiving address is `ticket.recipient`, which is
 * deliberately NOT fetched here — that would be a second API call on the 99%
 * path, which SKEL-08 forbids. Phase 10 reads it from the ticket fetch the
 * split path already needs. The 99% bail decision is the COUNT of support
 * addresses among `otherRecipients`, never a matched address, and never
 * "the first entry" of the recipient list.
 */
export async function buildEmailContext(args: EmailContextArgs): Promise<EmailContextResult> {
  const { account, ticketId, zendesk, logger, sleep = defaultSleep, startedAt = Date.now() } = args

  let audit: ZendeskAudit | undefined
  for (let attempt = 0; attempt <= AUDIT_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) await sleep(AUDIT_RETRY_DELAYS_MS[attempt - 1])
    const audits = await zendesk.getTicketAudits(ticketId, { pageSize: 1 })
    if (audits.length > 0) {
      audit = audits[0]
      break
    }
  }
  if (!audit) return { state: 'not_ready' }

  const source = findEmailSource(audit)
  if (!source) return { state: 'no_email_source' }

  const sender = source.from?.address ? source.from.address.trim().toLowerCase() : null
  const originalRecipients = normalizeAddresses(source.from?.original_recipients ?? [])
  const rawCcs = source.to?.email_ccs ?? []
  const ccStrings = normalizeAddresses(rawCcs.filter((v): v is string => typeof v === 'string'))
  const ccUserIds = [...new Set(rawCcs.filter((v): v is number => typeof v === 'number'))]
  const otherRecipients = originalRecipients.filter(address => address !== sender)
  const viaToAddress = source.to?.address ? source.to.address.trim().toLowerCase() : null

  const context: EmailContext = {
    account,
    ticketId,
    createAudit: audit,
    sender,
    viaToAddress,
    originalRecipients,
    otherRecipients,
    ccStrings,
    ccUserIds,
    zendesk,
    logger,
    startedAt,
  }
  return { state: 'ready', context }
}

/**
 * Resolve the numeric `email_ccs` entries to addresses.
 *
 * For the Phase 10 SPLIT path only. Calling it on the 99% path would add a
 * per-event API call that SKEL-08 forbids, so nothing in this phase calls it.
 *
 * The consequence, stated plainly rather than implied away: in Phase 9 the CC
 * set contains only the raw-string entries, so an end-user CC's address is
 * simply not visible in the context. Nothing downstream acts on the recipient
 * sets in this phase, and Phase 10 filters them against the account's support
 * addresses before writing anything.
 */
export async function resolveCcUserAddresses(
  ctx: EmailContext,
  opts: { timeoutMs?: number } = {}
): Promise<string[]> {
  if (ctx.ccUserIds.length === 0) return []
  // The no-timeout call is issued with its ORIGINAL argument list rather than a
  // trailing `{}`: `timeoutMs` is an opt-in for the split path, and every
  // pre-existing caller must keep handing `fetchWithTimeout` `undefined` so
  // REQUEST_TIMEOUT_MS stays in force unchanged.
  const users =
    opts.timeoutMs === undefined
      ? await ctx.zendesk.getUsersMany([...ctx.ccUserIds])
      : await ctx.zendesk.getUsersMany([...ctx.ccUserIds], opts)
  return normalizeAddresses(users.map(u => u.email).filter((e): e is string => typeof e === 'string'))
}
