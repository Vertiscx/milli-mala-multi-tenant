/**
 * The per-recipient create call: its deterministic idempotency key, the
 * full-fidelity request body, and the error classification the orchestrator
 * branches on.
 *
 * This module performs exactly one Zendesk write and holds no state.
 */

import { createHash } from 'node:crypto'
import type { ZendeskClient } from '../../../../platform/zendesk.js'

/** Every split ticket carries this tag. */
export const SPLIT_TAG = 'split_ticket'

/**
 * Written on the ORIGINAL ticket, last, once the fan-out has finished. It is a
 * COMPLETION marker, not an idempotency key — see `index.ts`.
 */
export const SPLIT_ORIGIN_TAG = 'split_origin'

/**
 * The deterministic idempotency key for one (account, ticket, recipient).
 *
 * WHY it is derived from the recipient rather than the invocation: the donor's
 * pattern mints a fresh key per invocation, which changes on every redelivery
 * and therefore protects against nothing — the whole failure mode idempotency
 * exists for is the SECOND delivery of the same event. Deriving the key from
 * data that is identical across deliveries is what makes the replay a no-op.
 *
 * Probe-confirmed live on d3v-vertis: replaying a create under the same key
 * returned `x-idempotency-lookup: hit`, the same ticket id and no duplicate,
 * inside a 2 h window (research C4).
 *
 * The recipient is trimmed and lowercased before hashing, so the same address
 * spelled differently by two mail clients cannot mint two keys and two tickets.
 * `node:crypto` is a Node builtin already used by `platform/webhookAuth.ts` —
 * no new dependency.
 */
export function splitIdempotencyKey(accountKey: string, ticketId: number, recipient: string): string {
  const normalized = recipient.trim().toLowerCase()
  const digest = createHash('sha256').update(normalized).digest('hex')
  return `split:${accountKey}:${ticketId}:${digest.slice(0, 16)}`
}

/** How a create failure should be handled by the caller. */
export type SplitErrorKind = 'permanent' | 'transient' | 'rate_limited'

/** The parts of the original ticket a split reproduces. */
export interface SplitSource {
  subject: string
  bodyHtml: string
  requesterId: number
  authorId: number
}

/**
 * Create one split ticket and return its id.
 */
export async function createSplitTicket(args: {
  zendesk: ZendeskClient
  accountKey: string
  originTicketId: number
  source: SplitSource
  recipient: string
  brandId: number
  timeoutMs?: number
  /**
   * The upload token this recipient's files were bundled under (Phase 11,
   * LD-01). Set ⇒ the files ride IN this create and the `Idempotency-Key`
   * header is dropped; absent ⇒ the body and the header are exactly Phase 10's.
   */
  uploadToken?: string
}): Promise<number> {
  const key = splitIdempotencyKey(args.accountKey, args.originTicketId, args.recipient)

  // For an ATTACHMENT-FREE create nothing in this object may vary between runs
  // — no `Date.now()`, no array built by iterating a Set, no interpolated
  // duration, no counter. Zendesk hard-fails an idempotent replay whose body
  // differs from the original (`IdempotentRequestError`), so an unstable body
  // converts a harmless redelivery into a permanent failure. The key order is a
  // fixed literal for the same reason: it is what makes the serialised bytes
  // reproducible.
  //
  // An ATTACHMENT-BEARING create cannot meet that bar, and this is the whole of
  // LD-02 — written out here because the missing header otherwise reads as an
  // obvious omission a future reader would "restore":
  //
  //   - Upload tokens are minted per ATTEMPT. A redelivery re-uploads and gets
  //     different tokens, so the body is NOT byte-stable by construction. No
  //     amount of care with key ordering changes that.
  //   - Zendesk answers a replayed `Idempotency-Key` whose body differs with
  //     `400 IdempotentRequestError`, and `classifySplitError` maps 400 to
  //     `permanent`. The recipient would then be NAMED in the origin note as a
  //     permanent failure and never created. That is a correctness regression,
  //     not a slowdown — which is why the header is dropped rather than the
  //     design.
  //   - `external_id` is unchanged, durable, and immediately consistent
  //     (probe-verified 2026-07-28, ticket 176). It is the PRIMARY defence: the
  //     step-7b pre-flight in `index.ts` reads it back and skips already-created
  //     targets, so redelivery protection does not depend on the header at all.
  //     The header only ever covered a 2 h window; `external_id` has no expiry.
  //   - What is GENUINELY lost, named so it is not rediscovered as a surprise:
  //     two simultaneous in-flight deliveries where neither has yet written an
  //     `external_id` the other can see. With the header the loser got a 409 and
  //     was named in the note; without it the loser creates a DUPLICATE. Narrow,
  //     accepted, and carried on the Phase 12 watch list (T-11-12).
  const body = {
    subject: args.source.subject,
    comment: {
      html_body: args.source.bodyHtml,
      public: true,
      author_id: args.source.authorId,
      ...(args.uploadToken ? { uploads: [args.uploadToken] } : {}),
    },
    requester_id: args.source.requesterId,
    recipient: args.recipient,
    brand_id: args.brandId,
    via: { channel: 'mail' },
    tags: [SPLIT_TAG],
    external_id: key,
  }

  const created = await args.zendesk.createTicket(body, {
    ...(args.uploadToken ? {} : { idempotencyKey: key }),
    timeoutMs: args.timeoutMs,
  })
  return created.id
}

/**
 * Classify a throw from the create call.
 *
 * The message shape is the one `ZendeskClient.apiError` produces:
 * `Zendesk API error: <status> - <body>`. Only the status is read; the body is
 * never returned, logged or propagated, because it echoes the submitted request
 * and that includes the citizen's comment.
 *
 * - `429` → `rate_limited`. The caller answers 503 and passes the backoff hint
 *   up as `detail.retry_after`.
 * - `400`, `409`, `422` → `permanent`. A malformed or unprocessable request, or
 *   an idempotent-replay body mismatch, cannot be fixed by retrying the
 *   IDENTICAL request — and the request is identical by construction, so a
 *   retry would only burn deliveries.
 * - everything else, including `401`, `403`, `404`, 5xx, timeouts and non-Error
 *   throws → `transient`.
 *
 * WHY `401`/`403` are transient rather than permanent, which looks wrong at
 * first glance: an auth failure fails for EVERY recipient at once, not for one.
 * Treating it as permanent would let the run "complete", write `split_origin`,
 * and lose every split forever behind a resume marker no later delivery can get
 * past. As transient it aborts the run, answers 409, and stays visible until an
 * operator fixes the credential.
 */
export function classifySplitError(err: unknown): SplitErrorKind {
  const message = err instanceof Error ? err.message : String(err ?? '')
  const status = /Zendesk API error: (\d{3})/.exec(message)?.[1]
  if (status === '429') return 'rate_limited'
  if (status === '400' || status === '409' || status === '422') return 'permanent'
  return 'transient'
}
