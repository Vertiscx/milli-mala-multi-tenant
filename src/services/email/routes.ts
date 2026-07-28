/**
 * Email service route table. Registered by the Node entry point only — the
 * Cloudflare Worker keeps dispatching `archiveRoutes` exclusively.
 */

import type { UnresolvedRoute } from '../../platform/http/routes.js'
import { handleEmailEvent } from './handler.js'
import { SupportAddressCache } from './addressCache.js'
import type { EmailRouteDeps } from './types.js'

/**
 * The default support-address loader: a LOUD placeholder.
 *
 * It throws rather than returning an empty array on purpose. An empty-array
 * stub would make every ticket look single-recipient the moment an inspector
 * consulted the cache, silently no-opping the whole feature — the same failure
 * mode as the donor's `.enabled` filter, arrived at from the other direction
 * (T-09-17). A throw is loud, and nothing in Phase 9 calls it: the cache is
 * built here so the Phase 10 splitter finds it already injected.
 */
export const DEFAULT_SUPPORT_ADDRESS_LOADER = async (): Promise<never> => {
  throw new Error(
    'support-address loader not wired: the Zendesk recipient-address listing lands in Phase 10'
  )
}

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
