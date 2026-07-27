/**
 * Core webhook handler - shared between Node.js server and CF Worker.
 * Requires nodejs_compat flag on Cloudflare Workers for node:crypto.
 */

import { createLogger } from '../../platform/logger.js'
import { verifyWebhookSignature, isTimestampFresh } from '../../platform/webhookAuth.js'
import { documentTicket } from './documentTicket.js'
import type { HandlerResult, Logger } from '../../platform/types.js'
import type { WebhookRequest } from './types.js'

const logger: Logger = createLogger('webhook')

// Back-compat re-export for existing consumers that import these from here
// (src/index.ts's cloud-function exports, tests/webhook.test.ts). The helpers
// now live in platform/webhookAuth.ts; new services must import them from
// there directly — services never import from a sibling service.
export { verifyWebhookSignature, isTimestampFresh } from '../../platform/webhookAuth.js'

/**
 * Core webhook handler. Accepts tenantConfig + docEndpoint, returns { status, body }.
 * HTTP adaptation and tenant resolution are handled by the caller.
 */
export async function handleWebhook(req: WebhookRequest): Promise<HandlerResult> {
  const { body, rawBody, headers, tenantConfig, docEndpoint } = req
  const startTime = Date.now()
  const brandId = tenantConfig.brand_id

  try {
    // Verify Zendesk webhook signature
    const signature = headers['x-zendesk-webhook-signature']
    const timestamp = headers['x-zendesk-webhook-signature-timestamp']
    if (!verifyWebhookSignature(rawBody, timestamp, signature, tenantConfig.zendesk.webhookSecret)) {
      logger.warn('Webhook signature verification failed', { brand_id: brandId })
      return { status: 401, body: { error: 'Invalid webhook signature' } }
    }

    if (!isTimestampFresh(timestamp)) {
      logger.warn('Webhook timestamp too old or invalid', { brand_id: brandId, timestamp })
      return { status: 401, body: { error: 'Webhook timestamp expired' } }
    }

    // Reachable for archive-less or old-shape tenant configs (services missing) — return the same neutral 400 as an unknown tenant.
    const archive = tenantConfig.services?.archive
    if (!archive) return { status: 400, body: { error: 'Invalid request' } }

    // Validate ticket_id as a positive integer
    const ticket_id = Number(body.ticket_id)
    if (!Number.isInteger(ticket_id) || ticket_id <= 0) {
      return { status: 400, body: { error: 'Invalid or missing ticket_id' } }
    }

    logger.info('Received webhook', { brand_id: brandId, ticket_id, doc_endpoint: docEndpoint })

    return await documentTicket(req, ticket_id, startTime)
  } catch (error) {
    logger.error('Process failed', { brand_id: brandId, error: (error as Error).message })
    return { status: 500, body: { error: 'Internal server error', duration_ms: Date.now() - startTime } }
  }
}
