/**
 * Shared type definitions for milli-mala multi-tenant.
 */

// ─── Tenant Configuration ────────────────────────────────────────────

export interface TenantConfig {
  brand_id: string
  name: string
  zendesk: ZendeskConfig
  services: { archive?: ArchiveServiceConfig }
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

export interface ZendeskConfig {
  subdomain: string
  email: string
  apiToken: string
  webhookSecret: string
}

export interface EndpointConfig {
  type: 'onesystems' | 'gopro'
  baseUrl: string
  appKey?: string           // OneSystems
  username?: string         // GoPro
  password?: string         // GoPro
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
  requester_id?: number
  recipient?: string
  tags?: string[]
  description?: string
  via?: ZendeskVia
}

/**
 * The Zendesk `via` envelope — how a ticket/audit/event entered the system.
 * Fields are raw as Zendesk returns them; no To/Cc semantics are implied here.
 */
export interface ZendeskVia {
  channel?: string
  source?: {
    from?: {
      address?: string
      name?: string
      original_recipients?: string[]
    }
    to?: {
      address?: string
      name?: string
      // MIXED array (probe-confirmed): end-user CCs arrive as numeric user IDs,
      // CC'd support addresses as raw strings.
      email_ccs?: (string | number)[]
    }
  }
}

/**
 * One event inside an audit. The index signature keeps the fields this
 * milestone does not read available without forcing casts.
 */
export interface ZendeskAuditEvent {
  via?: ZendeskVia
  [key: string]: unknown
}

export interface ZendeskAudit {
  id: number
  ticket_id: number
  created_at: string
  author_id?: number
  via?: ZendeskVia
  // A follow-up ticket carries the mail envelope on an INNER event rather than
  // on the audit's own `via`, so the recipient extractor must be able to walk
  // this list — typing it as opaque objects would push that scan into unsafe casts.
  events?: ZendeskAuditEvent[]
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

/**
 * One entry of the account's `recipient_addresses` listing — a support address
 * this Zendesk account answers mail on, with the brand it belongs to.
 *
 * Note the field that is deliberately ABSENT: `enabled`. It is not part of the
 * documented `recipient_address` schema. The donor implementation filters the
 * listing with `.filter(a => a.enabled)`, which evaluates `undefined` for every
 * address, yields an empty set, makes every ticket look single-recipient and
 * silently no-ops the whole feature (research SUMMARY, single-source
 * correction 1). Typing the flag out of existence keeps that filter from being
 * re-introduced by accident.
 */
export interface ZendeskRecipientAddress {
  id: number
  email: string
  brand_id?: number
  default?: boolean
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
  // Optional response headers merged into the HTTP response — this is what
  // carries Retry-After from a handler that asks the caller to back off.
  headers?: Record<string, string>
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
