/**
 * Per-account support-address cache.
 *
 * The splitter (Phase 10) asks "how many of this ticket's recipients are
 * support addresses of THIS account?" on every event. The answer changes
 * roughly never, and the listing call is expensive, so it is cached for a day.
 */

import type { EmailAccountConfig } from './types.js'

/** Support addresses change on the order of months; a day is a safe staleness budget. */
export const SUPPORT_ADDRESS_TTL_MS = 24 * 60 * 60 * 1000

/**
 * One Zendesk support address, as the `recipient_address` schema documents it.
 *
 * Note what is NOT here: an `enabled` flag. See the comment on the class.
 */
export interface SupportAddress {
  id: number
  email: string
  brand_id?: number
  default?: boolean
}

export type SupportAddressLoader = (account: EmailAccountConfig) => Promise<SupportAddress[]>

interface CacheEntry {
  expiresAt: number
  addresses: SupportAddress[]
}

/**
 * Two comments here are load-bearing, and each names the donor bug it prevents.
 *
 * FIRST: this class is deliberately NOT a module-level singleton and is not
 * exported as one. It is constructed per route table and injected. The
 * single-account donor kept its address list in a module-level cache; in a
 * multi-account deployment that leaks one account's support addresses into
 * another account's recipient matching, which here would mean writing a
 * citizen's inquiry into the WRONG INSTITUTION (T-09-13).
 *
 * SECOND: there is no `.filter(a => a.enabled)` anywhere below. The donor
 * filters on that flag, but it is not in the documented `recipient_address`
 * schema — so the predicate evaluates undefined for every address, produces an
 * EMPTY address set, makes every ticket look single-recipient, and silently
 * no-ops the entire feature. Every address the loader returns is retained.
 */
export class SupportAddressCache {
  private entries = new Map<string, CacheEntry>()
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(
    private readonly loader: SupportAddressLoader,
    options: { ttlMs?: number; now?: () => number } = {}
  ) {
    this.ttlMs = options.ttlMs ?? SUPPORT_ADDRESS_TTL_MS
    this.now = options.now ?? (() => Date.now())
  }

  /** Addresses for ONE account. The key is `account.key`, never a shared slot. */
  async get(account: EmailAccountConfig): Promise<SupportAddress[]> {
    const cached = this.entries.get(account.key)
    if (cached && cached.expiresAt > this.now()) return cached.addresses

    const addresses = await this.loader(account)
    this.entries.set(account.key, { expiresAt: this.now() + this.ttlMs, addresses })
    return addresses
  }

  /** Drop one account's entry, or every entry when called with no key. */
  invalidate(accountKey?: string): void {
    if (accountKey === undefined) this.entries.clear()
    else this.entries.delete(accountKey)
  }
}
