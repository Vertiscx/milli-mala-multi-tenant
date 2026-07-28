/**
 * Zendesk API Client - fetches tickets, comments, and attachments
 */

import { createLogger } from './logger.js'
import { fetchWithTimeout, REQUEST_TIMEOUT_MS } from './http.js'
import type { ZendeskTicket, ZendeskComment, ZendeskUser, ZendeskAudit, ZendeskRecipientAddress, DownloadedAttachment, AttachmentsResult, Logger } from './types.js'

/**
 * Hard bound on the recipient-address cursor loop. A malformed or repeating
 * cursor terminates instead of spinning forever (T-10-03). A real account has
 * far fewer than 20 * 100 support addresses.
 */
const MAX_ADDRESS_PAGES = 20

const logger: Logger = createLogger('zendesk')

export class ZendeskClient {
  baseUrl: string
  auth: string

  constructor(subdomain: string, apiToken: string, email: string) {
    this.baseUrl = `https://${subdomain}.zendesk.com/api/v2`
    this.auth = Buffer.from(`${email}/token:${apiToken}`).toString('base64')
  }

  /**
   * Build the thrown error for a non-ok response. statusText is empty
   * over HTTP/2, so the (truncated) response body is the only place
   * Zendesk's actual error detail (e.g. which field was invalid) lives.
   */
  private async apiError(response: Response): Promise<Error> {
    let detail = ''
    try {
      detail = (await response.text()).slice(0, 500)
    } catch { /* body unreadable — status-only message */ }
    return new Error(`Zendesk API error: ${response.status}${detail ? ` - ${detail}` : ''}`)
  }

  /**
   * `timeoutMs` is optional and purely additive: omitting it hands `undefined`
   * to `fetchWithTimeout`, which then applies its own `REQUEST_TIMEOUT_MS`
   * default, so every pre-existing call site keeps the behaviour it had. The
   * split path needs the override because a single hung Zendesk call must not
   * outlive the run's own ~9 s deadline budget and turn a resumable 409 into a
   * webhook timeout in the middle of a sequence of writes (T-10-04b).
   */
  async request(endpoint: string, timeoutMs?: number): Promise<Record<string, unknown>> {
    const response = await fetchWithTimeout(`${this.baseUrl}${endpoint}`, {
      headers: { 'Authorization': `Basic ${this.auth}`, 'Content-Type': 'application/json' }
    }, timeoutMs)
    if (!response.ok) {
      throw await this.apiError(response)
    }
    return response.json() as Promise<Record<string, unknown>>
  }

  async requestWrite(
    endpoint: string,
    method: 'PUT' | 'POST',
    body: unknown,
    extraHeaders: Record<string, string> = {},
    timeoutMs?: number
  ): Promise<Record<string, unknown>> {
    const response = await fetchWithTimeout(`${this.baseUrl}${endpoint}`, {
      method,
      headers: { 'Authorization': `Basic ${this.auth}`, 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body)
    }, timeoutMs)
    if (!response.ok) {
      throw await this.apiError(response)
    }
    return response.json() as Promise<Record<string, unknown>>
  }

  async setTicketCustomField(
    ticketId: number,
    fieldId: number,
    value: string | number | boolean | null
  ): Promise<void> {
    await this.requestWrite(
      `/tickets/${ticketId}.json`,
      'PUT',
      { ticket: { custom_fields: [{ id: fieldId, value }] } }
    )
  }

  /** `timeoutMs` is optional and additive — see the comment on `request`. */
  async getTicket(ticketId: number, opts: { timeoutMs?: number } = {}): Promise<ZendeskTicket> {
    const data = await this.request(`/tickets/${ticketId}.json`, opts.timeoutMs)
    return data.ticket as ZendeskTicket
  }

  /** `timeoutMs` is optional and additive — see the comment on `request`. */
  async getTicketComments(ticketId: number, opts: { timeoutMs?: number } = {}): Promise<ZendeskComment[]> {
    const data = await this.request(`/tickets/${ticketId}/comments.json`, opts.timeoutMs)
    return (data.comments as ZendeskComment[]) || []
  }

  /**
   * Fetch a ticket's audits. The default page size of 1 is deliberate: the
   * 99% path only needs the Create audit, so one API call per event is the
   * whole cost. Larger pages are an explicit opt-in for the split path.
   */
  async getTicketAudits(ticketId: number, opts: { pageSize?: number } = {}): Promise<ZendeskAudit[]> {
    const data = await this.request(`/tickets/${ticketId}/audits.json?page[size]=${opts.pageSize ?? 1}`)
    return (data.audits as ZendeskAudit[]) ?? []
  }

  /**
   * Add tags to a ticket. This endpoint is additive and race-free — a
   * read-modify-write on `ticket.tags` would drop tags added concurrently by
   * an agent or a trigger, and tags are the idempotency mechanism.
   */
  async addTicketTags(ticketId: number, tags: string[], opts: { timeoutMs?: number } = {}): Promise<void> {
    await this.requestWrite(`/tickets/${ticketId}/tags.json`, 'PUT', { tags }, {}, opts.timeoutMs)
  }

  async getUser(userId: number): Promise<ZendeskUser> {
    const data = await this.request(`/users/${userId}.json`)
    return data.user as ZendeskUser
  }

  async getUsersMany(userIds: number[], opts: { timeoutMs?: number } = {}): Promise<ZendeskUser[]> {
    if (!userIds.length) return []
    const data = await this.request(`/users/show_many.json?ids=${userIds.join(',')}`, opts.timeoutMs)
    return (data.users as ZendeskUser[]) || []
  }

  // ─── Split-path primitives (Phase 10) ──────────────────────────────

  /**
   * Every support address this account answers mail on, with its brand.
   *
   * NO filter is applied — in particular there is no `.filter(a => a.enabled)`.
   * See the comment on `ZendeskRecipientAddress`: that flag is not in the
   * documented schema, so the predicate is `undefined` for every address and
   * silently empties the whole listing.
   *
   * An empty total THROWS rather than returning `[]`. A Zendesk account always
   * has at least one recipient address, so an empty answer means the call is
   * broken — and returning it would make every ticket look single-recipient and
   * stop the splitter without anyone noticing. The throw reaches `classifyError`
   * as resumable (409), which an operator sees (T-10-04).
   */
  async listRecipientAddresses(opts: { timeoutMs?: number } = {}): Promise<ZendeskRecipientAddress[]> {
    const addresses: ZendeskRecipientAddress[] = []
    let endpoint = '/recipient_addresses.json?page[size]=100'

    for (let page = 0; page < MAX_ADDRESS_PAGES; page++) {
      const data = await this.request(endpoint, opts.timeoutMs)
      addresses.push(...((data.recipient_addresses as ZendeskRecipientAddress[]) ?? []))

      const meta = data.meta as { has_more?: boolean; after_cursor?: string } | undefined
      if (!meta?.has_more || !meta.after_cursor) break
      endpoint =
        `/recipient_addresses.json?page[size]=100&page[after]=${encodeURIComponent(meta.after_cursor)}`
    }

    if (addresses.length === 0) {
      throw new Error('Zendesk returned no recipient addresses')
    }
    return addresses
  }

  /**
   * Create a ticket, optionally under an `Idempotency-Key`.
   *
   * The body must be byte-identical across redeliveries of the same event: a
   * replayed request whose body differs from the original hard-fails with
   * Zendesk's `IdempotentRequestError` (research C4). So nothing here adds a
   * timestamp, a nonce or any ordering-unstable value — the caller's payload is
   * forwarded exactly as given.
   *
   * The header alone is not the whole duplicate defence: its window is 2 h.
   * `getTicketByExternalId` is what closes the hole after that (SPLT-06).
   */
  async createTicket(
    ticket: Record<string, unknown>,
    opts: { idempotencyKey?: string; timeoutMs?: number } = {}
  ): Promise<ZendeskTicket> {
    const headers: Record<string, string> =
      opts.idempotencyKey ? { 'Idempotency-Key': opts.idempotencyKey } : {}
    const data = await this.requestWrite('/tickets.json', 'POST', { ticket }, headers, opts.timeoutMs)
    return data.ticket as ZendeskTicket
  }

  /**
   * Post a comment on an existing ticket — internal (`public: false`) unless
   * asked otherwise.
   *
   * WHY this is a separate call rather than part of the create: a create
   * request has exactly one comment slot, and on a split that slot is spoken
   * for by the citizen's public first comment. An internal note can therefore
   * never ride along on creation.
   *
   * `body` is plain text, not `html_body`, because its only caller writes the
   * Icelandic internal note and plain text preserves the literal characters and
   * line breaks verbatim.
   */
  async addTicketComment(
    ticketId: number,
    body: string,
    opts: { public?: boolean; timeoutMs?: number } = {}
  ): Promise<void> {
    await this.requestWrite(
      `/tickets/${ticketId}.json`,
      'PUT',
      { ticket: { comment: { body, public: opts.public ?? false } } },
      {},
      opts.timeoutMs
    )
  }

  /**
   * Look a ticket up by its deterministic `external_id`. Returns `null` when
   * nothing matches.
   *
   * WHY it exists: it is the resume-time lookup that lets a redelivered run
   * recognise the splits a previous run already created and SKIP them, instead
   * of re-issuing a create and relying on the `Idempotency-Key` replay.
   * `external_id` is durable, so it keeps working after the 2 h idempotency
   * window expires — it is the only thing that closes the post-2 h duplicate
   * hole. The header alone cannot.
   *
   * Endpoint choice, probe-verified on d3v-vertis on 2026-07-28 (ticket 176):
   *
   * - This list-filter form, NOT `GET /tickets/show_many.json?external_ids=`.
   *   The bulk form returns HTTP 400 unconditionally on a real account — probed
   *   both with and without colons in the value, with an empty response body —
   *   so the parameter is simply rejected. This form works: a known key returns
   *   the ticket, an unknown key returns `tickets: []` / `count: 0` with HTTP
   *   200, and colon-containing keys round-trip when URL-encoded. It is also
   *   immediately consistent — the ticket was found seconds after `external_id`
   *   was set.
   * - NOT the Search API (`/search.json?query=external_id:…`). It works, but it
   *   is EVENTUALLY consistent, which would let a fast redelivery miss a
   *   just-created split and duplicate it. Rejected for that reason; do not
   *   "optimise" back to it.
   */
  async getTicketByExternalId(
    externalId: string,
    opts: { timeoutMs?: number } = {}
  ): Promise<{ id: number } | null> {
    const data = await this.request(
      `/tickets.json?external_id=${encodeURIComponent(externalId)}`,
      opts.timeoutMs
    )
    const tickets = (data.tickets as ZendeskTicket[]) ?? []
    return tickets.length > 0 ? { id: tickets[0].id } : null
  }

  /**
   * Upload one file to `POST /uploads.json` and return its upload token.
   *
   * Source: developer.zendesk.com — "adding ticket attachments with the api".
   * The body is the RAW BINARY under the file's real MIME type. NOT multipart,
   * NOT a JSON envelope — which is precisely why `requestWrite` cannot be
   * reused: it forces `Content-Type: application/json` and `JSON.stringify`,
   * and a multipart-wrapped body stores a corrupt file.
   *
   * `opts.token` is the bundling mechanism: "Adding multiple files to the same
   * upload is handled by splitting requests and passing the API token received
   * from the first request to each subsequent request." So M files cost one
   * token — but M requests against that ONE upload, and Zendesk documents
   * 10 requests per minute per upload for uploads not yet associated with a
   * ticket. That documented ceiling is what `MAX_FILES_HARD_LIMIT` exists for.
   *
   * The token is single-use ACROSS tickets: once spent on a comment it cannot
   * be spent again, so an N-way split pays the upload cost N times.
   *
   * Goes through `fetchWithTimeout` so one hung upload cannot outlive the
   * run's ~9 s budget, and through `apiError` so the thrown message keeps the
   * shape `classifySplitError` parses.
   *
   * Logs NOTHING — not the filename, not the token, not the returned
   * `content_url`. An unconsumed upload URL is a live, authenticated handle to
   * a citizen's document until the 60-minute expiry (T-11-02).
   */
  async uploadAttachment(
    data: Buffer,
    filename: string,
    contentType: string,
    opts: { token?: string; timeoutMs?: number } = {}
  ): Promise<string> {
    const query =
      `?filename=${encodeURIComponent(filename)}` +
      (opts.token ? `&token=${encodeURIComponent(opts.token)}` : '')
    const response = await fetchWithTimeout(`${this.baseUrl}/uploads.json${query}`, {
      method: 'POST',
      headers: { 'Authorization': `Basic ${this.auth}`, 'Content-Type': contentType },
      body: data
    }, opts.timeoutMs)
    if (!response.ok) {
      throw await this.apiError(response)
    }
    const body = await response.json() as { upload?: { token?: string } }
    const token = body.upload?.token
    // A 200 with no token is not a success we can act on: returning `undefined`
    // here would put `uploads: [undefined]` into a create body.
    if (!token) {
      throw new Error('Zendesk uploads.json returned no token')
    }
    return token
  }

  /**
   * Returns the downloaded attachments AS the array (byte-compatible with
   * the pre-G4 array contract — `.length`, indexing, `toEqual([])` all
   * unchanged). The list of attachments that were skipped/failed to
   * download is exposed via a NON-ENUMERABLE `.failed` property so
   * structural array equality in the pre-g3 test suite is unaffected,
   * while G4 callers can read `.failed` for the GW-01 post-back note.
   *
   * `timeoutMs` and `remainingMs` are both OPTIONAL and purely additive —
   * omitting them leaves this loop behaving exactly as it did before Phase 11.
   *
   * `timeoutMs` bounds ONE download. It is not a budget: eight files each
   * taking the caller's per-call ceiling is up to 8 x that ceiling inside a
   * ~9 s run, which is the very failure `SPLIT_CALL_TIMEOUT_MS` exists to
   * prevent, reappearing one layer down. `remainingMs` is the AGGREGATE bound:
   * it is re-read before EVERY download, the effective per-file timeout is
   * re-derived from it, and a spent budget ends the loop (T-11-03b).
   */
  async fetchAttachments(
    comments: ZendeskComment[],
    {
      maxFiles = 50,
      maxTotalBytes = 100 * 1024 * 1024,
      timeoutMs,
      remainingMs
    }: {
      maxFiles?: number
      maxTotalBytes?: number
      timeoutMs?: number
      remainingMs?: () => number
    } = {}
  ): Promise<AttachmentsResult> {
    const attachments: DownloadedAttachment[] = []
    const failed: { filename: string; reason: string }[] = []
    let totalBytes = 0
    const finalize = (): AttachmentsResult => {
      Object.defineProperty(attachments, 'failed', {
        value: failed, enumerable: false, configurable: true, writable: true
      })
      return attachments as AttachmentsResult
    }
    // Flatten so limit early-exits can record every remaining file in
    // `failed` — a skipped attachment must be visible to callers (note +
    // audit), never silently dropped.
    const all = comments.flatMap(c => c.attachments ?? [])
    for (let i = 0; i < all.length; i++) {
      const att = all[i]
      if (attachments.length >= maxFiles) {
        logger.warn('Attachment count limit reached', { maxFiles, skipped: all.length - i })
        for (const rest of all.slice(i)) {
          failed.push({ filename: rest.file_name, reason: 'file count limit reached' })
        }
        return finalize()
      }
      // The aggregate budget check comes FIRST: there is no point validating a
      // URL we have no time to fetch. `Math.max(1, …)` mirrors the
      // orchestrator's own timeout idiom — `AbortSignal.timeout(0)` aborts
      // immediately and a negative argument throws, so an unguarded expression
      // would turn a nearly-spent budget into a spurious failure instead of one
      // last attempt.
      let perFileTimeoutMs = timeoutMs
      if (remainingMs) {
        const left = remainingMs()
        if (left <= 0) {
          logger.warn('Attachment download budget exhausted', { skipped: all.length - i })
          for (const rest of all.slice(i)) {
            failed.push({ filename: rest.file_name, reason: 'download budget exhausted' })
          }
          return finalize()
        }
        perFileTimeoutMs = Math.max(1, Math.min(timeoutMs ?? REQUEST_TIMEOUT_MS, left))
      }
      try {
        // SSRF protection: only allow genuine Zendesk URLs
        const attUrl = new URL(att.content_url)
        if (attUrl.protocol !== 'https:') {
          logger.warn('Skipping non-HTTPS attachment URL', { url: att.content_url })
          failed.push({ filename: att.file_name, reason: 'non-HTTPS URL' })
          continue
        }
        // Proper domain check: extract the last two labels and compare exactly.
        // This prevents bypasses like "evil-zendesk.com" matching ".zendesk.com".
        const hostParts = attUrl.hostname.split('.')
        const domain = hostParts.slice(-2).join('.')
        if (domain !== 'zendesk.com' && domain !== 'zdassets.com') {
          logger.warn('Skipping non-Zendesk attachment URL', { url: att.content_url })
          failed.push({ filename: att.file_name, reason: 'non-Zendesk URL' })
          continue
        }
        // Decide the byte cap BEFORE the bytes are on the wire. The
        // post-download check below stays as a backstop for a body that
        // under-reports its declared size, and both push the SAME reason
        // string so a caller cannot tell the two apart.
        //
        // `(att.size ?? 0)` is spelled out deliberately: `size` is typed
        // non-optional but arrives from an API payload, and
        // `undefined + n > m` is `NaN > m` is `false` — a silent fall-through
        // that would defeat this pre-check on exactly the malformed payload it
        // exists to catch. Do not lean on comparison semantics here.
        if (totalBytes + (att.size ?? 0) > maxTotalBytes) {
          logger.warn('Attachment declared size exceeds total limit', {
            maxTotalBytes, currentBytes: totalBytes, skipped: all.length - i
          })
          for (const rest of all.slice(i)) {
            failed.push({ filename: rest.file_name, reason: 'total size limit reached' })
          }
          return finalize()
        }
        const response = await fetchWithTimeout(att.content_url, {
          headers: { 'Authorization': `Basic ${this.auth}` }
        }, perFileTimeoutMs)
        if (!response.ok) {
          logger.warn('Attachment download returned non-OK status', {
            filename: att.file_name, status: response.status
          })
          failed.push({ filename: att.file_name, reason: `download status ${response.status}` })
          continue
        }
        const buffer = Buffer.from(await response.arrayBuffer())
        if (totalBytes + buffer.length > maxTotalBytes) {
          logger.warn('Attachment total size limit reached', {
            maxTotalBytes, currentBytes: totalBytes, skipped: all.length - i
          })
          for (const rest of all.slice(i)) {
            failed.push({ filename: rest.file_name, reason: 'total size limit reached' })
          }
          return finalize()
        }
        totalBytes += buffer.length
        attachments.push({
          filename: att.file_name,
          contentType: att.content_type,
          size: att.size,
          data: buffer
        })
        logger.debug('Downloaded attachment', { filename: att.file_name, size: att.size })
      } catch (error) {
        logger.warn('Failed to download attachment', { filename: att.file_name, error: (error as Error).message })
        failed.push({ filename: att.file_name, reason: 'download error' })
      }
    }
    return finalize()
  }
}
