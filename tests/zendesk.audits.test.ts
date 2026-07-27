import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ZendeskClient } from '../src/platform/zendesk.js'

// Mock fetch globally
global.fetch = vi.fn() as unknown as typeof fetch

const mockFetch = () => global.fetch as ReturnType<typeof vi.fn>

// Zendesk may percent-encode the bracket parameter; accept either form.
const AUDITS_URL_123 = /\/tickets\/123\/audits\.json\?page(\[|%5B)size(\]|%5D)=1$/
const AUDITS_URL_123_100 = /\/tickets\/123\/audits\.json\?page(\[|%5B)size(\]|%5D)=100$/

describe('ZendeskClient audits + tags', () => {
  let client: ZendeskClient

  beforeEach(() => {
    vi.clearAllMocks()
    client = new ZendeskClient('test-subdomain', 'test-token', 'test@example.com')
  })

  const mockJson = (payload: unknown) => {
    mockFetch().mockResolvedValueOnce({ ok: true, json: async () => payload })
  }

  const calledUrl = (i = 0) => mockFetch().mock.calls[i][0] as string

  describe('getTicketAudits', () => {
    it('issues exactly one GET against /tickets/{id}/audits.json with page[size]=1', async () => {
      mockJson({ audits: [{ id: 1, ticket_id: 123, created_at: '2026-07-27T12:00:00Z' }] })

      const audits = await client.getTicketAudits(123)

      expect(mockFetch()).toHaveBeenCalledTimes(1)
      expect(calledUrl()).toMatch(AUDITS_URL_123)
      expect(audits).toEqual([{ id: 1, ticket_id: 123, created_at: '2026-07-27T12:00:00Z' }])
    })

    it('uses page[size]=100 when pageSize is given', async () => {
      mockJson({ audits: [] })

      await client.getTicketAudits(123, { pageSize: 100 })

      expect(calledUrl()).toMatch(AUDITS_URL_123_100)
    })

    it('returns an empty array when the response carries no audits key', async () => {
      mockJson({})

      await expect(client.getTicketAudits(123)).resolves.toEqual([])
    })

    it('throws the standard Zendesk API error on a non-ok response', async () => {
      mockFetch().mockResolvedValueOnce({
        ok: false,
        status: 404,
        statusText: '',
        text: async () => '{"error":"RecordNotFound"}'
      })

      await expect(client.getTicketAudits(123)).rejects.toThrow(/Zendesk API error: 404 - .*RecordNotFound/)
    })

    it('carries the audit via envelope through untouched', async () => {
      mockJson({
        audits: [{
          id: 9, ticket_id: 123, created_at: '2026-07-27T12:00:00Z', author_id: 42,
          via: { channel: 'email', source: { from: { address: 'a@example.com', original_recipients: ['to@example.com'] }, to: { address: 'support@example.com', email_ccs: [123, 'cc@example.com'] } } },
          events: [{ via: { channel: 'email' } }]
        }]
      })

      const [audit] = await client.getTicketAudits(123)

      expect(audit.via?.source?.from?.original_recipients).toEqual(['to@example.com'])
      expect(audit.via?.source?.to?.email_ccs).toEqual([123, 'cc@example.com'])
      expect(audit.events?.[0].via?.channel).toBe('email')
    })
  })

  describe('addTicketTags', () => {
    it('issues PUT /tickets/{id}/tags.json with a { tags } body (additive endpoint)', async () => {
      mockJson({ tags: ['split_ticket'] })

      await client.addTicketTags(123, ['split_ticket'])

      expect(mockFetch()).toHaveBeenCalledTimes(1)
      expect(calledUrl()).toBe('https://test-subdomain.zendesk.com/api/v2/tickets/123/tags.json')
      expect(mockFetch().mock.calls[0][1].method).toBe('PUT')
      expect(JSON.parse(mockFetch().mock.calls[0][1].body)).toEqual({ tags: ['split_ticket'] })
    })

    it('never reads the ticket first (no read-modify-write of ticket.tags)', async () => {
      mockJson({ tags: [] })

      await client.addTicketTags(123, ['a', 'b'])

      expect(mockFetch()).toHaveBeenCalledTimes(1)
    })

    it('resolves to undefined (void)', async () => {
      mockJson({ tags: [] })
      await expect(client.addTicketTags(1, ['x'])).resolves.toBeUndefined()
    })
  })

  describe('requestWrite extraHeaders', () => {
    it('sends exactly Authorization + Content-Type when no extraHeaders are given', async () => {
      mockJson({ ok: 1 })

      await client.requestWrite('/tickets/9.json', 'PUT', { a: 1 })

      expect(Object.keys(mockFetch().mock.calls[0][1].headers).sort()).toEqual(['Authorization', 'Content-Type'])
    })

    it('merges extraHeaders alongside the base headers', async () => {
      mockJson({ ok: 1 })

      await client.requestWrite('/tickets/9.json', 'POST', { a: 1 }, { 'Idempotency-Key': 'abc-123' })

      const headers = mockFetch().mock.calls[0][1].headers
      expect(headers['Idempotency-Key']).toBe('abc-123')
      expect(headers['Content-Type']).toBe('application/json')
      expect(headers['Authorization']).toMatch(/^Basic /)
    })
  })
})
