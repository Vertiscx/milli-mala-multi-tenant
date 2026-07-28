/**
 * The Icelandic internal notes the splitter writes — a PURE module.
 *
 * No platform client, no I/O, no clock. The note text is the only part of this
 * feature a citizen-facing agent actually reads, so it is composed here and
 * pinned byte-for-byte by `tests/emailSplitNotes.test.ts`.
 *
 * WHY `serviceAddresses` is a FLAT list rather than a To/Cc grouping: SPLT-04
 * revoked the grouping on 2026-07-27. Two things justify that and nothing else:
 *
 *   1. The ticket-171 controlled experiment. The mail carried known headers
 *      (To: two support addresses, Cc: one external). Zendesk returned
 *      `email_ccs` as "every recipient except the receiving address" — with a
 *      To-recipient support address sitting inside it. The To/Cc distinction
 *      therefore exists only in raw MIME headers Zendesk never exposes, so any
 *      note claiming to show it would be showing an invented grouping.
 *   2. REQUIREMENTS.md SPLT-04, which is the authoritative statement of the
 *      flat-list model this file implements.
 *
 * `endUserCcs` is a separate CLASS, not the other half of a To/Cc split:
 * `ccUserIds` are end users by construction, because Zendesk only mints user
 * records for end users while the account's own support addresses arrive as raw
 * strings. Listing them tells the receiving agent who else was copied, which is
 * the note's entire purpose.
 */

/** Why a split could not be created for one address. */
export type SplitFailureReason = 'brand_unresolved' | 'permanent_error' | 'fanout_capped'

/** The agent-facing Icelandic wording for each failure reason. */
export const SPLIT_FAILURE_LABELS: Record<SplitFailureReason, string> = {
  brand_unresolved: 'vörumerki fannst ekki',
  permanent_error: 'varanleg villa frá Zendesk',
  fanout_capped: 'fjöldatakmörkum náð',
}

export interface SplitFailure {
  address: string
  reason: SplitFailureReason
  /** Optional extra context appended after the label, e.g. an HTTP status. */
  detail?: string
}

/**
 * Why a file did not travel with the split (Phase 11).
 *
 * Exactly two, and the distinction matters to the agent reading the note:
 * `attachment_capped` means the operator's limits stopped it, so the file IS
 * on the original erindi and can be forwarded by hand. `attachment_failed`
 * means we could not copy it — a different, and more alarming, thing.
 */
export type AttachmentFailureReason = 'attachment_capped' | 'attachment_failed'

/** The agent-facing Icelandic wording for each attachment failure. */
export const ATTACHMENT_FAILURE_LABELS: Record<AttachmentFailureReason, string> = {
  attachment_capped: 'viðhengi yfir mörkum',
  attachment_failed: 'viðhengi tókst ekki að afrita',
}

export interface AttachmentFailure {
  filename: string
  reason: AttachmentFailureReason
  /** Optional extra context appended after the label, e.g. an HTTP status. */
  detail?: string
}

export interface NoteRecipients {
  /** Every support address of THIS account that appeared on the erindi, including the receiving one. */
  serviceAddresses: string[]
  /** End users copied on the erindi, resolved from `ccUserIds`. */
  endUserCcs: string[]
}

export interface CreatedSplit {
  ticketId: number
  address: string
}

const HEADING_RECIPIENTS = 'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:'
const HEADING_CCS = 'Afrit sent á:'
const HEADING_CREATED = 'Þetta erindi varð einnig til sem miði:'
const HEADING_FAILED = 'Ekki tókst að stofna erindi fyrir:'
const HEADING_ATTACHMENTS = 'Viðhengi sem fylgdu ekki með:'

/**
 * Render one heading plus its items as a single block — or nothing at all when
 * the list is empty. Building blocks this way is what makes a bare heading with
 * no items structurally impossible.
 */
function block(heading: string, items: string[]): string[] {
  return items.length === 0 ? [] : [[heading, ...items.map(item => `- ${item}`)].join('\n')]
}

function recipientBlocks(recipients: NoteRecipients): string[] {
  return [
    ...block(HEADING_RECIPIENTS, recipients.serviceAddresses),
    ...block(HEADING_CCS, recipients.endUserCcs),
  ]
}

function failureLine(failure: SplitFailure): string {
  const label = SPLIT_FAILURE_LABELS[failure.reason]
  return `${failure.address} (${failure.detail ? `${label}: ${failure.detail}` : label})`
}

function attachmentFailureLine(failure: AttachmentFailure): string {
  const label = ATTACHMENT_FAILURE_LABELS[failure.reason]
  return `${failure.filename} (${failure.detail ? `${label}: ${failure.detail}` : label})`
}

/**
 * The note posted on each newly created split ticket.
 *
 * The last block deliberately mirrors the origin note\'s "varð einnig til sem
 * miði" heading rather than calling the sibling "upprunalegt" (original):
 * which ticket Zendesk processed first is an accident of delivery order — to
 * the sender every service address was an equal recipient (operator decision,
 * 2026-07-28). `attachmentFailures` is OPTIONAL, defaulting to `[]`, so with
 * nothing to report `block()` contributes nothing.
 */
export function composeSplitNote(
  recipients: NoteRecipients,
  origin: CreatedSplit,
  attachmentFailures: AttachmentFailure[] = []
): string {
  return [
    ...recipientBlocks(recipients),
    ...block(HEADING_ATTACHMENTS, attachmentFailures.map(attachmentFailureLine)),
    ...block(HEADING_CREATED, [`#${origin.ticketId} (${origin.address})`]),
  ].join('\n\n')
}

/** The note posted back on the original ticket once the fan-out has finished. */
export function composeOriginNote(
  recipients: NoteRecipients,
  created: CreatedSplit[],
  failures: SplitFailure[],
  attachmentFailures: AttachmentFailure[] = []
): string {
  return [
    ...recipientBlocks(recipients),
    ...block(HEADING_CREATED, created.map(c => `#${c.ticketId} (${c.address})`)),
    ...block(HEADING_FAILED, failures.map(failureLine)),
    ...block(HEADING_ATTACHMENTS, attachmentFailures.map(attachmentFailureLine)),
  ].join('\n\n')
}
