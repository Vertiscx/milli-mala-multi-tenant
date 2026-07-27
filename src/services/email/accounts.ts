/**
 * Email account registry — validation, cross-account uniqueness, and the
 * auth provider seam.
 *
 * The registry is built once at startup from `loadEmailAccounts` and is the
 * only thing that maps an inbound account selector to Zendesk credentials.
 * Every validation here runs at boot: a misconfigured account crashes the
 * container rather than degrading at request time (SKEL-02).
 */

import {
  MIN_SECRET_LENGTH,
  collectZendeskMissing,
  isValidSubdomain,
  validateSecretStrength,
} from '../../platform/tenant.js'
import { ZendeskClient } from '../../platform/zendesk.js'
import type { EmailAccountConfig } from './types.js'

/** Error-message prefix distinguishing these failures from tenant-config ones. */
const CONFIG_KIND = 'email account config'

/**
 * Secrets that are publicly known and must never authenticate a real account.
 *
 * `dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==` is Zendesk's own static
 * webhook test secret, published in their docs. It is 44 characters, so it
 * sails past the >= 32 length check — length alone cannot catch it, which is
 * exactly why this denylist exists (SKEL-02).
 */
export const DENYLISTED_SECRETS: readonly string[] = [
  'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==',
]

/**
 * Validate one account in isolation. Cross-account checks live in the store
 * constructor, because they need the whole set.
 */
export function validateEmailAccount(account: EmailAccountConfig): void {
  const label = account.name || account.key || '(unnamed account)'
  const missing: string[] = []

  if (!account.key) missing.push('key')
  if (!account.name) missing.push('name')
  if (!account.auth?.type) missing.push('auth.type')
  missing.push(...collectZendeskMissing(account.zendesk))

  // Subdomain shape first (prevents URL injection via a crafted subdomain),
  // then the missing-field report — same precedence as validateTenantCore.
  if (account.zendesk?.subdomain && !isValidSubdomain(account.zendesk.subdomain)) {
    throw new Error(
      `Invalid ${CONFIG_KIND} for "${label}": ` +
      `zendesk.subdomain contains invalid characters (must be alphanumeric/hyphens only)`
    )
  }

  if (missing.length > 0) {
    throw new Error(`Invalid ${CONFIG_KIND} for "${label}": missing ${missing.join(', ')}`)
  }

  // Secret strength (SYN-MUT-28-1) — same rules the archive tenants get.
  validateSecretStrength(account.zendesk.apiToken, 'zendesk.apiToken', label, MIN_SECRET_LENGTH, { configKind: CONFIG_KIND })
  validateSecretStrength(account.zendesk.webhookSecret, 'zendesk.webhookSecret', label, MIN_SECRET_LENGTH, { configKind: CONFIG_KIND })

  for (const [field, value] of [
    ['zendesk.apiToken', account.zendesk.apiToken],
    ['zendesk.webhookSecret', account.zendesk.webhookSecret],
  ] as const) {
    if (DENYLISTED_SECRETS.includes(value)) {
      throw new Error(
        `Invalid ${CONFIG_KIND} for "${label}": ${field} is a denylisted publicly-known secret`
      )
    }
  }
}

/**
 * In-memory registry of every configured email account.
 *
 * Constructed once at boot. Validates each account, then enforces
 * cross-account uniqueness in the same spirit as `FileTenantStore.fromJson`'s
 * malaskra-key check: two accounts are two separate Zendesk instances, so a
 * shared token, webhook secret or subdomain is a copy-paste error, never a
 * valid configuration.
 */
export class EmailAccountStore {
  private accounts: Map<string, EmailAccountConfig>

  constructor(accounts: EmailAccountConfig[]) {
    for (const account of accounts) {
      validateEmailAccount(account)
    }

    const seenKeys = new Map<string, string>()
    const seenTokens = new Map<string, string>()
    const seenSecrets = new Map<string, string>()
    const seenSubdomains = new Map<string, string>()

    for (const account of accounts) {
      const normalizedKey = account.key.trim().toLowerCase()

      const dupKey = seenKeys.get(normalizedKey)
      if (dupKey) {
        throw new Error(`Duplicate email account key: "${dupKey}" and "${account.key}" collide (compared case-insensitively)`)
      }
      seenKeys.set(normalizedKey, account.key)

      const dupToken = seenTokens.get(account.zendesk.apiToken)
      if (dupToken) {
        throw new Error(`Duplicate zendesk.apiToken: email accounts "${dupToken}" and "${account.key}" share the same token`)
      }
      seenTokens.set(account.zendesk.apiToken, account.key)

      const dupSecret = seenSecrets.get(account.zendesk.webhookSecret)
      if (dupSecret) {
        throw new Error(`Duplicate zendesk.webhookSecret: email accounts "${dupSecret}" and "${account.key}" share the same secret`)
      }
      seenSecrets.set(account.zendesk.webhookSecret, account.key)

      const normalizedSubdomain = account.zendesk.subdomain.toLowerCase()
      const dupSubdomain = seenSubdomains.get(normalizedSubdomain)
      if (dupSubdomain) {
        throw new Error(`Duplicate zendesk.subdomain: email accounts "${dupSubdomain}" and "${account.key}" point at the same Zendesk instance`)
      }
      seenSubdomains.set(normalizedSubdomain, account.key)
    }

    this.accounts = new Map(accounts.map(a => [a.key.trim().toLowerCase(), a]))
  }

  /** Resolve an account by its selector key. Returns null when unknown. */
  get(key: string): EmailAccountConfig | null {
    return this.accounts.get(key.trim().toLowerCase()) ?? null
  }

  get size(): number {
    return this.accounts.size
  }
}

/**
 * The auth provider seam. Every Zendesk client for the email service is built
 * here, so adding OAuth means adding one branch — not touching call sites.
 */
export function clientForAccount(account: EmailAccountConfig): ZendeskClient {
  switch (account.auth.type) {
    case 'api_token':
      return new ZendeskClient(account.zendesk.subdomain, account.zendesk.apiToken, account.zendesk.email)
    default:
      throw new Error(
        `Unsupported auth type "${(account.auth as { type: string }).type}" for email account "${account.key}"`
      )
  }
}
