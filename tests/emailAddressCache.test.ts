/**
 * The per-account support-address cache (SKEL-07) and the whole-request
 * PII-free logging proof (T-09-12).
 */

import { describe, it, expect, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  SUPPORT_ADDRESS_TTL_MS,
  SupportAddressCache,
  type SupportAddress,
} from '../src/services/email/addressCache.js'
import { DEFAULT_SUPPORT_ADDRESS_LOADER, createEmailRoutes } from '../src/services/email/routes.js'
import { EmailAccountStore, clientForAccount } from '../src/services/email/accounts.js'
import {
  SIGNATURE_HEADER,
  SIGNATURE_TIMESTAMP_HEADER,
} from '../src/platform/webhookAuth.js'
import type { BaseRequest } from '../src/platform/http/routes.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type { Logger } from '../src/platform/types.js'
import type { EmailAccountConfig } from '../src/services/email/types.js'
import {
  CC_SUPPORT,
  SENDER,
  SUPPORT_A,
  SUPPORT_B,
  auditMultiRecipient,
} from './fixtures/emailAudits.js'

// `clientForAccount` is spied (not replaced): the default implementation stays
// the real one, and individual cases swap in a stub for a single call so the
// live loader can be observed without reaching a network.
vi.mock('../src/services/email/accounts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/email/accounts.js')>()
  return { ...actual, clientForAccount: vi.fn(actual.clientForAccount) }
})

// SYNTHETIC, TEST-ONLY credentials.
const SECRET_A = 'sA7kX2mNpQ4vR6jL8cY1bT3fH5gD0eWq'
const SECRET_B = 'sB4kX6mN1pQ8vR3jL9cY2bT7fH5gD0eX'
const TOKEN_A = 'aT9xR4mK7nQ2vL5jW8pY6cB3fH1gD0eZ'
const TOKEN_B = 'bT3xR8mK5nQ9vL2jW7pY4cB6fH0gD1eY'

function account(key: string, subdomain: string, apiToken: string, webhookSecret: string): EmailAccountConfig {
  return {
    key,
    name: `Account ${key}`,
    auth: { type: 'api_token' },
    zendesk: { subdomain, email: `agent-${key}@example.test`, apiToken, webhookSecret },
  }
}

const ACCOUNT_A = account('acct-a', 'sub-a', TOKEN_A, SECRET_A)
const ACCOUNT_B = account('acct-b', 'sub-b', TOKEN_B, SECRET_B)

const ADDRESSES_A: SupportAddress[] = [
  { id: 1, email: 'thjonusta@stofnun.test', default: true },
  { id: 2, email: 'annad@stofnun.test', brand_id: 99 },
]
const ADDRESSES_B: SupportAddress[] = [{ id: 3, email: 'help@onnur-stofnun.test' }]

function loaderFor(byKey: Record<string, SupportAddress[]>) {
  return vi.fn(async (acct: EmailAccountConfig) => byKey[acct.key] ?? [])
}

describe('SupportAddressCache — TTL', () => {
  it('calls the loader once and serves the second get from cache', async () => {
    const loader = loaderFor({ 'acct-a': ADDRESSES_A })
    const cache = new SupportAddressCache(loader)
    expect(await cache.get(ACCOUNT_A)).toEqual(ADDRESSES_A)
    expect(await cache.get(ACCOUNT_A)).toEqual(ADDRESSES_A)
    expect(loader).toHaveBeenCalledTimes(1)
  })

  it('reloads after the 24h TTL elapses', async () => {
    const loader = loaderFor({ 'acct-a': ADDRESSES_A })
    let clock = 1_000
    const cache = new SupportAddressCache(loader, { now: () => clock })
    await cache.get(ACCOUNT_A)
    clock += SUPPORT_ADDRESS_TTL_MS - 1
    await cache.get(ACCOUNT_A)
    expect(loader).toHaveBeenCalledTimes(1)
    clock += 2
    await cache.get(ACCOUNT_A)
    expect(loader).toHaveBeenCalledTimes(2)
  })

  it('defaults to a 24h TTL', () => {
    expect(SUPPORT_ADDRESS_TTL_MS).toBe(24 * 60 * 60 * 1000)
  })

  it('honours an injected shorter TTL', async () => {
    const loader = loaderFor({ 'acct-a': ADDRESSES_A })
    let clock = 0
    const cache = new SupportAddressCache(loader, { ttlMs: 10, now: () => clock })
    await cache.get(ACCOUNT_A)
    clock = 11
    await cache.get(ACCOUNT_A)
    expect(loader).toHaveBeenCalledTimes(2)
  })
})

describe('SupportAddressCache — one account can never read another (T-09-13)', () => {
  it('keys entries per account and loads once per account', async () => {
    const loader = loaderFor({ 'acct-a': ADDRESSES_A, 'acct-b': ADDRESSES_B })
    const cache = new SupportAddressCache(loader)
    expect(await cache.get(ACCOUNT_A)).toEqual(ADDRESSES_A)
    expect(await cache.get(ACCOUNT_B)).toEqual(ADDRESSES_B)
    expect(await cache.get(ACCOUNT_A)).toEqual(ADDRESSES_A)
    expect(await cache.get(ACCOUNT_B)).toEqual(ADDRESSES_B)
    expect(loader).toHaveBeenCalledTimes(2)
    expect(loader.mock.calls.map(c => c[0].key)).toEqual(['acct-a', 'acct-b'])
  })

  it('never serves account A addresses for account B', async () => {
    const cache = new SupportAddressCache(loaderFor({ 'acct-a': ADDRESSES_A, 'acct-b': ADDRESSES_B }))
    await cache.get(ACCOUNT_A)
    const bAddresses = await cache.get(ACCOUNT_B)
    for (const address of ADDRESSES_A) {
      expect(bAddresses.map(a => a.email)).not.toContain(address.email)
    }
  })

  it('two cache instances share nothing — there is no module-level singleton', async () => {
    const loader = loaderFor({ 'acct-a': ADDRESSES_A })
    const first = new SupportAddressCache(loader)
    const second = new SupportAddressCache(loader)
    await first.get(ACCOUNT_A)
    await second.get(ACCOUNT_A)
    expect(loader).toHaveBeenCalledTimes(2)
  })
})

describe('SupportAddressCache — invalidation', () => {
  it('invalidate(key) drops exactly one account', async () => {
    const loader = loaderFor({ 'acct-a': ADDRESSES_A, 'acct-b': ADDRESSES_B })
    const cache = new SupportAddressCache(loader)
    await cache.get(ACCOUNT_A)
    await cache.get(ACCOUNT_B)
    cache.invalidate('acct-a')
    await cache.get(ACCOUNT_A)
    await cache.get(ACCOUNT_B)
    expect(loader).toHaveBeenCalledTimes(3)
  })

  it('invalidate() drops everything', async () => {
    const loader = loaderFor({ 'acct-a': ADDRESSES_A, 'acct-b': ADDRESSES_B })
    const cache = new SupportAddressCache(loader)
    await cache.get(ACCOUNT_A)
    await cache.get(ACCOUNT_B)
    cache.invalidate()
    await cache.get(ACCOUNT_A)
    await cache.get(ACCOUNT_B)
    expect(loader).toHaveBeenCalledTimes(4)
  })

  it('invalidating an unknown key is a no-op', async () => {
    const cache = new SupportAddressCache(loaderFor({ 'acct-a': ADDRESSES_A }))
    expect(() => cache.invalidate('nobody')).not.toThrow()
  })
})

describe('SupportAddressCache — no address is filtered out', () => {
  it('retains every address the loader returns, including ones a donor .enabled filter would drop', async () => {
    // An `enabled: false` flag is not in the documented schema; if the cache
    // filtered on it, this set would collapse to nothing and every ticket
    // would look single-recipient.
    const withOddFlags = [
      { id: 1, email: 'a@stofnun.test' },
      { id: 2, email: 'b@stofnun.test', enabled: false },
      { id: 3, email: 'c@stofnun.test', enabled: undefined },
    ] as unknown as SupportAddress[]
    const cache = new SupportAddressCache(async () => withOddFlags)
    expect(await cache.get(ACCOUNT_A)).toHaveLength(3)
  })
})

describe('createEmailRoutes — the default loader performs the live listing (T-09-17)', () => {
  it('calls listRecipientAddresses on the client for that account and returns it unchanged', async () => {
    vi.mocked(clientForAccount).mockClear()
    const listRecipientAddresses = vi.fn(async () => ADDRESSES_A)
    vi.mocked(clientForAccount).mockImplementationOnce(
      () => ({ listRecipientAddresses }) as unknown as ZendeskClient
    )

    expect(await DEFAULT_SUPPORT_ADDRESS_LOADER(ACCOUNT_A)).toEqual(ADDRESSES_A)
    expect(listRecipientAddresses).toHaveBeenCalledTimes(1)
    expect(vi.mocked(clientForAccount).mock.calls[0][0]).toBe(ACCOUNT_A)
  })

  it('is per-account: two accounts build two different clients', async () => {
    vi.mocked(clientForAccount).mockClear()
    const clientA = { listRecipientAddresses: vi.fn(async () => ADDRESSES_A) }
    const clientB = { listRecipientAddresses: vi.fn(async () => ADDRESSES_B) }
    vi.mocked(clientForAccount)
      .mockImplementationOnce(() => clientA as unknown as ZendeskClient)
      .mockImplementationOnce(() => clientB as unknown as ZendeskClient)

    expect(await DEFAULT_SUPPORT_ADDRESS_LOADER(ACCOUNT_A)).toEqual(ADDRESSES_A)
    expect(await DEFAULT_SUPPORT_ADDRESS_LOADER(ACCOUNT_B)).toEqual(ADDRESSES_B)
    expect(clientA.listRecipientAddresses).toHaveBeenCalledTimes(1)
    expect(clientB.listRecipientAddresses).toHaveBeenCalledTimes(1)
    expect(vi.mocked(clientForAccount).mock.calls.map(c => c[0].key)).toEqual(['acct-a', 'acct-b'])
  })

  it('still fails loudly when Zendesk answers with an empty listing', async () => {
    // The real client, the real throw: an empty-array result would be a SILENT
    // failure, making every ticket look single-recipient.
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ recipient_addresses: [] }) })))
    try {
      await expect(DEFAULT_SUPPORT_ADDRESS_LOADER(ACCOUNT_A)).rejects.toThrow(
        /no recipient addresses/
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('builds a cache around that loader', async () => {
    const routes = createEmailRoutes({ store: new EmailAccountStore([ACCOUNT_A]) })
    expect(routes).toHaveLength(1)
    const listRecipientAddresses = vi.fn(async () => ADDRESSES_A)
    vi.mocked(clientForAccount).mockImplementationOnce(
      () => ({ listRecipientAddresses }) as unknown as ZendeskClient
    )
    const cache = new SupportAddressCache(DEFAULT_SUPPORT_ADDRESS_LOADER)
    expect(await cache.get(ACCOUNT_A)).toEqual(ADDRESSES_A)
  })

  it('accepts an injected cache and uses it instead of building one', async () => {
    const injected = new SupportAddressCache(loaderFor({ 'acct-a': ADDRESSES_A }))
    const routes = createEmailRoutes({ store: new EmailAccountStore([ACCOUNT_A]), addressCache: injected })
    expect(routes).toHaveLength(1)
    expect(await injected.get(ACCOUNT_A)).toEqual(ADDRESSES_A)
  })
})

// ─── PII-free logging over a full request (T-09-12) ─────────────────────────

function collectingLogger(): Logger & { calls: unknown[][] } {
  const calls: unknown[][] = []
  return {
    calls,
    debug: (msg, data) => { calls.push([msg, data]) },
    info: (msg, data) => { calls.push([msg, data]) },
    warn: (msg, data) => { calls.push([msg, data]) },
    error: (msg, data) => { calls.push([msg, data]) },
  }
}

describe('A full request logs ticket ids and outcome codes only (T-09-12)', () => {
  it('logs no @ character and none of the fixture addresses or subject', async () => {
    const logger = collectingLogger()
    // Phase 10: the registry is no longer empty, so this request now runs the
    // FULL split path rather than dispatching nothing. The cache is injected
    // over an in-memory loader (the live loader would reach the network), and
    // the client stub carries every method the splitter calls. The proof gets
    // strictly stronger — the addresses now flow through a ticket fetch, a
    // create, two notes and a tag write, and still reach no log line.
    const routes = createEmailRoutes({
      store: new EmailAccountStore([ACCOUNT_A]),
      logger,
      addressCache: new SupportAddressCache(loaderFor({ 'acct-a': ADDRESSES_A })),
      zendeskFactory: () => ({
        getTicketAudits: async () => [auditMultiRecipient],
        getUsersMany: async () => [],
        getTicket: async (id: number) => ({
          id,
          subject: 'Fyrirspurn um lóðamörk',
          status: 'new',
          created_at: '2026-07-28T09:00:00Z',
          // The receiving address, so the OTHER support address is the target.
          recipient: ADDRESSES_A[0].email,
          requester_id: 8801,
          tags: [],
          description: 'Góðan dag',
        }),
        getTicketComments: async () => [
          {
            id: 1,
            public: true,
            author_id: 8802,
            created_at: '2026-07-28T09:00:00Z',
            html_body: '<p>Góðan dag</p>',
            body: 'Góðan dag',
          },
        ],
        getTicketByExternalId: async () => null,
        createTicket: async () => ({ id: 9001 }),
        addTicketComment: async () => {},
        addTicketTags: async () => {},
      }) as unknown as ZendeskClient,
    })

    const payload = { account: 'acct-a', ticket_id: auditMultiRecipient.ticket_id }
    const rawBody = JSON.stringify(payload)
    const timestamp = new Date().toISOString()
    const req: BaseRequest = {
      body: payload,
      rawBody,
      headers: {
        [SIGNATURE_HEADER]: createHmac('sha256', SECRET_A).update(timestamp + rawBody).digest('base64'),
        [SIGNATURE_TIMESTAMP_HEADER]: timestamp,
      },
    }

    const res = await routes[0].handler(req)
    expect(res.status).toBe(200)

    const serialized = JSON.stringify(logger.calls)
    // The strongest available assertion: no address can be logged without one.
    expect(serialized).not.toContain('@')
    for (const address of [SENDER, SUPPORT_A, SUPPORT_B, CC_SUPPORT]) {
      expect(serialized.toLowerCase()).not.toContain(address.toLowerCase())
      expect(serialized.toLowerCase()).not.toContain(address.split('@')[1].toLowerCase())
    }
    // What IS logged: the ticket id and the outcome code.
    expect(serialized).toContain(String(auditMultiRecipient.ticket_id))
    expect(serialized).toContain('"outcome":"ok"')
  })
})
