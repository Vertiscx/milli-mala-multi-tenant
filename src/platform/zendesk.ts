/**
 * Zendesk API Client - fetches tickets, comments, and attachments
 */

import { createLogger } from './logger.js'
import { fetchWithTimeout } from './http.js'
import type { ZendeskTicket, ZendeskComment, ZendeskUser, ZendeskAudit, DownloadedAttachment, AttachmentsResult, Logger } from './types.js'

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

  async request(endpoint: string): Promise<Record<string, unknown>> {
    const response = await fetchWithTimeout(`${this.baseUrl}${endpoint}`, {
      headers: { 'Authorization': `Basic ${this.auth}`, 'Content-Type': 'application/json' }
    })
    if (!response.ok) {
      throw await this.apiError(response)
    }
    return response.json() as Promise<Record<string, unknown>>
  }

  async requestWrite(
    endpoint: string,
    method: 'PUT' | 'POST',
    body: unknown,
    extraHeaders: Record<string, string> = {}
  ): Promise<Record<string, unknown>> {
    const response = await fetchWithTimeout(`${this.baseUrl}${endpoint}`, {
      method,
      headers: { 'Authorization': `Basic ${this.auth}`, 'Content-Type': 'application/json', ...extraHeaders },
      body: JSON.stringify(body)
    })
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

  async getTicket(ticketId: number): Promise<ZendeskTicket> {
    const data = await this.request(`/tickets/${ticketId}.json`)
    return data.ticket as ZendeskTicket
  }

  async getTicketComments(ticketId: number): Promise<ZendeskComment[]> {
    const data = await this.request(`/tickets/${ticketId}/comments.json`)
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
  async addTicketTags(ticketId: number, tags: string[]): Promise<void> {
    await this.requestWrite(`/tickets/${ticketId}/tags.json`, 'PUT', { tags })
  }

  async getUser(userId: number): Promise<ZendeskUser> {
    const data = await this.request(`/users/${userId}.json`)
    return data.user as ZendeskUser
  }

  async getUsersMany(userIds: number[]): Promise<ZendeskUser[]> {
    if (!userIds.length) return []
    const data = await this.request(`/users/show_many.json?ids=${userIds.join(',')}`)
    return (data.users as ZendeskUser[]) || []
  }

  /**
   * Returns the downloaded attachments AS the array (byte-compatible with
   * the pre-G4 array contract — `.length`, indexing, `toEqual([])` all
   * unchanged). The list of attachments that were skipped/failed to
   * download is exposed via a NON-ENUMERABLE `.failed` property so
   * structural array equality in the pre-g3 test suite is unaffected,
   * while G4 callers can read `.failed` for the GW-01 post-back note.
   */
  async fetchAttachments(
    comments: ZendeskComment[],
    { maxFiles = 50, maxTotalBytes = 100 * 1024 * 1024 }: { maxFiles?: number; maxTotalBytes?: number } = {}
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
        const response = await fetchWithTimeout(att.content_url, {
          headers: { 'Authorization': `Basic ${this.auth}` }
        })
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
