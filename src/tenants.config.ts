/**
 * Tenant configuration — structure committed to the repo, secrets and
 * operationally-sensitive values injected at runtime via environment variables.
 *
 * What lives in code (here): which tenants exist, their public Zendesk brand
 * IDs, display names, endpoint type, and cosmetic PDF settings.
 *
 * What lives in environment variables (provisioned by DevOps):
 *  - Zendesk subdomain (reveals which Zendesk instance the tenant uses)
 *  - Zendesk admin email (phishing target if exposed publicly)
 *  - Archive endpoint base URL (reveals operational topology)
 *  - All credentials (API tokens, webhook secrets, archive system passwords,
 *    Málaskrá API keys)
 *
 * Each tenant carries its own values end-to-end. Even when two tenants are
 * brands on the same Zendesk account, the env vars are scoped per tenant so a
 * compromise of one tenant cannot affect another.
 *
 * Adding a tenant: append a new entry below and tell DevOps which new env
 * variables to provision (the names of the requireEnv calls in the new entry).
 *
 * Rotating any value: no code change. DevOps updates the env var on the
 * deployment and restarts the container.
 *
 * Optional numeric custom-field IDs (the template/kennitala field-ID
 * variables) use `optionalNumberEnv` and may be unset — unset means the
 * webhook create inputs are unavailable for that tenant.
 *
 * The ticket-update, ticket-create and user-update services are opt-in
 * per tenant the same way: see `ticketUpdateSection`, `ticketCreateSection`,
 * `userUpdateSection` and `trSection` (TR's Smári lookup and e-auth) below.
 */

import type { TenantConfig, TicketCreateServiceConfig, TicketUpdateServiceConfig, TrServiceConfig, UserUpdateServiceConfig } from './platform/types.js'
import { requireEnv, optionalNumberEnv } from './platform/env.js'

/**
 * Build the optional `services.ticketUpdate` section for a tenant.
 *
 * Unlike the archive section, this one is opt-in per tenant: a tenant with
 * none of the three variables set simply has no ticketUpdate section, and
 * `/v1/tickets/update` returns a neutral 400 for its brand. That keeps a
 * service nobody has provisioned yet from being able to stop the container
 * — and with it the archive service — from booting.
 *
 * A *partly* configured tenant is still a hard boot failure: the three
 * values only make sense together, so a typo or a half-finished rollout
 * should be loud rather than silently leave the service switched off.
 */
function ticketUpdateSection(
  prefix: string,
  env: Record<string, string | undefined>
): { ticketUpdate?: TicketUpdateServiceConfig } {
  const names = {
    webhookSecret: `${prefix}_TICKET_UPDATE_WEBHOOK_SECRET`,
    clientId: `${prefix}_ZENDESK_OAUTH_CLIENT_ID`,
    clientSecret: `${prefix}_ZENDESK_OAUTH_CLIENT_SECRET`,
  }

  if (Object.values(names).every((name) => !env[name])) return {}

  return {
    ticketUpdate: {
      // Independent from zendesk.webhookSecret — Zendesk generates one
      // signing secret per webhook target, never a chosen value, so the
      // webhook target calling this service has its own secret.
      webhookSecret: requireEnv(names.webhookSecret, env),
      oauth: {
        clientId: requireEnv(names.clientId, env),
        clientSecret: requireEnv(names.clientSecret, env),
      },
    },
  }
}

/**
 * Build the optional `services.ticketCreate` section for a tenant.
 *
 * Opt-in exactly like `ticketUpdateSection`: none of the three variables
 * set means no section (and a neutral 400 from `/v1/tickets/create` for
 * the brand); some but not all set is a boot failure naming the missing one.
 *
 * The variable names are deliberately distinct from ticketUpdate's
 * `<T>_ZENDESK_OAUTH_*`: ticket creation uses its own OAuth client.
 */
function ticketCreateSection(
  prefix: string,
  env: Record<string, string | undefined>
): { ticketCreate?: TicketCreateServiceConfig } {
  const names = {
    apiKey: `${prefix}_TICKET_CREATE_API_KEY`,
    clientId: `${prefix}_TICKET_CREATE_OAUTH_CLIENT_ID`,
    clientSecret: `${prefix}_TICKET_CREATE_OAUTH_CLIENT_SECRET`,
  }

  if (Object.values(names).every((name) => !env[name])) return {}

  return {
    ticketCreate: {
      apiKey: requireEnv(names.apiKey, env),
      oauth: {
        clientId: requireEnv(names.clientId, env),
        clientSecret: requireEnv(names.clientSecret, env),
      },
    },
  }
}

// e-auth defaults. Each can be overridden per tenant with
// the matching <PREFIX>_TR_EAUTH_* variable.
/**
 * Build the optional `services.userUpdate` section for a tenant.
 *
 * Opt-in exactly like `ticketCreateSection`: none of the three variables
 * set means no section (and a neutral 400 from `/v1/users/update` for the
 * brand); some but not all set is a boot failure naming the missing one.
 * Its key and OAuth client are its own, not ticket create's.
 *
 * A tenant is switched on by adding `...userUpdateSection('<T>', env)` to
 * its `services` (Þjóðskrá is the first).
 */
export function userUpdateSection(
  prefix: string,
  env: Record<string, string | undefined>
): { userUpdate?: UserUpdateServiceConfig } {
  const names = {
    apiKey: `${prefix}_USER_UPDATE_API_KEY`,
    clientId: `${prefix}_USER_UPDATE_OAUTH_CLIENT_ID`,
    clientSecret: `${prefix}_USER_UPDATE_OAUTH_CLIENT_SECRET`,
  }

  if (Object.values(names).every((name) => !env[name])) return {}

  return {
    userUpdate: {
      apiKey: requireEnv(names.apiKey, env),
      oauth: {
        clientId: requireEnv(names.clientId, env),
        clientSecret: requireEnv(names.clientSecret, env),
      },
    },
  }
}

const TR_EAUTH_DEFAULTS = {
  timeoutSeconds: 120,
  attemptTtlSeconds: 180,
  perAgentMax: 10,
  perAgentWindowSeconds: 600,
  perTargetMax: 3,
  perTargetWindowSeconds: 600,
}

/**
 * Build the optional `services.tr` section (TR's Smári lookup and e-auth).
 *
 * The shared variables (API key, Huld, TR's Auth0 machine client, agent
 * login) only matter once a service is switched on, so the section exists
 * only when `<PREFIX>_TR_SMARI_ENABLED` or `<PREFIX>_TR_EAUTH_ENABLED` is
 * "true". From then on every shared variable is required (boot failure
 * naming the missing one), like ticketUpdate's partly-set rule.
 *
 * e-auth's Zendesk OAuth client has its own variables rather than reading
 * ticketUpdate's, so DevOps may point them at the same client without the
 * two services' config depending on each other.
 */
function trSection(
  prefix: string,
  env: Record<string, string | undefined>
): { tr?: TrServiceConfig } {
  const smari = env[`${prefix}_TR_SMARI_ENABLED`] === 'true'
  const eauth = env[`${prefix}_TR_EAUTH_ENABLED`] === 'true'
  if (!smari && !eauth) return {}

  const n = (name: string) => `${prefix}_TR_${name}`
  const num = (name: string, fallback: number) => optionalNumberEnv(n(name), env) ?? fallback
  const d = TR_EAUTH_DEFAULTS

  return {
    tr: {
      apiKey: requireEnv(n('API_KEY'), env),
      huld: { baseUrl: requireEnv(n('HULD_BASE_URL'), env) },
      auth0: {
        domain: requireEnv(n('AUTH0_DOMAIN'), env),
        audience: requireEnv(n('AUTH0_AUDIENCE'), env),
        clientId: requireEnv(n('AUTH0_CLIENT_ID'), env),
        clientSecret: requireEnv(n('AUTH0_CLIENT_SECRET'), env),
      },
      agentAuth: {
        domain: requireEnv(n('AGENT_AUTH_DOMAIN'), env),
        audience: requireEnv(n('AGENT_AUTH_AUDIENCE'), env),
        clientId: requireEnv(n('AGENT_AUTH_CLIENT_ID'), env),
        emailClaim: requireEnv(n('AGENT_AUTH_EMAIL_CLAIM'), env),
        emailVerifiedClaim: requireEnv(n('AGENT_AUTH_EMAIL_VERIFIED_CLAIM'), env),
      },
      ...(smari ? { smari: { enabled: true as const } } : {}),
      ...(eauth
        ? {
            eauth: {
              hashValueMode: env[n('EAUTH_HASH_VALUE_MODE')] === 'sha256' ? 'sha256' as const : 'code' as const,
              timeoutSeconds: num('EAUTH_TIMEOUT_SECONDS', d.timeoutSeconds),
              attemptTtlSeconds: num('EAUTH_ATTEMPT_TTL_SECONDS', d.attemptTtlSeconds),
              rateLimits: {
                perAgent: {
                  max: num('EAUTH_RATE_PER_AGENT_MAX', d.perAgentMax),
                  windowSeconds: num('EAUTH_RATE_PER_AGENT_WINDOW_SECONDS', d.perAgentWindowSeconds),
                },
                perTarget: {
                  max: num('EAUTH_RATE_PER_TARGET_MAX', d.perTargetMax),
                  windowSeconds: num('EAUTH_RATE_PER_TARGET_WINDOW_SECONDS', d.perTargetWindowSeconds),
                },
              },
              zendeskOAuth: {
                clientId: requireEnv(n('EAUTH_ZENDESK_OAUTH_CLIENT_ID'), env),
                clientSecret: requireEnv(n('EAUTH_ZENDESK_OAUTH_CLIENT_SECRET'), env),
              },
            },
          }
        : {}),
    },
  }
}

/**
 * Build the tenant array from environment variables. Called once at startup.
 * Throws if any required env var is missing — the container will fail to
 * start, which is intentional (fail fast on misconfiguration).
 */
export function loadTenants(env: Record<string, string | undefined> = process.env): TenantConfig[] {
  return [
    {
      brand_id: '30220057411090',
      name: 'Kerfisstjórn',
      zendesk: {
        subdomain: requireEnv('KERFISSTJORN_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('KERFISSTJORN_ZENDESK_EMAIL', env),
        apiToken: requireEnv('KERFISSTJORN_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('KERFISSTJORN_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('KERFISSTJORN_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('KERFISSTJORN_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('KERFISSTJORN_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('KERFISSTJORN_KENNITALA_FIELD_ID', env),
              // MD-02 invariant: the webhook create path refuses to mint
              // without a case-number field to stamp (duplicate-mint guard).
              caseNumberFieldId: optionalNumberEnv('KERFISSTJORN_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('KERFISSTJORN_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Kerfisstjórn',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
      },
    },
    {
      brand_id: '28710908212242',
      name: 'Vinnueftirlitið',
      zendesk: {
        subdomain: requireEnv('VINNUEFTIRLIT_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('VINNUEFTIRLIT_ZENDESK_EMAIL', env),
        apiToken: requireEnv('VINNUEFTIRLIT_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('VINNUEFTIRLIT_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            gopro: {
              type: 'gopro',
              baseUrl: requireEnv('VINNUEFTIRLIT_GOPRO_BASE_URL', env),
              apiKey: requireEnv('VINNUEFTIRLIT_GOPRO_API_KEY', env),
              origin: env.VINNUEFTIRLIT_GOPRO_ORIGIN || undefined,
              templateFieldId: optionalNumberEnv('VINNUEFTIRLIT_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('VINNUEFTIRLIT_KENNITALA_FIELD_ID', env),
              // MD-02 invariant: the webhook create path refuses to mint
              // without a case-number field to stamp (duplicate-mint guard).
              caseNumberFieldId: optionalNumberEnv('VINNUEFTIRLIT_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('VINNUEFTIRLIT_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Vinnueftirlitið',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
      },
    },
    {
      brand_id: '11037960588818',
      name: 'Samgöngustofa',
      zendesk: {
        subdomain: requireEnv('SAMGONGUSTOFA_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('SAMGONGUSTOFA_ZENDESK_EMAIL', env),
        apiToken: requireEnv('SAMGONGUSTOFA_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('SAMGONGUSTOFA_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('SAMGONGUSTOFA_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('SAMGONGUSTOFA_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('SAMGONGUSTOFA_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('SAMGONGUSTOFA_KENNITALA_FIELD_ID', env),
              caseNumberFieldId: optionalNumberEnv('SAMGONGUSTOFA_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('SAMGONGUSTOFA_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Samgöngustofa',
            locale: 'is-IS',
            includeInternalNotes: true,
            includeSideConversations: true,
          },
        },
      },
    },
    {
      brand_id: '11204917066386',
      name: 'Tryggingastofnun',
      zendesk: {
        subdomain: requireEnv('TRYGGINGASTOFNUN_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('TRYGGINGASTOFNUN_ZENDESK_EMAIL', env),
        apiToken: requireEnv('TRYGGINGASTOFNUN_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('TRYGGINGASTOFNUN_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('TRYGGINGASTOFNUN_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('TRYGGINGASTOFNUN_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('TRYGGINGASTOFNUN_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('TRYGGINGASTOFNUN_KENNITALA_FIELD_ID', env),
              caseNumberFieldId: optionalNumberEnv('TRYGGINGASTOFNUN_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('TRYGGINGASTOFNUN_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Tryggingastofnun',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
        ...ticketUpdateSection('TRYGGINGASTOFNUN', env),
        // TR's Smári lookup and e-auth: main brand only, not the internal one.
        ...trSection('TRYGGINGASTOFNUN', env),
      },
    },
    {
      brand_id: '36102499292434',
      name: 'Tryggingastofnun-internal',
      zendesk: {
        subdomain: requireEnv('TRYGGINGASTOFNUN_INTERNAL_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('TRYGGINGASTOFNUN_INTERNAL_ZENDESK_EMAIL', env),
        apiToken: requireEnv('TRYGGINGASTOFNUN_INTERNAL_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('TRYGGINGASTOFNUN_INTERNAL_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('TRYGGINGASTOFNUN_INTERNAL_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('TRYGGINGASTOFNUN_INTERNAL_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('TRYGGINGASTOFNUN_INTERNAL_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('TRYGGINGASTOFNUN_INTERNAL_KENNITALA_FIELD_ID', env),
              caseNumberFieldId: optionalNumberEnv('TRYGGINGASTOFNUN_INTERNAL_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('TRYGGINGASTOFNUN_INTERNAL_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Tryggingastofnun',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
      },
    },
    {
      brand_id: '25782179205266',
      name: 'HMS',
      zendesk: {
        subdomain: requireEnv('HMS_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('HMS_ZENDESK_EMAIL', env),
        apiToken: requireEnv('HMS_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('HMS_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('HMS_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('HMS_ONESYSTEMS_APP_KEY', env),
            },
          },
          malaskra: { apiKey: requireEnv('HMS_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'HMS',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
      },
    },
    {
      brand_id: '5311999061778',
      name: 'Sýslumenn',
      zendesk: {
        subdomain: requireEnv('SYSLUMENN_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('SYSLUMENN_ZENDESK_EMAIL', env),
        apiToken: requireEnv('SYSLUMENN_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('SYSLUMENN_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('SYSLUMENN_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('SYSLUMENN_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('SYSLUMENN_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('SYSLUMENN_KENNITALA_FIELD_ID', env),
              // MD-02 invariant: the webhook create path refuses to mint
              // without a case-number field to stamp (duplicate-mint guard).
              caseNumberFieldId: optionalNumberEnv('SYSLUMENN_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('SYSLUMENN_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Sýslumenn',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
      },
    },
    {
      // Archive (OneSystems), ticket creation and user update.
      brand_id: '30303665547154',
      name: 'Þjóðskrá',
      zendesk: {
        subdomain: requireEnv('THJODSKRA_ZENDESK_SUBDOMAIN', env),
        // OAuth in place of email + API token: Zendesk no longer issues
        // new API tokens. See OPERATIONS.md section 5d.
        oauth: {
          clientId: requireEnv('THJODSKRA_ARCHIVE_OAUTH_CLIENT_ID', env),
          clientSecret: requireEnv('THJODSKRA_ARCHIVE_OAUTH_CLIENT_SECRET', env),
        },
        webhookSecret: requireEnv('THJODSKRA_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('THJODSKRA_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('THJODSKRA_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('THJODSKRA_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('THJODSKRA_KENNITALA_FIELD_ID', env),
              // MD-02 invariant: the webhook create path refuses to mint
              // without a case-number field to stamp (duplicate-mint guard).
              caseNumberFieldId: optionalNumberEnv('THJODSKRA_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('THJODSKRA_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Þjóðskrá',
            locale: 'is-IS',
            includeInternalNotes: true,
            includeSideConversations: true,
          },
        },
        ...ticketCreateSection('THJODSKRA', env),
        ...userUpdateSection('THJODSKRA', env),
      },
    },
    {
      brand_id: '35200806133010',
      name: 'Þjóðskjalasafn Íslands',
      zendesk: {
        subdomain: requireEnv('THSK_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('THSK_ZENDESK_EMAIL', env),
        apiToken: requireEnv('THSK_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('THSK_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('THSK_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('THSK_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('THSK_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('THSK_KENNITALA_FIELD_ID', env),
              // MD-02 invariant: the webhook create path refuses to mint
              // without a case-number field to stamp (duplicate-mint guard).
              caseNumberFieldId: optionalNumberEnv('THSK_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('THSK_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Þjóðskjalasafn Íslands',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
      },
    },
    {
      brand_id: '20999349002258',
      name: 'Sjúkratryggingar Íslands',
      zendesk: {
        subdomain: requireEnv('SJUKRA_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('SJUKRA_ZENDESK_EMAIL', env),
        apiToken: requireEnv('SJUKRA_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('SJUKRA_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('SJUKRA_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('SJUKRA_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('SJUKRA_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('SJUKRA_KENNITALA_FIELD_ID', env),
              // MD-02 invariant: the webhook create path refuses to mint
              // without a case-number field to stamp (duplicate-mint guard).
              caseNumberFieldId: optionalNumberEnv('SJUKRA_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('SJUKRA_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Sjúkratryggingar Íslands',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: false,
          },
        },
      },
    },
    {
      brand_id: '38723008064914',
      name: 'Embætti landlæknis',
      zendesk: {
        subdomain: requireEnv('LANDLAEKNIR_ZENDESK_SUBDOMAIN', env),
        email: requireEnv('LANDLAEKNIR_ZENDESK_EMAIL', env),
        apiToken: requireEnv('LANDLAEKNIR_ZENDESK_API_TOKEN', env),
        webhookSecret: requireEnv('LANDLAEKNIR_ZENDESK_WEBHOOK_SECRET', env),
      },
      services: {
        archive: {
          endpoints: {
            onesystems: {
              type: 'onesystems',
              baseUrl: requireEnv('LANDLAEKNIR_ONESYSTEMS_BASE_URL', env),
              appKey: requireEnv('LANDLAEKNIR_ONESYSTEMS_APP_KEY', env),
              templateFieldId: optionalNumberEnv('LANDLAEKNIR_TEMPLATE_FIELD_ID', env),
              kennitalaFieldId: optionalNumberEnv('LANDLAEKNIR_KENNITALA_FIELD_ID', env),
              // MD-02 invariant: the webhook create path refuses to mint
              // without a case-number field to stamp (duplicate-mint guard).
              caseNumberFieldId: optionalNumberEnv('LANDLAEKNIR_CASE_NUMBER_FIELD_ID', env),
            },
          },
          malaskra: { apiKey: requireEnv('LANDLAEKNIR_MALASKRA_API_KEY', env) },
          pdf: {
            companyName: 'Embætti landlæknis',
            locale: 'is-IS',
            includeInternalNotes: false,
            includeSideConversations: true,
          },
        },
      },
    },
    {
      // Ticket creation only — no archive, so no Zendesk
      // email/apiToken/webhookSecret (those are archive-only).
      // For now this is Fjársýslan's brand on the digitaliceland sandbox
      // (subdomain digitaliceland1790338694, set in
      // FJARSYSLAN_ZENDESK_SUBDOMAIN). Moving to production means a new
      // brand_id here and a new subdomain, key and OAuth client.
      brand_id: '39257543620498',
      name: 'Fjársýslan',
      zendesk: {
        subdomain: requireEnv('FJARSYSLAN_ZENDESK_SUBDOMAIN', env),
      },
      services: {
        ...ticketCreateSection('FJARSYSLAN', env),
      },
    },
  ]
}
