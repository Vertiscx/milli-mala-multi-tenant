/**
 * The ticket splitter: one erindi addressed to several of this account's
 * support addresses becomes one ticket per address.
 *
 * This file is the ORCHESTRATION only — the create body lives in `split.ts`,
 * the note text in `notes.ts`, the recipient classification in `addresses.ts`.
 * What is here is the order of operations, and that order is load-bearing at
 * every step: which call happens before which decision determines whether the
 * 99% path is free, whether a redelivery resumes or livelocks, and whether a
 * partial run can lose a citizen's inquiry behind a resume marker.
 *
 * NOTHING registers this inspector. It is constructed explicitly by its tests
 * in this plan and wired into the dispatch table in 10-03.
 */

import { classifyError } from '../../outcomes.js'
import { resolveCcUserAddresses } from '../../context.js'
import type { DownloadedAttachment } from '../../../../platform/types.js'
import type { EmailContext, InspectorResult } from '../../types.js'
// Type-only, so no runtime import cycle exists — the same pattern
// `services/email/types.ts` already uses for it.
import type { Inspector } from '../index.js'
import type { SupportAddressCache } from '../../addressCache.js'
import { indexSupportAddresses, matchSupportRecipients } from './addresses.js'
import { classifyDownloadFailure, loadAttachmentCaps } from './attachments.js'
import type { AttachmentCaps } from './attachments.js'
import { composeOriginNote, composeSplitNote } from './notes.js'
import type { AttachmentFailure, CreatedSplit, NoteRecipients, SplitFailure } from './notes.js'
import { SPLIT_ORIGIN_TAG, classifySplitError, createSplitTicket, splitIdempotencyKey } from './split.js'
import type { SplitSource } from './split.js'

/**
 * The fan-out cap. A mail loop or a mass-mailed address list must not turn one
 * event into dozens of government tickets, so this is an independent fourth
 * guard alongside the `split_origin` tag, the support-address match and the
 * deadline. Targets beyond the cap are NAMED in the origin note as
 * `fjöldatakmörkum náð` rather than silently dropped.
 */
export const MAX_SPLITS_PER_EVENT = 10

/**
 * The whole-run budget. Zendesk's webhook timeout is ~12 s, so finishing the
 * current split cleanly and answering 409 beats a held-open connection that
 * dies mid-write: a 409 is redelivered, a timeout is retried five times but
 * leaves the run's writes in an unknown state (T-10-09).
 */
export const SPLIT_DEADLINE_MS = 9000

/** Ceiling for any ONE call, so a single hung connection cannot eat the budget. */
export const SPLIT_CALL_TIMEOUT_MS = 8000

const NAME = 'ticket-split'

export interface TicketSplitDeps {
  addressCache: SupportAddressCache
  now?: () => number
  /**
   * The attachment caps (Phase 11). Optional, and resolved from the environment
   * ONCE at factory time when omitted — see `createTicketSplitInspector`.
   */
  attachmentCaps?: AttachmentCaps
}

/** The HTTP status out of a Zendesk client error, or null for anything else. */
function statusOf(err: unknown): string | null {
  const message = err instanceof Error ? err.message : String(err ?? '')
  return /Zendesk API error: (\d{3})/.exec(message)?.[1] ?? null
}

/**
 * The backoff hint, when the upstream body carried one. Only a bare integer is
 * read — nothing else from the body is retained, because it echoes the request
 * we submitted and that contains the citizen's comment.
 */
function retryAfterOf(err: unknown): number | undefined {
  const message = err instanceof Error ? err.message : String(err ?? '')
  const found = /retry[-_ ]?after"?\s*[:=]\s*"?(\d+)/i.exec(message)?.[1]
  return found === undefined ? undefined : Number(found)
}

interface SplitTarget {
  address: string
  brandId: number | null
  key: string
  /** Set when the resume pre-flight found the split a previous run created. */
  existingId: number | null
}

/**
 * Build the splitter. A FACTORY, not a module-level object: the support-address
 * cache is injected per route table and must never be reachable through a
 * module import, or one account's addresses would decide another account's
 * recipient matching — i.e. write a citizen's inquiry into the wrong
 * institution (T-09-13).
 */
export function createTicketSplitInspector(deps: TicketSplitDeps): Inspector {
  const now = deps.now ?? ((): number => Date.now())

  // Resolved HERE, at factory time, and never per run. `loadAttachmentCaps`
  // throws on a malformed value, so a typo in `EMAIL_SPLIT_MAX_ATTACHMENT_FILES`
  // must be a startup failure the operator sees immediately — reading it per
  // event would turn the same typo into a surprise on a citizen's erindi.
  const attachmentCaps = deps.attachmentCaps ?? loadAttachmentCaps()

  return {
    name: NAME,

    /**
     * The cheap synchronous predicate the seam promises — no I/O, cannot fail.
     * `otherRecipients` is `original_recipients` minus the sender, so a
     * genuinely single-recipient mail has length 1 and the 99% path costs zero
     * extra calls. That is SPLT-01's bail-fast, and the tests prove it by call
     * counting rather than by reading this line.
     */
    applies(ctx: EmailContext): boolean {
      return ctx.otherRecipients.length >= 2
    },

    async run(ctx: EmailContext): Promise<InspectorResult> {
      // The ENTIRE body is inside this try/catch, from the address-cache load
      // onward. `runInspectors` already has an outer catch, but it is the wrong
      // place for this one: it logs `err.message`, and for a Zendesk error that
      // message is `Zendesk API error: <status> - <body>` where the body echoes
      // the submitted request — including the citizen's comment (T-10-11b).
      // Catching here reduces the throw to a status kind before anything is
      // logged or returned.
      try {
        return await runSplit(ctx, deps, now, attachmentCaps)
      } catch (err) {
        const status = statusOf(err)
        ctx.logger.warn('ticket-split failed', {
          ticket_id: ctx.ticketId,
          kind: classifySplitError(err),
          status,
        })
        return {
          inspector: NAME,
          outcome: classifyError(err),
          // The classified kind plus the status ONLY — never the raw message.
          error: status ? `${classifySplitError(err)}:${status}` : classifySplitError(err),
          ...(retryAfterOf(err) === undefined ? {} : { detail: { retry_after: retryAfterOf(err) } }),
        }
      }
    },
  }
}

/** How one target's bundling sequence ended. The three outcomes are NOT alike. */
type UploadOutcome =
  /** Every file is under this one token; it rides in the create. */
  | { kind: 'uploaded'; token: string }
  /** A call THREW. This target goes out attachment-free, its files named. */
  | { kind: 'degraded' }
  /** The budget ran out. NOTHING may be created for this target. */
  | { kind: 'exhausted' }

async function runSplit(
  ctx: EmailContext,
  deps: TicketSplitDeps,
  now: () => number,
  caps: AttachmentCaps
): Promise<InspectorResult> {
  const remaining = (): number => SPLIT_DEADLINE_MS - (now() - ctx.startedAt)

  /**
   * The budgeted timeout for one wire call. The `Math.max(1, …)` guard is not
   * decoration: `AbortSignal.timeout(0)` aborts immediately and a negative
   * value throws, so an unguarded expression turns a nearly-exhausted budget
   * into a spurious failure instead of one last attempt.
   */
  const timeoutMs = (): number => Math.max(1, Math.min(SPLIT_CALL_TIMEOUT_MS, remaining()))

  /** True when there is no budget left to issue a call at all. */
  const exhausted = (): boolean => remaining() <= 0

  const stop = (step: string, counts: Record<string, number> = {}): InspectorResult => {
    ctx.logger.info('ticket-split stopped on deadline', { ticket_id: ctx.ticketId, step, ...counts })
    return { inspector: NAME, outcome: 'resumable', detail: { reason: 'deadline', step, ...counts } }
  }

  // 1. Match the erindi's recipients against THIS account's support addresses.
  //    The cache is normally warm, so this is free — and doing it BEFORE the
  //    ticket fetch is what keeps a two-recipient-but-one-support mail at zero
  //    ticket reads and zero writes.
  const index = indexSupportAddresses(await deps.addressCache.get(ctx.account))
  const matches = matchSupportRecipients(ctx.otherRecipients, index)

  // 2. One support address (or none) means there is nothing to split.
  if (matches.length < 2) {
    return { inspector: NAME, outcome: 'no_action', detail: { reason: 'single_support_recipient' } }
  }

  // 3. The ONE ticket fetch of the whole run. It supplies the authoritative
  //    receiving address, the subject, the requester and the tags together —
  //    which is exactly why Phase 9 deferred `ticket.recipient` to the split
  //    path rather than spending a call on the 99% path.
  if (exhausted()) return stop('get_ticket')
  const ticket = await ctx.zendesk.getTicket(ctx.ticketId, { timeoutMs: timeoutMs() })

  // 4. The resume ENTRY guard (SPLT-05): the marker means a previous run
  //    completed the fan-out, so there is nothing left to do.
  if ((ticket.tags ?? []).includes(SPLIT_ORIGIN_TAG)) {
    return { inspector: NAME, outcome: 'no_action', detail: { reason: 'already_split' } }
  }

  // 5. No receiving address, no split. There is deliberately NO fallback to
  //    `ctx.viaToAddress`: the ticket-171 experiment proved that field held the
  //    OTHER To-recipient, so a fallback would create a duplicate ticket on the
  //    address that already received the mail. A loud 409 that Zendesk
  //    redelivers three times is the correct answer.
  if (!ticket.recipient) {
    ctx.logger.warn('ticket-split: ticket has no recipient', { ticket_id: ctx.ticketId })
    return { inspector: NAME, outcome: 'resumable', detail: { reason: 'missing_recipient' } }
  }

  // A split authored by the wrong user is worse than a retry.
  if (!ticket.requester_id) {
    ctx.logger.warn('ticket-split: ticket has no requester', { ticket_id: ctx.ticketId })
    return { inspector: NAME, outcome: 'resumable', detail: { reason: 'missing_requester' } }
  }

  // 6. Subtract the receiving address — every OTHER matched support address is
  //    a target.
  const receiving = ticket.recipient.trim().toLowerCase()
  const targets = matches.filter(m => m.address.trim().toLowerCase() !== receiving)
  if (targets.length === 0) {
    return { inspector: NAME, outcome: 'no_action', detail: { reason: 'no_extra_support_recipients' } }
  }

  // 7. Fan-out cap.
  const failures: SplitFailure[] = targets
    .slice(MAX_SPLITS_PER_EVENT)
    .map(t => ({ address: t.address, reason: 'fanout_capped' as const }))

  // 7b. THE RESUME PRE-FLIGHT — N sequential `external_id` lookups, before any
  //     write. This is the difference between a splitter that resumes and one
  //     that livelocks, and it is worth stating the whole trade in place.
  //
  //     Cost, honestly: ~N extra GETs on EVERY run, first delivery included, at
  //     roughly 100–200 ms each. Typical N is 1–2 once the receiving address has
  //     been subtracted, so the usual cost is one or two lookups. At the fan-out
  //     cap a first delivery may well spend enough budget to deadline into a
  //     409 — and that is the design working, not failing: the resumed run's
  //     lookups convert completed targets into skips, so it finishes cheaply.
  //
  //     Why it exists at all: relying on the `Idempotency-Key` replay alone
  //     means a resumed run RE-ISSUES every create, so a run that timed out at
  //     target 8 of 10 spends its whole next budget replaying targets 1–8 and
  //     never reaches 9. It also closes the hole the header cannot — the
  //     idempotency window is 2 h, while `external_id` is durable — and it
  //     supersedes the duplicate-note trade: a skipped target keeps the note it
  //     already has, and only a target created in THIS run gets a note posted.
  //
  //     The bulk form is not an option: `GET /tickets/show_many.json?external_ids=`
  //     returns HTTP 400 unconditionally on a real account (probe-verified
  //     2026-07-28, d3v-vertis ticket 176), so the per-key list filter IS the
  //     endpoint, and N is bounded by MAX_SPLITS_PER_EVENT.
  //
  //     One case this deliberately does NOT cover: two deliveries of the same
  //     event in flight simultaneously, where neither has written an
  //     `external_id` the other can see yet. Zendesk answers the loser's create
  //     with 409, which classifies as `permanent`, so it is named in the origin
  //     note as `varanleg villa frá Zendesk` and the run completes. That is
  //     SPLT-08-shaped and acceptable — the winning delivery DID create the
  //     ticket. It is not an unhandled race.
  //
  //     A lookup that throws is not swallowed: it propagates to the `run()`
  //     wrapper, which classifies it and returns `resumable` with ZERO writes.
  const accepted: SplitTarget[] = []
  for (const target of targets.slice(0, MAX_SPLITS_PER_EVENT)) {
    const key = splitIdempotencyKey(ctx.account.key, ctx.ticketId, target.address)
    if (exhausted()) return stop('external_id_preflight')
    const found = await ctx.zendesk.getTicketByExternalId(key, { timeoutMs: timeoutMs() })
    accepted.push({
      address: target.address,
      brandId: target.brandId,
      key,
      existingId: found?.id ?? null,
    })
  }

  // 8. The comment list — one call. It is fetched rather than using
  //    `ticket.description` because `description` is the PLAIN-TEXT rendering of
  //    the first comment: a citizen's links, lists and tables would arrive at
  //    the other institutions degraded, contradicting "full fidelity" in
  //    SPLT-02. The call is on the rare split path only, and Phase 11 needs the
  //    same comment list for attachments.
  if (exhausted()) return stop('get_comments')
  const comments = await ctx.zendesk.getTicketComments(ctx.ticketId, { timeoutMs: timeoutMs() })
  const source: SplitSource = {
    subject: ticket.subject,
    bodyHtml: comments[0]?.html_body ?? comments[0]?.body ?? ticket.description ?? '',
    requesterId: ticket.requester_id,
    authorId: comments[0]?.author_id ?? ticket.requester_id,
  }

  // 8b. THE SINGLE DOWNLOAD (ATT-01, LD-04, LD-05).
  //
  //     Two guards, and BOTH are load-bearing:
  //
  //     - `comments[0]` having attachments keeps the 99% attachment-free path at
  //       exactly its Phase 10 call count, so every Phase 10 test double and
  //       every operator's call-volume expectation is untouched.
  //     - `accepted.some(t => t.existingId === null)` is the resume saving: a
  //       redelivery on which the pre-flight already matched every target must
  //       not spend a download on bytes it will never upload (T-11-14). This is
  //       why the download sits AFTER step 7b — the ordering is the mechanism,
  //       not an accident of layout.
  //
  //     `[comments[0]]`, never `comments`: `fetchAttachments` FLATTENS every
  //     comment's attachments, so passing the whole list would copy an agent's
  //     later reply — potentially addressed to a different institution — onto
  //     every split. That is a disclosure, not noise (T-11-06).
  //
  //     `remaining` is passed as the CLOSURE. Snapshotting it into a number
  //     would make the aggregate seam inert and let eight files each claim
  //     `timeoutMs()` inside a 9 s run.
  const firstComment = comments[0]
  const firstAttachments = firstComment?.attachments ?? []
  const attachmentFailures: AttachmentFailure[] = []
  let downloaded: DownloadedAttachment[] = []

  if (firstAttachments.length > 0 && accepted.some(t => t.existingId === null)) {
    if (exhausted()) return stop('fetch_attachments')
    const download = (): Promise<DownloadedAttachment[] & { failed: { filename: string; reason: string }[] }> =>
      ctx.zendesk.fetchAttachments([firstComment!], {
        maxFiles: caps.maxFiles,
        maxTotalBytes: caps.maxTotalBytes,
        timeoutMs: timeoutMs(),
        remainingMs: remaining,
      })
    try {
      let result
      try {
        result = await download()
      } catch (err) {
        // ONE in-run retry, and only while there is budget for it. Skipping it
        // on a spent budget is what stops the retry from ever converting a slow
        // run into a ticketless one.
        if (exhausted()) throw err
        ctx.logger.info('ticket-split: attachment download failed, retrying once', {
          ticket_id: ctx.ticketId,
          files: firstAttachments.length,
          status: statusOf(err),
        })
        result = await download()
      }
      downloaded = [...result]
      for (const failure of result.failed) {
        attachmentFailures.push({
          filename: failure.filename,
          reason: classifyDownloadFailure(failure.reason),
        })
      }
    } catch (err) {
      // DEGRADE, never propagate — and the asymmetry with the upload rule below
      // is deliberate. A failed DOWNLOAD costs every target its files however
      // often the event is redelivered, so shipping the tickets and NAMING the
      // files is strictly better than a broken attachment service livelocking
      // the event: on a first delivery, propagating means the citizen's inquiry
      // reaches no institution at all (ATT-03). A budget-exhausted UPLOAD costs
      // only THIS delivery, and the next one can do it properly — which is why
      // that case creates nothing instead.
      ctx.logger.warn('ticket-split: attachment download failed, splits go out without files', {
        ticket_id: ctx.ticketId,
        files: firstAttachments.length,
        status: statusOf(err),
      })
      downloaded = []
      attachmentFailures.length = 0
      for (const att of firstAttachments) {
        attachmentFailures.push({ filename: att.file_name, reason: 'attachment_failed' })
      }
    }
  }

  /**
   * Bundle one target's copy of the files under ONE upload token. A token is
   * single-use across tickets, so every target pays the bytes again (LD-04).
   */
  const bundleUploads = async (files: DownloadedAttachment[]): Promise<UploadOutcome> => {
    let token: string | undefined
    for (const file of files) {
      // Before the FIRST upload as well as between any two of them.
      if (exhausted()) return { kind: 'exhausted' }
      try {
        token = await ctx.zendesk.uploadAttachment(file.data, file.filename, file.contentType, {
          ...(token ? { token } : {}),
          timeoutMs: timeoutMs(),
        })
      } catch (err) {
        // Counts and a status only — never the filename, never the token, never
        // the content_url (T-11-10; filenames routinely carry a kennitala).
        ctx.logger.warn('ticket-split: attachment upload failed, split goes out without files', {
          ticket_id: ctx.ticketId,
          files: files.length,
          status: statusOf(err),
        })
        return { kind: 'degraded' }
      }
    }
    return token === undefined ? { kind: 'degraded' } : { kind: 'uploaded', token }
  }

  // 9. End-user CCs, BEST-EFFORT. The CC line is a courtesy in the note;
  //    failing a citizen's split because a user lookup 404'd would be the wrong
  //    trade, so a throw here degrades the note instead of the run.
  let endUserCcs: string[] = []
  if (ctx.ccUserIds.length > 0) {
    if (exhausted()) return stop('resolve_ccs')
    try {
      endUserCcs = await resolveCcUserAddresses(ctx, { timeoutMs: timeoutMs() })
    } catch (err) {
      ctx.logger.info('ticket-split: cc resolution failed, note omits ccs', {
        ticket_id: ctx.ticketId,
        status: statusOf(err),
      })
    }
  }

  // 10. The FULL matched set, receiving address included — the note answers
  //     "who received this erindi", not "who did we write to".
  const noteRecipients: NoteRecipients = {
    serviceAddresses: matches.map(m => m.address),
    endUserCcs,
  }

  // 11. Sequential, never `Promise.all`: Zendesk rate limits are per account so
  //     parallel calls burn the same bucket without finishing sooner, note
  //     ordering is observable to the agent reading the ticket, and a parallel
  //     rejection cannot be attributed back to the recipient that caused it.
  const created: CreatedSplit[] = []
  /** Degraded targets' files, address-tagged, for the ORIGIN note only. */
  const degradedAttachments: AttachmentFailure[] = []
  let abort: InspectorResult | null = null

  for (const target of accepted) {
    // a. Already created by an earlier delivery. This branch comes FIRST, ahead
    //    of the deadline check, because a target that needs zero calls must
    //    never be refused for lack of budget — otherwise a resumed run near the
    //    cap could deadline again while doing no work at all. Its note is not
    //    re-posted: it already has one.
    if (target.existingId !== null) {
      created.push({ ticketId: target.existingId, address: target.address })
      continue
    }

    // b. The run budget.
    if (exhausted()) {
      abort = stop('split_loop', { created: created.length, failed: failures.length })
      break
    }

    // c. Fail CLOSED on brand: never substitute a default, or a citizen's
    //    kennitala lands on the wrong institution (T-10-06).
    if (target.brandId === null) {
      failures.push({ address: target.address, reason: 'brand_unresolved' })
      continue
    }

    // d. This target's copy of the citizen's files, bundled under one token.
    //    The two ways this can fail are NOT the same failure and deliberately
    //    do not share a branch:
    //
    //    - A THROW degrades this target to attachment-free, all-or-nothing
    //      (LD-07): the token is discarded entirely and every one of its files
    //      is named. A comment silently holding three of five documents is
    //      worse than one holding none and saying so, because an agent would
    //      process an incomplete application (T-11-09). The split is still
    //      created — that is ATT-03.
    //
    //    - EXHAUSTION creates NOTHING for this target. Degrading here instead
    //      would write an attachment-free split carrying `external_id`, which
    //      the step-7b pre-flight then SKIPS on every redelivery — that
    //      institution would lose the citizen's documents PERMANENTLY while the
    //      run reported `completed` (T-11-13). At the fan-out cap that is
    //      roughly one in three institutions silently attachment-less.
    //      Returning `resumable` costs one redelivery and loses nothing: the
    //      pre-flight guarantees strict progress, so a ten-target fan-out
    //      finishes across a handful of deliveries WITH files. Note also the
    //      foot-gun this replaces — falling through after exhaustion hands
    //      `createSplitTicket` a `timeoutMs()` of 1 ms, which fails transiently
    //      and aborts the run anyway: the worst of both.
    let uploadToken: string | undefined
    const targetAttachments: AttachmentFailure[] = []
    if (downloaded.length > 0) {
      const outcome = await bundleUploads(downloaded)
      if (outcome.kind === 'exhausted') {
        abort = stop('split_uploads', { created: created.length, failed: failures.length })
        break
      }
      if (outcome.kind === 'degraded') {
        for (const file of downloaded) {
          targetAttachments.push({ filename: file.filename, reason: 'attachment_failed' })
          degradedAttachments.push({
            filename: file.filename,
            reason: 'attachment_failed',
            detail: target.address,
          })
        }
      } else {
        uploadToken = outcome.token
      }
    }

    let newId: number
    try {
      newId = await createSplitTicket({
        zendesk: ctx.zendesk,
        accountKey: ctx.account.key,
        originTicketId: ctx.ticketId,
        source,
        recipient: target.address,
        brandId: target.brandId,
        timeoutMs: timeoutMs(),
        ...(uploadToken ? { uploadToken } : {}),
      })
    } catch (err) {
      const kind = classifySplitError(err)
      const status = statusOf(err)
      if (kind === 'permanent') {
        failures.push({
          address: target.address,
          reason: 'permanent_error',
          ...(status ? { detail: status } : {}),
        })
        continue
      }
      ctx.logger.warn('ticket-split aborting', { ticket_id: ctx.ticketId, kind, status })
      abort =
        kind === 'rate_limited'
          ? {
              inspector: NAME,
              outcome: 'rate_limited',
              detail: {
                created: created.length,
                failed: failures.length,
                ...(retryAfterOf(err) === undefined ? {} : { retry_after: retryAfterOf(err) }),
              },
            }
          : {
              inspector: NAME,
              outcome: 'resumable',
              detail: { reason: 'transient_error', created: created.length, failed: failures.length },
              ...(status ? { error: `transient:${status}` } : {}),
            }
      break
    }

    created.push({ ticketId: newId, address: target.address })

    // e. The split's own note. A throw here aborts the run as `resumable` via
    //    the `run()` wrapper.
    //
    //    The residual, recorded honestly because the step 7b pre-flight changes
    //    which way this trade falls: a split that WAS created but whose note
    //    call then failed will be SKIPPED by the pre-flight on redelivery, so
    //    its note is never retried and that split keeps no internal note. That
    //    is the accepted cost of skipping already-created targets — the
    //    alternative, re-noting every pre-flight hit, reintroduces duplicate
    //    notes on every resumed run and, with a fan-out plus a deadline, is what
    //    makes a resumed run too expensive to finish. The window is narrow (one
    //    failed call between create and note), the loss is an internal note
    //    rather than the citizen's ticket, and Phase 12 live validation is where
    //    a real instance would surface. Do NOT paper over it with a per-hit
    //    comment fetch: that is an API call per skipped target, which defeats
    //    the point of the pre-flight.
    if (exhausted()) {
      abort = stop('split_note', { created: created.length, failed: failures.length })
      break
    }
    // The GLOBAL failures (capped or undownloadable — identical for every
    // target) plus this target's own. Filenames DO belong here: a note is read
    // by an agent, and it is not a log.
    await ctx.zendesk.addTicketComment(
      newId,
      composeSplitNote(noteRecipients, { ticketId: ctx.ticketId, address: receiving }, [...attachmentFailures, ...targetAttachments]),
      { timeoutMs: timeoutMs() }
    )
  }

  // 12. An abort returns BEFORE the completion markers. No origin note, no tag.
  if (abort) return abort

  // 13. The two completion markers, in this order and last. The ordering IS the
  //     resume contract (SPLT-05): `split_origin` is a COMPLETION marker, not an
  //     idempotency key, and writing it earlier silently loses every recipient
  //     the run had not reached yet (T-10-10). Both carry the budgeted timeout
  //     — letting either sit on the 30 s default would strand a run that had
  //     otherwise finished. `addTicketTags` rather than folding the tag into the
  //     note's PUT: the tags endpoint is additive, while a read-modify-write on
  //     `ticket.tags` would drop tags an agent or trigger added concurrently.
  if (exhausted()) return stop('origin_note', { created: created.length, failed: failures.length })
  //     The origin note names the global failures ONCE and then each degraded
  //     target's files with that target's address as the detail, in
  //     accepted-target order — deterministic ordering is what makes the note
  //     byte-testable. A target the pre-flight skipped contributes to neither
  //     list: it already has its own note from the run that created it.
  await ctx.zendesk.addTicketComment(
    ctx.ticketId,
    composeOriginNote(noteRecipients, created, failures, [
      ...attachmentFailures,
      ...degradedAttachments,
    ]),
    { timeoutMs: timeoutMs() }
  )

  if (exhausted()) return stop('origin_tag', { created: created.length, failed: failures.length })
  await ctx.zendesk.addTicketTags(ctx.ticketId, [SPLIT_ORIGIN_TAG], { timeoutMs: timeoutMs() })

  // 14. Completed — INCLUDING when every failure was permanent (SPLT-08): the
  //     run finished, the note names each address and its failure type, and the
  //     resume marker is written so no redelivery repeats the work.
  ctx.logger.info('ticket-split completed', {
    ticket_id: ctx.ticketId,
    created: created.length,
    failed: failures.length,
  })
  return {
    inspector: NAME,
    outcome: 'completed',
    detail: { created: created.length, failed: failures.length },
  }
}
