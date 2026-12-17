/**
 * Shared type definitions for milli-mala multi-tenant.
 */

// ─── Tenant Configuration ────────────────────────────────────────────

export interface TenantConfig {
  brand_id: string
  name: string
  zendesk: ZendeskConfig
  services: {
    archive?: ArchiveServiceConfig
    ticketUpdate?: TicketUpdateServiceConfig
    ticketCreate?: TicketCreateServiceConfig
    userUpdate?: UserUpdateServiceConfig
    tr?: TrServiceConfig
  }
}

// Config for TR's two services (src/services/tr/): Smári customer lookup
// and TR's e-ID check (e-auth). Both call TR's Huld API with one Auth0
// machine client, and both authenticate the agent through TR's own Auth0
// login (agentAuth), so those parts are shared; each service is switched
// on separately by the presence of its own sub-section.
export interface TrServiceConfig {
  apiKey: string                       // TR's sidebar app → gateway (X-Api-Key)
  huld: { baseUrl: string }            // TR's Huld API (TEST or PROD)
  auth0: {                             // Client Credentials token for Huld
    domain: string
    audience: string
    clientId: string
    clientSecret: string
  }
  agentAuth: {                         // verifies the agent's own Auth0 access token
    domain: string
    audience: string
    clientId: string                   // the TR Smári app's Auth0 client; tokens must carry it as azp
    emailClaim: string
    emailVerifiedClaim: string         // claim TR's Auth0 Action sets to true for a verified email
  }
  smari?: { enabled: true }
  eauth?: TrEauthConfig
}

export interface TrEauthConfig {
  hashValueMode: 'code' | 'sha256'
  timeoutSeconds: number
  attemptTtlSeconds: number
  rateLimits: {
    perAgent: { max: number; windowSeconds: number }
    perTarget: { max: number; windowSeconds: number }
  }
  // Zendesk OAuth client for the ticket brand check and the internal note.
  zendeskOAuth: { clientId: string; clientSecret: string }
}

// Config for the userUpdate service (src/services/userUpdate/), called by a
// system outside Zendesk, so authenticated by a per-tenant API key like
// ticketCreate. Key and OAuth client are its own, separate from
// ticketCreate's, so either service can be revoked alone.
export interface UserUpdateServiceConfig {
  apiKey: string
  oauth: {
    clientId: string
    clientSecret: string
  }
}

// Config for the ticketCreate service (src/services/ticketCreate/), called
// by a system outside Zendesk (e.g. a web form's backend), so it is
// authenticated by a per-tenant API key rather than a Zendesk webhook
// signature. Its OAuth client is separate from ticketUpdate's.
export interface TicketCreateServiceConfig {
  apiKey: string
  oauth: {
    clientId: string
    clientSecret: string
  }
}

// Credentials for the ticketUpdate service (src/services/ticketUpdate/):
// a Zendesk OAuth client (Client Credentials grant) this service uses to
// call the Zendesk API on Zendesk's own behalf, in place of the tenant's
// Basic-auth apiToken. Scoped under services (not the shared zendesk
// block above) because it belongs to one specific service, the same way
// ArchiveServiceConfig's endpoint credentials do.
//
// webhookSecret is deliberately separate from zendesk.webhookSecret above:
// Zendesk generates one independent signing secret per webhook target and
// never lets it be set to a chosen value (confirmed against Zendesk's own
// webhook API docs), so the webhook target that calls this service's
// endpoint has its own secret, distinct from the one signing the archive
// webhook.
export interface TicketUpdateServiceConfig {
  webhookSecret: string
  oauth: {
    clientId: string
    clientSecret: string
  }
}

// The archive section groups what used to sit at the top level.
// It stays defined in platform/types.ts for now, because the folder rule says
// platform code may not import from services — moving it fully into the
// service needs per-service config loading, which is future work.
export interface ArchiveServiceConfig {
  endpoints: Record<string, EndpointConfig>
  malaskra: MalaskraConfig
  pdf: PdfConfig
}

// email, apiToken, oauth and webhookSecret are used only by the archive
// service (its Zendesk client and webhook signature check), so they are
// required only for tenants with services.archive — see validateArchiveConfig.
// The archive's Zendesk client signs in with EITHER email + apiToken (Basic)
// OR oauth (Client Credentials grant), never both.
export interface ZendeskConfig {
  subdomain: string
  email?: string
  apiToken?: string
  oauth?: ZendeskOAuthClientConfig
  webhookSecret?: string
}

export interface ZendeskOAuthClientConfig {
  clientId: string
  clientSecret: string
}

export interface EndpointConfig {
  type: 'onesystems' | 'gopro'
  baseUrl: string
  appKey?: string           // OneSystems
  apiKey?: string           // GoPro (WebKey)
  origin?: string           // GoPro (Documents/Create `origin`; default 'Zendesk')
  caseNumberFieldId?: number | null
  lastStatusFieldId?: number | null   // GW-01/GW-02 — status custom field
  lastExportFieldId?: number | null   // GW-01/GW-02 — last-export timestamp
  templateFieldId?: number | null     // NET-NEW — OneSystems caseTemplate
  kennitalaFieldId?: number | null    // NET-NEW — webhook create kennitala source
  tokenTtlMs?: number
}

export interface MalaskraConfig {
  apiKey: string
}

export interface PdfConfig {
  companyName: string
  locale: string
  includeInternalNotes: boolean
  // Side conversations are fetched and rendered only when this is true.
  // OAuth tenants then also request the side_conversations:read scope.
  includeSideConversations: boolean
}

// ─── Zendesk API Types ───────────────────────────────────────────────

export interface ZendeskTicket {
  id: number
  subject: string
  status: string
  created_at: string
  updated_at?: string
  custom_fields?: ZendeskCustomField[]
  brand_id?: number
}

export interface ZendeskCustomField {
  id: number
  value: string | number | boolean | null
}

export interface ZendeskComment {
  id: number
  body?: string
  html_body?: string
  plain_body?: string
  public: boolean
  author_id: number
  created_at: string
  attachments?: ZendeskAttachment[]
}

export interface ZendeskAttachment {
  id: number
  file_name: string
  content_url: string
  content_type: string
  size: number
}

export interface ZendeskUser {
  id: number
  name: string
  email: string
}

// Side Conversations API. A participant (also an event's actor and a
// message's from/to) is a Zendesk user or an outside email address.
export interface ZendeskSideConversationParticipant {
  user_id?: number | null
  name?: string | null
  email?: string | null
}

export interface ZendeskSideConversation {
  id: string
  subject?: string | null
  state?: string
  created_at: string
  participants?: ZendeskSideConversationParticipant[]
}

export interface ZendeskSideConversationEvent {
  id: string
  // 'create' and 'reply' carry a message; 'update' carries state/subject changes.
  type: string
  created_at: string
  actor?: ZendeskSideConversationParticipant | null
  message?: {
    subject?: string | null
    body?: string | null
    html_body?: string | null
    from?: ZendeskSideConversationParticipant | null
    to?: ZendeskSideConversationParticipant[]
  } | null
}

/** A side conversation with its events, ready for the PDF. */
export interface SideConversationThread {
  sideConversation: ZendeskSideConversation
  events: ZendeskSideConversationEvent[]
}

// ─── Document System Types ───────────────────────────────────────────

export interface DownloadedAttachment {
  filename: string
  contentType: string
  size: number
  data: Buffer
}

/**
 * fetchAttachments result: the downloaded attachments AS a plain array
 * (byte-compatible with the pre-G4 contract) plus a non-enumerable
 * `failed` list of skipped/errored downloads for the GW-01 post-back.
 */
export type AttachmentsResult = DownloadedAttachment[] & {
  failed: { filename: string; reason: string }[]
}

// ─── Handler Types ───────────────────────────────────────────────────

export interface HandlerResult {
  status: number
  body: Record<string, unknown>
}

// ─── Audit Store ─────────────────────────────────────────────────────

export interface AuditStore {
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  get(key: string, format?: string): Promise<unknown>
  list(options?: { prefix?: string; limit?: number }): Promise<{ keys: { name: string }[] }>
}

// ─── Logger ──────────────────────────────────────────────────────────

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void
  info(msg: string, data?: Record<string, unknown>): void
  warn(msg: string, data?: Record<string, unknown>): void
  error(msg: string, data?: Record<string, unknown>): void
}
