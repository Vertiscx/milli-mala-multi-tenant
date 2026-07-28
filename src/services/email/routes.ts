/**
 * Email service route table. Registered by the Node entry point only — the
 * Cloudflare Worker keeps dispatching `archiveRoutes` exclusively.
 */

import type { UnresolvedRoute } from '../../platform/http/routes.js'
import { handleEmailEvent } from './handler.js'
import { SupportAddressCache } from './addressCache.js'
import { clientForAccount } from './accounts.js'
import type { EmailAccountConfig } from './types.js'
import type { SupportAddress } from './addressCache.js'
import type { EmailRouteDeps } from './types.js'

/**
 * The default support-address loader: the live per-account listing.
 *
 * One client per account, built through the `clientForAccount` auth seam, so
 * one account's listing can never answer another account's lookup.
 *
 * An empty result is still never acceptable — it would make every ticket look
 * single-recipient the moment an inspector consulted the cache, silently
 * no-opping the whole feature (T-09-17, the same failure mode as the donor's
 * `.enabled` filter arrived at from the other direction). The loudness now
 * lives one level down, in `listRecipientAddresses`, which throws rather than
 * returning `[]`. This function deliberately adds no fallback that would
 * swallow it.
 *
 * Still a named export, as Phase 9 made it: the real default has to be
 * testable, not a lookalike.
 */
export const DEFAULT_SUPPORT_ADDRESS_LOADER = async (
  account: EmailAccountConfig
): Promise<SupportAddress[]> => clientForAccount(account).listRecipientAddresses()

/**
 * `resolve: 'none'` — the email service is keyed on its own account registry,
 * not on brand_id, so the platform performs no tenant resolution and the
 * handler never receives tenant credentials. Authentication is still the
 * handler's job.
 */
export function createEmailRoutes(deps: EmailRouteDeps): UnresolvedRoute[] {
  // One cache per route table, passed through the deps object so it is
  // injected rather than imported — a module-level singleton would let one
  // account's support addresses answer another account's lookup.
  const routeDeps: EmailRouteDeps = {
    ...deps,
    addressCache: deps.addressCache ?? new SupportAddressCache(DEFAULT_SUPPORT_ADDRESS_LOADER),
  }

  return [
    {
      method: 'POST',
      path: '/v1/email-events',
      resolve: 'none',
      handler: async (req) => handleEmailEvent(req, routeDeps),
    },
  ]
}
