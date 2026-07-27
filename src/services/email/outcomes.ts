/**
 * Outcome code → HTTP status contract for the email service.
 *
 * Why this file exists: Zendesk webhook delivery retries a timeout five times,
 * a 409 three times, and a 429/503 that carries `Retry-After` under sixty
 * seconds. An internal-error status is NOT retried at all. So answering an
 * internal-error status for a merely resumable failure permanently drops the
 * citizen's event — the delivery is gone and nothing surfaces it. Every path
 * in the email service therefore answers through this table, and no branch
 * here can produce an internal-error status.
 */

import type { HandlerResult } from '../../platform/types.js'
import type { InspectorResult } from './types.js'

export type EmailOutcome =
  | 'ok'
  | 'no_action'
  | 'audit_not_ready'
  | 'resumable'
  | 'rate_limited'
  | 'unauthorized'
  | 'invalid_request'

/**
 * Every member of `EmailOutcome`, as values. The never-retried-status test
 * iterates this array, so an outcome added to the union but forgotten here
 * would silently exempt itself from that gate — hence the compile-time
 * completeness assertion below.
 */
export const EMAIL_OUTCOMES = [
  'ok',
  'no_action',
  'audit_not_ready',
  'resumable',
  'rate_limited',
  'unauthorized',
  'invalid_request',
] as const satisfies readonly EmailOutcome[]

/**
 * Compile-time completeness: a bare type alias never errors on its own, so it
 * is USED at value level below. `npx tsc --noEmit` is what catches a union
 * member missing from EMAIL_OUTCOMES.
 */
type EmailOutcomesComplete =
  Exclude<EmailOutcome, (typeof EMAIL_OUTCOMES)[number]> extends never ? true : never
const _emailOutcomesComplete: EmailOutcomesComplete = true
void _emailOutcomesComplete

/** Retry-After default when the upstream gave us nothing usable, in seconds. */
const DEFAULT_RETRY_AFTER_SECONDS = 5

/** Zendesk only honours a Retry-After below sixty seconds. */
const MAX_RETRY_AFTER_SECONDS = 59
const MIN_RETRY_AFTER_SECONDS = 1

function clampRetryAfter(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_RETRY_AFTER_SECONDS
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil(value)))
}

export interface ToHandlerResultOptions {
  results?: InspectorResult[]
  retryAfterSeconds?: number
}

/**
 * Map an outcome code to the HTTP answer the Zendesk trigger receives.
 *
 * The 401 body is deliberately identical for unknown account, bad signature
 * and stale timestamp: any variation would make the endpoint an
 * account-existence oracle (T-09-06).
 */
export function toHandlerResult(outcome: EmailOutcome, opts: ToHandlerResultOptions = {}): HandlerResult {
  const results = opts.results ?? []

  switch (outcome) {
    case 'ok':
    case 'no_action':
      return { status: 200, body: { ok: true, results } }

    case 'audit_not_ready':
    case 'resumable':
      // 409 — Zendesk redelivers this, so the event survives.
      return { status: 409, body: { ok: false, outcome, results } }

    case 'rate_limited':
      return {
        status: 503,
        body: { ok: false, outcome, results },
        headers: { 'Retry-After': String(clampRetryAfter(opts.retryAfterSeconds)) },
      }

    case 'unauthorized':
      // Fresh object, fixed text, no selector, no reason, no hint.
      return { status: 401, body: { error: 'Unauthorized' } }

    case 'invalid_request':
      return { status: 400, body: { error: 'Invalid request' } }
  }
}

/**
 * Collapse per-inspector results into the one outcome the response carries.
 * Severity order: rate_limited > resumable > no_action > ok.
 */
export function aggregateOutcome(results: InspectorResult[]): EmailOutcome {
  if (results.some(r => r.outcome === 'rate_limited')) return 'rate_limited'
  if (results.some(r => r.outcome === 'resumable')) return 'resumable'
  if (results.some(r => r.outcome === 'no_action')) return 'no_action'
  return 'ok'
}

/**
 * Classify an unexpected throw. Anything we cannot positively identify as a
 * rate limit is treated as resumable, so the delivery is retried rather than
 * discarded — an unexpected TypeError must never become a lost event.
 */
export function classifyError(err: unknown): 'rate_limited' | 'resumable' {
  const message = err instanceof Error ? err.message : String(err ?? '')
  return message.includes('Zendesk API error: 429') ? 'rate_limited' : 'resumable'
}
