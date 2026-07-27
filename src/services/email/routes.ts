/**
 * Email service route table. Registered by the Node entry point only — the
 * Cloudflare Worker keeps dispatching `archiveRoutes` exclusively.
 */

import type { UnresolvedRoute } from '../../platform/http/routes.js'
import { handleEmailEvent } from './handler.js'
import type { EmailRouteDeps } from './types.js'

/**
 * `resolve: 'none'` — the email service is keyed on its own account registry,
 * not on brand_id, so the platform performs no tenant resolution and the
 * handler never receives tenant credentials. Authentication is still the
 * handler's job.
 */
export function createEmailRoutes(deps: EmailRouteDeps): UnresolvedRoute[] {
  return [
    {
      method: 'POST',
      path: '/v1/email-events',
      resolve: 'none',
      handler: async (req) => handleEmailEvent(req, deps),
    },
  ]
}
