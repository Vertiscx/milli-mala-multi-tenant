/**
 * Email-inspector service types.
 *
 * Shared by the account registry, the request handler and (from plan 09-03)
 * the inspectors themselves. Everything here is service-local: platform types
 * are imported, never redefined.
 */

import type { ZendeskConfig, Logger, ZendeskAudit } from '../../platform/types.js'
import type { ZendeskClient } from '../../platform/zendesk.js'
import type { EmailAccountStore } from './accounts.js'
// Type-only, so no runtime import cycle exists: this module emits no JS.
import type { Inspector } from './inspectors/index.js'
import type { SupportAddressCache } from './addressCache.js'

/**
 * How the gateway authenticates to an account's Zendesk instance.
 *
 * Only `api_token` is constructible today. The union exists so the coming
 * Milli-mála-wide OAuth migration is a config change plus one provider branch
 * in `clientForAccount`, not a rewrite of every call site (SKEL-02).
 */
export type EmailAccountAuth =
  | { type: 'api_token' }
  | { type: 'oauth' }

/**
 * One operator-configured Zendesk account the email service listens for.
 * `key` is the value the Zendesk trigger puts in the webhook payload's
 * `account` field — it is the HMAC-covered account selector.
 */
export interface EmailAccountConfig {
  key: string
  name: string
  auth: EmailAccountAuth
  zendesk: ZendeskConfig
}

/**
 * The ONE dependency object every email route and handler takes. Plan 09-03
 * extends it additively (inspectors, zendeskFactory, sleep, addressCache) so
 * no signature in this plan has to change.
 */
export interface EmailRouteDeps {
  store: EmailAccountStore
  logger?: Logger
  /** Defaults to `EMAIL_INSPECTORS` — the ordered registry, empty in Phase 9. */
  inspectors?: Inspector[]
  /** Defaults to `clientForAccount` — the auth provider seam. */
  zendeskFactory?: (account: EmailAccountConfig) => ZendeskClient
  /** Defaults to a timers-based sleep; injected so tests assert the retry ladder. */
  sleep?: (ms: number) => Promise<void>
  /**
   * The per-account support-address cache. Injected, never imported as a
   * singleton — see `addressCache.ts`. `createEmailRoutes` builds one when the
   * caller does not supply it; the Phase 10 splitter reads it from here.
   */
  addressCache?: SupportAddressCache
}

/**
 * Everything one email event carries through the inspector seam.
 *
 * The field list is the whole data-minimisation contract (T-09-11, SKEL-08):
 * the ticket id, the ONE Create audit already fetched (named by SKEL-04 —
 * re-deriving it later would cost a second API call), and the derived address
 * sets. There is no ticket, subject, requester or body; the split path loads
 * those when it needs them. `createAudit` is never logged, never serialised
 * into an audit-store entry, and is discarded with the context when the
 * request ends.
 *
 * Note what is ABSENT: no `matchedAddress`, and no To/Cc split. The ticket-171
 * experiment revoked both — `email_ccs` is "all recipients except the
 * receiving address", not the Cc header, and `via.source.to.address` held the
 * wrong recipient. `viaToAddress` is kept for diagnostics ONLY; the
 * authoritative receiving address is `ticket.recipient`, read on the Phase 10
 * split path.
 */
export interface EmailContext {
  readonly account: EmailAccountConfig
  readonly ticketId: number
  readonly createAudit: ZendeskAudit
  readonly sender: string | null
  /** Informational and UNTRUSTED — see the note above. */
  readonly viaToAddress: string | null
  readonly originalRecipients: string[]
  /** `originalRecipients` minus the sender. Not a "To" set — no split is claimed. */
  readonly otherRecipients: string[]
  /** The STRING entries of `email_ccs`, lowercased and deduped. */
  readonly ccStrings: string[]
  /** The NUMERIC entries of `email_ccs` — user ids, deliberately left unresolved. */
  readonly ccUserIds: number[]
  readonly zendesk: ZendeskClient
  readonly logger: Logger
  readonly startedAt: number
}

/** Inputs to `buildEmailContext`. `sleep` is injected so tests assert the retry ladder. */
export interface EmailContextArgs {
  account: EmailAccountConfig
  ticketId: number
  zendesk: ZendeskClient
  logger: Logger
  sleep?: (ms: number) => Promise<void>
  startedAt?: number
}

/**
 * Tri-state readiness. `not_ready` (the audit race) and `no_email_source` (a
 * web-form/API ticket) are structurally distinct because they get opposite
 * answers: 409 so Zendesk redelivers, versus a permanent quiet 200.
 */
export type EmailContextResult =
  | { state: 'ready'; context: EmailContext }
  | { state: 'not_ready' }
  | { state: 'no_email_source' }

/** What a single inspector concluded about one email event. */
export type InspectorOutcome =
  | 'skipped'
  | 'completed'
  | 'no_action'
  | 'resumable'
  | 'rate_limited'

export interface InspectorResult {
  inspector: string
  outcome: InspectorOutcome
  detail?: Record<string, unknown>
  error?: string
}
