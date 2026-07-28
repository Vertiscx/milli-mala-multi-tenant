/**
 * Which of an erindi's recipients are support addresses of THIS account, and
 * which brand each one belongs to. Both functions are pure.
 */

import type { SupportAddress } from '../../addressCache.js'

export interface SupportRecipientMatch {
  /** The recipient exactly as it appeared on the erindi — not the canonical listing form. */
  address: string
  /** Resolved brand, or null when Zendesk reports no brand for the address. */
  brandId: number | null
}

/**
 * Index a listing by its lookup key: the lowercased, trimmed email. A duplicate
 * key keeps the FIRST entry, so re-indexing is stable and a stray duplicate in
 * the listing cannot flip an address onto a different brand between runs.
 */
export function indexSupportAddresses(
  addresses: readonly SupportAddress[]
): Map<string, SupportAddress> {
  const index = new Map<string, SupportAddress>()
  for (const address of addresses) {
    const key = address.email.trim().toLowerCase()
    if (!index.has(key)) index.set(key, address)
  }
  return index
}

/**
 * The recipients that are support addresses of this account, in the order they
 * appeared on the erindi.
 *
 * THIS IS THE CROSS-ACCOUNT WRITE GUARD (SPLT-03), and it is worth being precise
 * about how it works. We hold only THIS account's recipient-address listing, so a
 * support address belonging to another of our accounts is structurally
 * indistinguishable from any other external address: it is simply absent from the
 * index and produces no match, hence no write. The guard is the absence of a
 * match, not a classification step.
 *
 * It follows that the note cannot label such an address as "another of our
 * accounts" — we have no way to know that it is one. SPLT-03's naming requirement
 * is met instead by the flat recipient list in the note, which names every address
 * we acted on, plus the failure block for those we could not create. That is a
 * decision, not an omission.
 *
 * Brand resolution fails CLOSED: an entry Zendesk reports without a brand yields
 * null, never a fallback and never the account default. A split created without an
 * explicit brand lands on the account default brand and discloses a citizen's
 * kennitala to the wrong institution, which is a reportable event — so the null
 * must survive to the caller, which skips the recipient (T-10-01).
 */
export function matchSupportRecipients(
  recipients: readonly string[],
  index: Map<string, SupportAddress>
): SupportRecipientMatch[] {
  const matches: SupportRecipientMatch[] = []
  for (const recipient of recipients) {
    const entry = index.get(recipient.trim().toLowerCase())
    if (!entry) continue
    matches.push({ address: recipient, brandId: entry.brand_id ?? null })
  }
  return matches
}
