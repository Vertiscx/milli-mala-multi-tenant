/**
 * Zendesk webhook authentication primitives — HMAC signature verification and
 * replay-window checks. Platform-owned so every service (archive, email, …)
 * shares one implementation; services must never import these from a sibling
 * service. Requires nodejs_compat flag on Cloudflare Workers for node:crypto.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

export const WEBHOOK_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000 // 5 minutes

/** Zendesk sends the base64 HMAC in this header. */
export const SIGNATURE_HEADER = 'x-zendesk-webhook-signature'

/** …and the signed timestamp in this one. */
export const SIGNATURE_TIMESTAMP_HEADER = 'x-zendesk-webhook-signature-timestamp'

/**
 * Verify Zendesk webhook HMAC-SHA256 signature.
 * Zendesk signs: timestamp + body with the shared secret.
 */
export function verifyWebhookSignature(rawBody: string, timestamp: string, signature: string, secret: string): boolean {
  if (!timestamp || !signature || !secret) return false
  const sig = createHmac('sha256', secret)
    .update(timestamp + rawBody)
    .digest('base64')
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(sig))
  } catch {
    return false
  }
}

/**
 * Check that the webhook timestamp is within an acceptable window.
 * Prevents replay attacks using captured valid webhooks.
 */
export function isTimestampFresh(timestamp: string, toleranceMs: number = WEBHOOK_TIMESTAMP_TOLERANCE_MS): boolean {
  const ts = Date.parse(timestamp)
  if (isNaN(ts)) return false
  return Math.abs(Date.now() - ts) <= toleranceMs
}
