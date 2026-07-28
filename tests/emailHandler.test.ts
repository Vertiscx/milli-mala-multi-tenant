import { describe, it, expect } from 'vitest'
import { createHmac } from 'node:crypto'
import { handleEmailEvent } from '../src/services/email/handler.js'
import { createEmailRoutes } from '../src/services/email/routes.js'
import { EmailAccountStore } from '../src/services/email/accounts.js'
import { loadEmailAccounts } from '../src/accounts.config.js'
import { archiveRoutes } from '../src/services/archive/routes.js'
import { findRoute, type AnyRoute, type BaseRequest } from '../src/platform/http/routes.js'
import {
  SIGNATURE_HEADER,
  SIGNATURE_TIMESTAMP_HEADER,
} from '../src/platform/webhookAuth.js'
import type { EmailAccountConfig } from '../src/services/email/types.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type { Logger } from '../src/platform/types.js'
import { auditSingleRecipient } from './fixtures/emailAudits.js'

// From 09-03 the verified path builds an EmailContext, which costs one audit
// call. These tests are about auth, validation and wiring — never about
// Zendesk — so the client is injected and no test in this file touches the
// network. Omitting it would make the happy-path cases depend on DNS.
const zendeskFactory = () => ({
  getTicketAudits: async () => [auditSingleRecipient],
  getUsersMany: async () => [],
}) as unknown as ZendeskClient

// SYNTHETIC, TEST-ONLY credentials — never real secrets, and different per
// account so a cross-account signature test cannot pass by accident.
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

function makeStore(): EmailAccountStore {
  return new EmailAccountStore([
    account('acct-a', 'sub-a', TOKEN_A, SECRET_A),
    account('acct-b', 'sub-b', TOKEN_B, SECRET_B),
  ])
}

function sign(rawBody: string, timestamp: string, secret: string): string {
  return createHmac('sha256', secret).update(timestamp + rawBody).digest('base64')
}

function makeRequest(
  payload: Record<string, unknown>,
  opts: { secret?: string; timestamp?: string; signature?: string; extraHeaders?: Record<string, string> } = {}
): BaseRequest {
  const rawBody = JSON.stringify(payload)
  const timestamp = opts.timestamp ?? new Date().toISOString()
  const signature = opts.signature ?? sign(rawBody, timestamp, opts.secret ?? SECRET_A)
  return {
    body: payload,
    rawBody,
    headers: {
      [SIGNATURE_HEADER]: signature,
      [SIGNATURE_TIMESTAMP_HEADER]: timestamp,
      ...opts.extraHeaders,
    },
  }
}

function collectingLogger(): Logger & { entries: { level: string; msg: string; data?: Record<string, unknown> }[] } {
  const entries: { level: string; msg: string; data?: Record<string, unknown> }[] = []
  return {
    entries,
    debug: (msg, data) => { entries.push({ level: 'debug', msg, data }) },
    info: (msg, data) => { entries.push({ level: 'info', msg, data }) },
    warn: (msg, data) => { entries.push({ level: 'warn', msg, data }) },
    error: (msg, data) => { entries.push({ level: 'error', msg, data }) },
  }
}

describe('handleEmailEvent — happy path', () => {
  it('returns 200 with an empty inspector-result array for a signed, fresh request', async () => {
    const store = makeStore()
    const req = makeRequest({ account: 'acct-a', ticket_id: 4321 })
    const res = await handleEmailEvent(req, { store, zendeskFactory })
    expect(res).toEqual({ status: 200, body: { ok: true, results: [] } })
  })

  it('accepts a numeric-string ticket_id', async () => {
    const res = await handleEmailEvent(
      makeRequest({ account: 'acct-a', ticket_id: '4321' }),
      { store: makeStore(), zendeskFactory }
    )
    expect(res.status).toBe(200)
  })

  it('resolves the second account against its own secret', async () => {
    const res = await handleEmailEvent(
      makeRequest({ account: 'acct-b', ticket_id: 1 }, { secret: SECRET_B }),
      { store: makeStore(), zendeskFactory }
    )
    expect(res.status).toBe(200)
  })
})

describe('handleEmailEvent — one neutral 401 for every auth failure (T-09-06)', () => {
  it('answers unknown account, bad signature, stale timestamp and missing selector identically', async () => {
    const store = makeStore()
    const staleTimestamp = new Date(Date.now() - 10 * 60 * 1000).toISOString()

    const unknownAccount = await handleEmailEvent(
      makeRequest({ account: 'acct-does-not-exist', ticket_id: 1 }), { store })
    const badSignature = await handleEmailEvent(
      makeRequest({ account: 'acct-a', ticket_id: 1 }, { signature: 'not-a-valid-signature' }), { store })
    const stale = await handleEmailEvent(
      makeRequest({ account: 'acct-a', ticket_id: 1 }, { timestamp: staleTimestamp }), { store })
    const noSelector = await handleEmailEvent(
      makeRequest({ ticket_id: 1 }), { store })

    for (const res of [unknownAccount, badSignature, stale, noSelector]) {
      expect(res.status).toBe(401)
      expect(res.body).toEqual({ error: 'Unauthorized' })
    }
    expect(unknownAccount).toEqual(badSignature)
    expect(badSignature).toEqual(stale)
    expect(stale).toEqual(noSelector)
  })

  it('rejects an unsigned request', async () => {
    const rawBody = JSON.stringify({ account: 'acct-a', ticket_id: 1 })
    const res = await handleEmailEvent(
      { body: JSON.parse(rawBody), rawBody, headers: {} },
      { store: makeStore() }
    )
    expect(res).toEqual({ status: 401, body: { error: 'Unauthorized' } })
  })

  it('rejects a non-string account selector without leaking a different shape', async () => {
    for (const selector of [42, null, { key: 'acct-a' }, ['acct-a']]) {
      const res = await handleEmailEvent(
        makeRequest({ account: selector, ticket_id: 1 }), { store: makeStore() })
      expect(res).toEqual({ status: 401, body: { error: 'Unauthorized' } })
    }
  })
})

describe('handleEmailEvent — the selector is the payload, never a header (T-09-05)', () => {
  it('ignores X-Milli-Mala-Account naming a known account when the body names an unknown one', async () => {
    const res = await handleEmailEvent(
      makeRequest({ account: 'acct-nope', ticket_id: 1 }, {
        extraHeaders: { 'x-milli-mala-account': 'acct-a', 'X-Milli-Mala-Account': 'acct-a' },
      }),
      { store: makeStore() }
    )
    expect(res).toEqual({ status: 401, body: { error: 'Unauthorized' } })
  })

  it('ignores x-zendesk-account-id naming a known account', async () => {
    const res = await handleEmailEvent(
      makeRequest({ account: 'acct-nope', ticket_id: 1 }, {
        extraHeaders: { 'x-zendesk-account-id': 'acct-a' },
      }),
      { store: makeStore() }
    )
    expect(res).toEqual({ status: 401, body: { error: 'Unauthorized' } })
  })

  it('ignores a header even when the body carries no selector at all', async () => {
    const res = await handleEmailEvent(
      makeRequest({ ticket_id: 1 }, { extraHeaders: { 'x-milli-mala-account': 'acct-a' } }),
      { store: makeStore() }
    )
    expect(res.status).toBe(401)
  })

  it("does not authenticate account B with a signature made from account A's secret", async () => {
    const res = await handleEmailEvent(
      makeRequest({ account: 'acct-b', ticket_id: 1 }, { secret: SECRET_A }),
      { store: makeStore() }
    )
    expect(res).toEqual({ status: 401, body: { error: 'Unauthorized' } })
  })
})

describe('handleEmailEvent — ticket_id validation', () => {
  const invalid = [undefined, null, 0, -3, 1.5, 'abc', '', {}, []]

  for (const ticketId of invalid) {
    it(`returns 400 for ticket_id ${JSON.stringify(ticketId) ?? 'undefined'}`, async () => {
      const res = await handleEmailEvent(
        makeRequest({ account: 'acct-a', ticket_id: ticketId }),
        { store: makeStore() }
      )
      expect(res.status).toBe(400)
    })
  }

  it('validates ticket_id only after authentication, so an unauthenticated bad ticket_id is still 401', async () => {
    const res = await handleEmailEvent(
      makeRequest({ account: 'acct-nope' }), { store: makeStore() })
    expect(res.status).toBe(401)
  })
})

describe('handleEmailEvent — logging discipline (T-09-10)', () => {
  it('logs the account key only after verification succeeds', async () => {
    const logger = collectingLogger()
    await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 77 }), { store: makeStore(), logger, zendeskFactory })
    const logged = logger.entries.filter(e => e.data?.account === 'acct-a')
    expect(logged.length).toBeGreaterThan(0)
    expect(logged[0].data).toMatchObject({ account: 'acct-a', ticket_id: 77, outcome: 'ok' })
    expect(typeof logged[0].data!.duration_ms).toBe('number')
  })

  it('never logs the rejected selector value', async () => {
    const logger = collectingLogger()
    await handleEmailEvent(makeRequest({ account: 'super-secret-account-name', ticket_id: 1 }), {
      store: makeStore(), logger,
    })
    const serialized = JSON.stringify(logger.entries)
    expect(serialized).not.toContain('super-secret-account-name')
    expect(logger.entries.every(e => e.level === 'warn')).toBe(true)
  })

  it('logs no account-identifying field on a rejection', async () => {
    const logger = collectingLogger()
    await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 1 }, { signature: 'bad' }), {
      store: makeStore(), logger,
    })
    for (const entry of logger.entries) {
      expect(entry.data?.account).toBeUndefined()
    }
  })
})

describe('handleEmailEvent — never an internal-error status', () => {
  it('answers a retryable status when the store throws unexpectedly', async () => {
    const exploding = {
      get: () => { throw new TypeError('store exploded') },
      size: 2,
    } as unknown as EmailAccountStore
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 1 }), { store: exploding })
    expect(res.status).toBe(409)
    expect(res.status).not.toBe(500)
  })

  it('answers 503 with a sane Retry-After when the store throws a Zendesk rate limit', async () => {
    const throttled = {
      get: () => { throw new Error('Zendesk API error: 429 - Too Many Requests') },
      size: 2,
    } as unknown as EmailAccountStore
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 1 }), { store: throttled })
    expect(res.status).toBe(503)
    expect(Number(res.headers!['Retry-After'])).toBeLessThan(60)
  })

  it('never returns 500 for any malformed body shape', async () => {
    const bodies: Record<string, unknown>[] = [
      {},
      { account: { nested: true }, ticket_id: { nested: true } },
      { account: 'acct-a', ticket_id: Number.MAX_SAFE_INTEGER + 10 },
      { account: '  ', ticket_id: null },
    ]
    for (const body of bodies) {
      const res = await handleEmailEvent(makeRequest(body), { store: makeStore() })
      expect(res.status).not.toBe(500)
    }
  })
})

describe('createEmailRoutes', () => {
  it('returns one unresolved POST /v1/email-events route', () => {
    const routes = createEmailRoutes({ store: makeStore() })
    expect(routes).toHaveLength(1)
    expect(routes[0].method).toBe('POST')
    expect(routes[0].path).toBe('/v1/email-events')
    expect(routes[0].resolve).toBe('none')
  })

  it('dispatches through the route handler', async () => {
    // Phase 10 registration churn, and the ONLY line of this file it touches.
    // `createEmailRoutes` always supplies an `addressCache`, so the route table
    // builds the real registry — and the splitter reports `skipped` for this
    // single-recipient fixture, at zero client calls and zero cache loads. The
    // four cases above call `handleEmailEvent` directly with no cache and are
    // still `results: []`. Nothing about auth, validation or wiring changed.
    const routes = createEmailRoutes({ store: makeStore(), zendeskFactory })
    const res = await routes[0].handler(makeRequest({ account: 'acct-a', ticket_id: 9 }))
    expect(res).toEqual({
      status: 200,
      body: { ok: true, results: [{ inspector: 'ticket-split', outcome: 'skipped' }] },
    })
  })

  it('still returns a route for an empty store — the zero-account decision lives in index.ts', () => {
    expect(createEmailRoutes({ store: new EmailAccountStore([]) })).toHaveLength(1)
  })
})

describe('registry composition (mirrors src/index.ts)', () => {
  it('registers no email route when EMAIL_ACCOUNTS is unset, and keeps archive dispatch', () => {
    const store = new EmailAccountStore(loadEmailAccounts({}))
    expect(store.size).toBe(0)
    const registry: AnyRoute[] = [...archiveRoutes]
    expect(findRoute(registry, 'POST', '/v1/email-events')).toBeUndefined()
    for (const path of ['/v1/webhook', '/v1/attachments', '/v1/cases']) {
      expect(findRoute(registry, 'POST', path)).toBeDefined()
    }
  })

  it('registers the email route alongside archive routes when accounts exist', () => {
    const registry: AnyRoute[] = [...archiveRoutes, ...createEmailRoutes({ store: makeStore() })]
    expect(findRoute(registry, 'POST', '/v1/email-events')).toBeDefined()
    for (const path of ['/v1/webhook', '/v1/attachments', '/v1/cases']) {
      expect(findRoute(registry, 'POST', path)).toBeDefined()
    }
  })
})
