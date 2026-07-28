/**
 * The Phase 10 split-path platform primitives: the recipient-address listing,
 * the two write calls, the external-id lookup, and the per-call timeout that
 * keeps a hung Zendesk connection from outliving the run's deadline budget.
 *
 * Mocking style mirrors `tests/zendesk.write.test.ts` (stub `global.fetch`,
 * assert URL / method / headers / body). `fetchWithTimeout` is additionally
 * spied so the third positional argument — the per-call timeout — is directly
 * observable; a `global.fetch` stub alone can only see the AbortSignal.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ZendeskClient } from '../src/platform/zendesk.js'
import { fetchWithTimeout } from '../src/platform/http.js'

vi.mock('../src/platform/http.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/platform/http.js')>()
  return { ...actual, fetchWithTimeout: vi.fn(actual.fetchWithTimeout) }
})

global.fetch = vi.fn() as unknown as typeof fetch

const fetchMock = () => global.fetch as unknown as ReturnType<typeof vi.fn>
const timedFetch = () => fetchWithTimeout as unknown as ReturnType<typeof vi.fn>

/** The timeout argument handed to `fetchWithTimeout` on call `n`. */
const timeoutArg = (n = 0) => timedFetch().mock.calls[n][2]
const urlArg = (n = 0) => fetchMock().mock.calls[n][0] as string
const initArg = (n = 0) => fetchMock().mock.calls[n][1] as RequestInit
const bodyArg = (n = 0) => JSON.parse(initArg(n).body as string)

function mockJson(payload: unknown) {
  fetchMock().mockResolvedValueOnce({ ok: true, json: async () => payload })
}

function mockError(status: number, body = 'boom') {
  fetchMock().mockResolvedValueOnce({ ok: false, status, text: async () => body })
}

const BASE = 'https://test-subdomain.zendesk.com/api/v2'

describe('ZendeskClient split-path primitives', () => {
  let client: ZendeskClient

  beforeEach(() => {
    // mockReset (not mockClear) on fetch: the pagination-cap case queues more
    // `mockResolvedValueOnce` responses than it consumes on purpose, and a
    // leftover queue would silently answer the next test's request.
    fetchMock().mockReset()
    timedFetch().mockClear()
    client = new ZendeskClient('test-subdomain', 'test-token', 'test@example.com')
  })

  describe('listRecipientAddresses (SPLT-02)', () => {
    it('issues GET /recipient_addresses.json?page[size]=100 and returns every address', async () => {
      mockJson({
        recipient_addresses: [
          { id: 1, email: 'a@stofnun.test', brand_id: 11, default: true },
          { id: 2, email: 'b@stofnun.test', brand_id: 22 },
        ],
      })

      const addresses = await client.listRecipientAddresses()

      expect(urlArg()).toBe(`${BASE}/recipient_addresses.json?page[size]=100`)
      expect(initArg().method).toBeUndefined()
      expect(addresses).toEqual([
        { id: 1, email: 'a@stofnun.test', brand_id: 11, default: true },
        { id: 2, email: 'b@stofnun.test', brand_id: 22 },
      ])
    })

    it('follows meta.after_cursor when meta.has_more is true and concatenates both pages in order', async () => {
      mockJson({
        recipient_addresses: [{ id: 1, email: 'a@stofnun.test' }],
        meta: { has_more: true, after_cursor: 'cur+sor==' },
      })
      mockJson({
        recipient_addresses: [{ id: 2, email: 'b@stofnun.test' }],
        meta: { has_more: false, after_cursor: null },
      })

      const addresses = await client.listRecipientAddresses()

      expect(fetchMock()).toHaveBeenCalledTimes(2)
      expect(urlArg(1)).toBe(`${BASE}/recipient_addresses.json?page[size]=100&page[after]=cur%2Bsor%3D%3D`)
      expect(addresses.map(a => a.id)).toEqual([1, 2])
    })

    it('stops at 20 pages even when has_more never goes false (T-10-03)', async () => {
      for (let i = 0; i < 40; i++) {
        mockJson({
          recipient_addresses: [{ id: i, email: `a${i}@stofnun.test` }],
          meta: { has_more: true, after_cursor: `c${i}` },
        })
      }

      const addresses = await client.listRecipientAddresses()

      expect(fetchMock()).toHaveBeenCalledTimes(20)
      expect(addresses).toHaveLength(20)
    })

    it('applies NO filter — an address flagged enabled:false, or carrying no such key, is still returned', async () => {
      mockJson({
        recipient_addresses: [
          { id: 1, email: 'a@stofnun.test' },
          { id: 2, email: 'b@stofnun.test', enabled: false },
          { id: 3, email: 'c@stofnun.test', enabled: undefined },
        ],
      })

      expect(await client.listRecipientAddresses()).toHaveLength(3)
    })

    it('throws on an empty listing rather than returning [] (T-10-04)', async () => {
      mockJson({ recipient_addresses: [] })

      await expect(client.listRecipientAddresses()).rejects.toThrow(
        /Zendesk returned no recipient addresses/
      )
    })

    it('throws when the payload carries no recipient_addresses key at all', async () => {
      mockJson({})

      await expect(client.listRecipientAddresses()).rejects.toThrow(
        /Zendesk returned no recipient addresses/
      )
    })

    it('forwards an explicit timeoutMs, and leaves the default in force when omitted', async () => {
      mockJson({ recipient_addresses: [{ id: 1, email: 'a@stofnun.test' }] })
      await client.listRecipientAddresses({ timeoutMs: 8000 })
      expect(timeoutArg()).toBe(8000)

      fetchMock().mockReset()
      timedFetch().mockClear()
      mockJson({ recipient_addresses: [{ id: 1, email: 'a@stofnun.test' }] })
      await client.listRecipientAddresses()
      expect(timeoutArg()).toBeUndefined()
    })

    it('throws the shared Zendesk API error shape on a non-2xx', async () => {
      mockError(429, 'rate limited')
      await expect(client.listRecipientAddresses()).rejects.toThrow(
        /Zendesk API error: 429 - rate limited/
      )
    })
  })

  describe('createTicket', () => {
    it('POSTs { ticket } to /tickets.json and returns data.ticket', async () => {
      mockJson({ ticket: { id: 900, subject: 'Erindi' } })

      const created = await client.createTicket({ subject: 'Erindi', brand_id: 11 })

      expect(urlArg()).toBe(`${BASE}/tickets.json`)
      expect(initArg().method).toBe('POST')
      expect(bodyArg()).toEqual({ ticket: { subject: 'Erindi', brand_id: 11 } })
      expect(created).toEqual({ id: 900, subject: 'Erindi' })
    })

    it('sends an Idempotency-Key header carrying exactly the supplied string', async () => {
      mockJson({ ticket: { id: 900 } })

      await client.createTicket({ subject: 'x' }, { idempotencyKey: 'split:acct-a:171:abc' })

      expect(
        (initArg().headers as Record<string, string>)['Idempotency-Key']
      ).toBe('split:acct-a:171:abc')
    })

    it('sends no Idempotency-Key header when the option is absent', async () => {
      mockJson({ ticket: { id: 900 } })

      await client.createTicket({ subject: 'x' })

      expect(initArg().headers as Record<string, string>).not.toHaveProperty('Idempotency-Key')
    })

    it('sends the same body bytes for the same payload — no nonce, no timestamp', async () => {
      mockJson({ ticket: { id: 900 } })
      await client.createTicket({ subject: 'x' }, { idempotencyKey: 'k' })
      mockJson({ ticket: { id: 900 } })
      await client.createTicket({ subject: 'x' }, { idempotencyKey: 'k' })

      expect(initArg(0).body).toBe(initArg(1).body)
    })

    it('forwards an explicit timeoutMs, and leaves the default in force when omitted', async () => {
      mockJson({ ticket: { id: 1 } })
      await client.createTicket({ subject: 'x' }, { timeoutMs: 5000 })
      expect(timeoutArg()).toBe(5000)

      fetchMock().mockReset()
      timedFetch().mockClear()
      mockJson({ ticket: { id: 1 } })
      await client.createTicket({ subject: 'x' })
      expect(timeoutArg()).toBeUndefined()
    })

    it('throws the shared Zendesk API error shape on a non-2xx', async () => {
      mockError(422, 'invalid brand')
      await expect(client.createTicket({ subject: 'x' })).rejects.toThrow(
        /Zendesk API error: 422 - invalid brand/
      )
    })
  })

  describe('addTicketComment', () => {
    it('PUTs a non-public comment to /tickets/{id}.json by default', async () => {
      mockJson({ ticket: { id: 171 } })

      await client.addTicketComment(171, 'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:')

      expect(urlArg()).toBe(`${BASE}/tickets/171.json`)
      expect(initArg().method).toBe('PUT')
      expect(bodyArg()).toEqual({
        ticket: { comment: { body: 'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:', public: false } },
      })
    })

    it('{ public: true } flips only that flag', async () => {
      mockJson({ ticket: { id: 171 } })

      await client.addTicketComment(171, 'halló', { public: true })

      expect(bodyArg()).toEqual({
        ticket: { comment: { body: 'halló', public: true } },
      })
    })

    it('resolves to undefined (void) on success', async () => {
      mockJson({ ticket: { id: 171 } })
      expect(await client.addTicketComment(171, 'x')).toBeUndefined()
    })

    it('forwards an explicit timeoutMs, and leaves the default in force when omitted', async () => {
      mockJson({ ticket: { id: 171 } })
      await client.addTicketComment(171, 'x', { timeoutMs: 4000 })
      expect(timeoutArg()).toBe(4000)

      fetchMock().mockReset()
      timedFetch().mockClear()
      mockJson({ ticket: { id: 171 } })
      await client.addTicketComment(171, 'x')
      expect(timeoutArg()).toBeUndefined()
    })

    it('throws the shared Zendesk API error shape on a non-2xx', async () => {
      mockError(404, 'no such ticket')
      await expect(client.addTicketComment(171, 'x')).rejects.toThrow(
        /Zendesk API error: 404 - no such ticket/
      )
    })
  })

  describe('getTicketByExternalId (SPLT-06 resume lookup)', () => {
    it('issues GET /tickets.json?external_id= with the key URL-encoded and returns the first id', async () => {
      mockJson({ tickets: [{ id: 4242, subject: 'Erindi' }], count: 1 })

      const found = await client.getTicketByExternalId('split:a:1:abc')

      expect(urlArg()).toBe(`${BASE}/tickets.json?external_id=split%3Aa%3A1%3Aabc`)
      expect(initArg().method).toBeUndefined()
      expect(found).toEqual({ id: 4242 })
    })

    it('returns null — never a partial object, never a throw — for an unknown external id', async () => {
      mockJson({ tickets: [], count: 0 })

      expect(await client.getTicketByExternalId('split:a:1:nope')).toBeNull()
    })

    it('returns null when the payload carries no tickets key', async () => {
      mockJson({ count: 0 })

      expect(await client.getTicketByExternalId('split:a:1:nope')).toBeNull()
    })

    it('does not use the rejected bulk show_many form', async () => {
      mockJson({ tickets: [], count: 0 })
      await client.getTicketByExternalId('k')
      expect(urlArg()).not.toContain('show_many')
      expect(urlArg()).not.toContain('external_ids')
      expect(urlArg()).not.toContain('/search.json')
    })

    it('forwards an explicit timeoutMs, and leaves the default in force when omitted', async () => {
      mockJson({ tickets: [] })
      await client.getTicketByExternalId('k', { timeoutMs: 3000 })
      expect(timeoutArg()).toBe(3000)

      fetchMock().mockReset()
      timedFetch().mockClear()
      mockJson({ tickets: [] })
      await client.getTicketByExternalId('k')
      expect(timeoutArg()).toBeUndefined()
    })

    it('throws the shared Zendesk API error shape on a non-2xx', async () => {
      mockError(400, 'bad request')
      await expect(client.getTicketByExternalId('k')).rejects.toThrow(
        /Zendesk API error: 400 - bad request/
      )
    })
  })

  describe('existing split-path methods gain the per-call timeout additively', () => {
    it('addTicketTags accepts timeoutMs without changing its URL, method or body', async () => {
      mockJson({ tags: ['split_origin'] })

      await client.addTicketTags(171, ['split_origin'], { timeoutMs: 2000 })

      expect(urlArg()).toBe(`${BASE}/tickets/171/tags.json`)
      expect(initArg().method).toBe('PUT')
      expect(bodyArg()).toEqual({ tags: ['split_origin'] })
      expect(timeoutArg()).toBe(2000)
    })

    it('addTicketTags without the option leaves the default timeout in force', async () => {
      mockJson({ tags: [] })
      await client.addTicketTags(171, ['split_origin'])
      expect(timeoutArg()).toBeUndefined()
    })

    it('getUsersMany accepts timeoutMs without changing its URL', async () => {
      mockJson({ users: [{ id: 7, name: 'A', email: 'a@b.test' }] })

      const users = await client.getUsersMany([7], { timeoutMs: 1500 })

      expect(urlArg()).toBe(`${BASE}/users/show_many.json?ids=7`)
      expect(users).toEqual([{ id: 7, name: 'A', email: 'a@b.test' }])
      expect(timeoutArg()).toBe(1500)
    })

    it('getUsersMany without the option leaves the default timeout in force', async () => {
      mockJson({ users: [] })
      await client.getUsersMany([7])
      expect(timeoutArg()).toBeUndefined()
    })

    it('getUsersMany still short-circuits on an empty id list', async () => {
      expect(await client.getUsersMany([], { timeoutMs: 1500 })).toEqual([])
      expect(fetchMock()).not.toHaveBeenCalled()
    })
  })

  describe('existing call sites keep the default timeout', () => {
    it('getTicketAudits passes no explicit timeout', async () => {
      mockJson({ audits: [] })
      await client.getTicketAudits(171)
      expect(timeoutArg()).toBeUndefined()
    })

    it('setTicketCustomField passes no explicit timeout', async () => {
      mockJson({ ticket: { id: 171 } })
      await client.setTicketCustomField(171, 5, 'x')
      expect(timeoutArg()).toBeUndefined()
    })
  })
})
