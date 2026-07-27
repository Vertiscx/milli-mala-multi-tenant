/**
 * Email-service account configuration — assembled from environment variables
 * at startup, mirroring `src/tenants.config.ts` (which lives at `src/` root
 * for the same reason).
 *
 * UNLIKE `tenants.config.ts`, NOTHING about an account is committed here.
 * `tenants.config.ts` can commit public Zendesk brand IDs and display names;
 * this service knows no account identity at build time. The launch accounts'
 * keys, names and subdomains are operator-supplied through `EMAIL_ACCOUNTS`
 * and `EMAIL_<KEY>_*` and MUST NOT be hardcoded anywhere in this repo.
 *
 * Env scheme, per key listed in `EMAIL_ACCOUNTS` (comma-separated):
 *   EMAIL_<SEG>_ZENDESK_SUBDOMAIN       (required)
 *   EMAIL_<SEG>_ZENDESK_EMAIL           (required)
 *   EMAIL_<SEG>_ZENDESK_API_TOKEN       (required)
 *   EMAIL_<SEG>_ZENDESK_WEBHOOK_SECRET  (required)
 *   EMAIL_<SEG>_NAME                    (optional, defaults to the key)
 *   EMAIL_<SEG>_AUTH_TYPE               (optional, defaults to 'api_token')
 *
 * <SEG> is the key uppercased with every non-[A-Z0-9] character replaced by
 * an underscore, so key `foo-bar` reads `EMAIL_FOO_BAR_*`.
 */

import { requireEnv } from './platform/env.js'
import type { EmailAccountConfig, EmailAccountAuth } from './services/email/types.js'

/** Account keys are URL/log-safe identifiers, not free text. */
const ACCOUNT_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*$/i

const SUPPORTED_AUTH_TYPES: readonly EmailAccountAuth['type'][] = ['api_token']

/** key → env segment: `foo-bar` becomes `FOO_BAR`. */
function envSegment(key: string): string {
  return key.toUpperCase().replace(/[^A-Z0-9]/g, '_')
}

/**
 * Build the email account array from environment variables. Called once at
 * startup.
 *
 * An absent, empty or all-whitespace `EMAIL_ACCOUNTS` returns an empty array
 * and does NOT throw: it means this container does not run the email service.
 * That lets the code deploy before DevOps has provisioned the email variables,
 * and it keeps `tests/integration.runtime-parity.test.ts` — which boots
 * `src/index.js` with tenant variables only — green without modification.
 *
 * The moment a key IS listed, everything about that account is strict
 * fail-fast: a missing, malformed, weak, denylisted or duplicated value throws
 * and the container refuses to start.
 */
export function loadEmailAccounts(
  env: Record<string, string | undefined> = process.env
): EmailAccountConfig[] {
  const keys = (env.EMAIL_ACCOUNTS ?? '')
    .split(',')
    .map(k => k.trim())
    .filter(k => k.length > 0)

  if (keys.length === 0) return []

  const seen = new Set<string>()
  return keys.map(key => {
    if (!ACCOUNT_KEY_PATTERN.test(key)) {
      throw new Error(
        `Invalid account key "${key}" in EMAIL_ACCOUNTS: must match [a-z0-9][a-z0-9-]*`
      )
    }
    const normalized = key.toLowerCase()
    if (seen.has(normalized)) {
      throw new Error(`Duplicate account key "${key}" in EMAIL_ACCOUNTS (compared case-insensitively)`)
    }
    seen.add(normalized)

    const seg = envSegment(key)
    const authType = env[`EMAIL_${seg}_AUTH_TYPE`] ?? 'api_token'
    if (!SUPPORTED_AUTH_TYPES.includes(authType as EmailAccountAuth['type'])) {
      throw new Error(
        `Unsupported EMAIL_${seg}_AUTH_TYPE "${authType}" for account "${key}" ` +
        `(supported: ${SUPPORTED_AUTH_TYPES.join(', ')})`
      )
    }

    return {
      key,
      name: env[`EMAIL_${seg}_NAME`] || key,
      auth: { type: authType } as EmailAccountAuth,
      zendesk: {
        subdomain: requireEnv(`EMAIL_${seg}_ZENDESK_SUBDOMAIN`, env),
        email: requireEnv(`EMAIL_${seg}_ZENDESK_EMAIL`, env),
        apiToken: requireEnv(`EMAIL_${seg}_ZENDESK_API_TOKEN`, env),
        webhookSecret: requireEnv(`EMAIL_${seg}_ZENDESK_WEBHOOK_SECRET`, env),
      },
    }
  })
}
