/**
 * Attachment caps for the ticket splitter, and the mapping from the platform
 * layer's English download-failure reasons onto the two agent-facing Icelandic
 * ones (ATT-02, LD-03, LD-07).
 *
 * A PURE module in the same sense as `notes.ts`: no client, no clock, no I/O.
 * The only environment it reads is the record handed to `loadAttachmentCaps`.
 *
 * WHY these are SERVICE-level knobs rather than per-account `EMAIL_<SEG>_*`
 * settings: `EMAIL_<SEG>_*` is keyed by an account listed in `EMAIL_ACCOUNTS`,
 * no driver for per-institution variance in a byte budget exists, and three
 * copies of one number is three chances to misconfigure one of them. The
 * `SPLIT_` infix is deliberate — it keeps an operator from reading
 * `EMAIL_SPLIT_…` as an account key named "split".
 */

import type { AttachmentFailureReason } from './notes.js'

/** Doc-derived — see `MAX_FILES_HARD_LIMIT`. */
export const DEFAULT_MAX_ATTACHMENT_FILES = 8

/** 5 MB. Enough for the ordinary umsókn-plus-fylgiskjöl erindi. */
export const DEFAULT_MAX_ATTACHMENT_BYTES = 5_242_880

/**
 * One below the documented ceiling, and NOT a matter of taste.
 *
 * Zendesk documents 10 requests per minute PER UPLOAD for uploads not yet
 * associated with a ticket or comment. M files bundled under one token cost M
 * requests against that one upload, so M must stay below 10. Raising this
 * "unblocks" an operator straight into 429s on the upload path — do not.
 */
const MAX_FILES_HARD_LIMIT = 9

export interface AttachmentCaps {
  maxFiles: number
  maxTotalBytes: number
}

/**
 * Read one cap. Absent means "the operator did not choose", i.e. the default;
 * present-but-malformed means the operator TRIED to choose and got it wrong,
 * which throws so the container refuses to start rather than silently running
 * under a cap nobody picked — the same posture as `accounts.config.ts`.
 *
 * The `/^\d+$/` test is doing real work: `Number('8x')` is `NaN` but
 * `parseInt('8x')` is `8`, and `Number(' ')` is `0`. Either would let a typo
 * through as a plausible-looking number.
 */
function readCap(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined) return fallback
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`)
  }
  const value = Number(trimmed)
  if (value <= 0) {
    throw new Error(`${name} must be greater than 0, got "${raw}"`)
  }
  return value
}

/** Build the attachment caps from environment variables. Called at startup. */
export function loadAttachmentCaps(
  env: Record<string, string | undefined> = process.env
): AttachmentCaps {
  const maxFiles = readCap(env, 'EMAIL_SPLIT_MAX_ATTACHMENT_FILES', DEFAULT_MAX_ATTACHMENT_FILES)
  if (maxFiles > MAX_FILES_HARD_LIMIT) {
    throw new Error(
      `EMAIL_SPLIT_MAX_ATTACHMENT_FILES must not exceed ${MAX_FILES_HARD_LIMIT}, got ${maxFiles}: ` +
      'Zendesk allows 10 requests per minute per upload for uploads not yet associated with a ' +
      'ticket, and files bundled under one token each cost a request against that one upload'
    )
  }
  return {
    maxFiles,
    maxTotalBytes: readCap(env, 'EMAIL_SPLIT_MAX_ATTACHMENT_BYTES', DEFAULT_MAX_ATTACHMENT_BYTES),
  }
}

/**
 * The two cap reasons `fetchAttachments` reports when the OPERATOR's limits
 * stopped a file. Anything else — a bad URL, a 404, a thrown download, a spent
 * budget, or a reason string a future platform change invents — is something
 * WE could not do, and is named that way.
 *
 * Defaulting the other direction would be the harmful error: telling an agent
 * "yfir mörkum" about a file that was actually within every limit invites them
 * to shrink a document that never needed shrinking.
 */
export function classifyDownloadFailure(reason: string): AttachmentFailureReason {
  switch (reason) {
    case 'file count limit reached':
    case 'total size limit reached':
      return 'attachment_capped'
    default:
      return 'attachment_failed'
  }
}
