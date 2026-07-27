/**
 * Email-inspector service types.
 *
 * Shared by the account registry, the request handler and (from plan 09-03)
 * the inspectors themselves. Everything here is service-local: platform types
 * are imported, never redefined.
 */

import type { ZendeskConfig, Logger } from '../../platform/types.js'
import type { EmailAccountStore } from './accounts.js'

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
}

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
