/**
 * POST /v1/email-events — the authenticated entry point of the email service.
 *
 * The account selector arrives INSIDE the webhook payload, because the payload
 * is what the HMAC covers; headers are not signed and therefore can never
 * select which account's secret is used (T-09-05).
 */

import { randomBytes } from 'node:crypto'
// Imported straight from the platform. The archive service's webhook module
// still re-exports these (the back-compat re-export left there in 09-01), so
// importing them from that sibling would work at runtime — and would violate
// the rule that a service never imports from a sibling service. A grep gate
// holds that boundary, which is why no sibling path appears even in a comment.
import {
  SIGNATURE_HEADER,
  SIGNATURE_TIMESTAMP_HEADER,
  isTimestampFresh,
  verifyWebhookSignature,
} from '../../platform/webhookAuth.js'
import type { BaseRequest } from '../../platform/http/routes.js'
import type { HandlerResult } from '../../platform/types.js'
import { createLogger } from '../../platform/logger.js'
import { aggregateOutcome, classifyError, toHandlerResult } from './outcomes.js'
import type { EmailOutcome } from './outcomes.js'
import { clientForAccount } from './accounts.js'
import { buildEmailContext } from './context.js'
import { buildInspectors, runInspectors } from './inspectors/index.js'
import type { EmailRouteDeps, InspectorResult } from './types.js'

const defaultLogger = createLogger('email')

/**
 * A random per-process secret used when the payload names an account we do
 * not know. Its only job is to make the unknown-account path perform the SAME
 * HMAC work as the known-account path (T-09-06b).
 *
 * Without it, an unknown account would return before any HMAC is computed and
 * the endpoint would leak account existence through response time. The
 * four-way body-equality test proves body parity only — it can never prove
 * timing parity. Timing parity comes from this code shape: no early return
 * exists between the store lookup and the collapsed 401 below.
 */
const UNKNOWN_ACCOUNT_SECRET = randomBytes(32).toString('base64')

/** Zendesk ticket IDs are positive integers; a trigger may render one as a string. */
function parseTicketId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

/**
 * A rate-limited inspector may report the upstream's own backoff hint in its
 * detail. Anything absent or unusable falls through to the outcome table's
 * default, which is already clamped below the sixty seconds Zendesk honours.
 */
function retryAfterFrom(results: InspectorResult[]): number | undefined {
  for (const result of results) {
    const hint = result.detail?.retry_after
    if (typeof hint === 'number' && Number.isFinite(hint)) return hint
  }
  return undefined
}

export async function handleEmailEvent(req: BaseRequest, deps: EmailRouteDeps): Promise<HandlerResult> {
  const logger = deps.logger ?? defaultLogger
  const startedAt = Date.now()

  // The whole body is wrapped — from the selector read onward — so no input
  // shape can make this handler answer an internal-error status, which Zendesk
  // would never retry (T-09-09).
  try {
    // The selector is read from the parsed body ONLY. A non-string or absent
    // value is treated as a miss rather than an error, so it flows into the
    // same neutral 401 as every other auth failure.
    const rawSelector = req.body.account
    const selector = typeof rawSelector === 'string' ? rawSelector.trim() : ''

    const account = deps.store.get(selector)
    const secret = account?.zendesk.webhookSecret ?? UNKNOWN_ACCOUNT_SECRET
    const timestamp = req.headers[SIGNATURE_TIMESTAMP_HEADER] ?? ''
    const signature = req.headers[SIGNATURE_HEADER] ?? ''

    // Both checks are computed before either is consulted: an early return
    // here would reintroduce the timing oracle described at UNKNOWN_ACCOUNT_SECRET.
    const signatureOk = verifyWebhookSignature(req.rawBody, timestamp, signature, secret)
    const freshOk = isTimestampFresh(timestamp)

    if (!account || !signatureOk || !freshOk) {
      // One collapsed rejection: unknown account, bad signature and stale
      // timestamp are indistinguishable to the caller. Nothing identifying is
      // logged — not the selector, not the reason (T-09-06, T-09-10).
      logger.warn('Email event rejected', { duration_ms: Date.now() - startedAt })
      return toHandlerResult('unauthorized')
    }

    const ticketId = parseTicketId(req.body.ticket_id)
    if (ticketId === null) {
      logger.warn('Email event invalid request', { account: account.key, duration_ms: Date.now() - startedAt })
      return toHandlerResult('invalid_request')
    }

    // One info log per completed request, whatever the outcome — every return
    // below shares this, so no path can drift out of the log contract.
    const finish = (outcome: EmailOutcome, results: InspectorResult[]): HandlerResult => {
      logger.info('Email event processed', {
        account: account.key,
        ticket_id: ticketId,
        outcome,
        duration_ms: Date.now() - startedAt,
      })
      return toHandlerResult(outcome, { results, retryAfterSeconds: retryAfterFrom(results) })
    }

    const zendesk = (deps.zendeskFactory ?? clientForAccount)(account)
    const built = await buildEmailContext({
      account,
      ticketId,
      zendesk,
      logger,
      sleep: deps.sleep,
      startedAt,
    })

    // The two non-ready states get OPPOSITE answers on purpose. An audit that
    // has not materialised yet is 409, so Zendesk redelivers and the event
    // survives; a ticket that never arrived by email is 200, a permanent quiet
    // no-op. Collapsing them would silently consume citizens' events (T-09-15).
    if (built.state === 'not_ready') {
      return finish('audit_not_ready', [])
    }
    if (built.state === 'no_email_source') {
      return finish('no_action', [])
    }

    // The default registry, built for THIS request's account cache.
    //
    // The `deps.addressCache ? … : []` arm is not defensive padding, and must
    // not be "simplified" away: `EmailRouteDeps.addressCache` is optional,
    // `createEmailRoutes` always supplies one, so a caller that supplies
    // NEITHER a cache nor an explicit inspector list is asking for a no-op
    // dispatch — which is exactly what the Phase 9 handler tests construct.
    // Falling back to a live cache there would reach the network from a unit
    // test; falling back to a shared one would reintroduce T-09-13.
    const inspectors =
      deps.inspectors ?? (deps.addressCache ? buildInspectors({ addressCache: deps.addressCache }) : [])
    const results = await runInspectors(built.context, inspectors)
    return finish(aggregateOutcome(results), results)
  } catch (err) {
    const outcome = classifyError(err)
    logger.error('Email event failed', { outcome, duration_ms: Date.now() - startedAt })
    return toHandlerResult(outcome)
  }
}
