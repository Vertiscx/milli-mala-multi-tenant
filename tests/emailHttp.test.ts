/**
 * Wire-level proof for POST /v1/email-events (EMAIL_ACCOUNTS configured).
 *
 * Two things handler-level tests structurally cannot prove:
 *   1. `HandlerResult.headers` survives `dispatchServiceRoute` + `sendJson`, so
 *      a rate-limited outcome really reaches Zendesk as 503 + Retry-After.
 *   2. The `resolve: 'none'` route reaches the handler without any tenant
 *      resolution, over the real Node HTTP adapter.
 *
 * ESM caches modules and `src/index.js` starts the server at module scope, so
 * one file cannot boot it twice — the EMAIL_ACCOUNTS-unset case lives in
 * `tests/emailHttp.noaccounts.test.ts`.
 *
 * NEW FILE ONLY — `tests/integration.runtime-parity.test.ts`, whose harness
 * this models, is not touched.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { request as httpRequest, type Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { createHmac } from 'node:crypto'

// node:http is ESM (non-configurable namespace), so the module is mocked with
// a factory wrapping the REAL createServer — the server, its request handler
// and the whole src/index.ts adapter stay genuine production code.
const capturedServers: Server[] = []
vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>()
  return {
    ...actual,
    default: actual,
    createServer: (...args: unknown[]) => {
      // @ts-expect-error forward to real impl
      const s = actual.createServer(...args)
      capturedServers.push(s)
      return s
    },
  }
})

// ─── Env, set BEFORE importing src/index.js ─────────────────────────────────
const ONESYS_BASE = 'https://api.onesystems.test'
const GOPRO_BASE = 'https://api.gopro.test'
const MALASKRA_KEY = 'test-malaskra-key-shared-0123456789ab'

// SYNTHETIC, TEST-ONLY email-account secrets — unique per account, since the
// registry rejects a shared token, secret or subdomain at boot.
const A_SECRET = 'sA7kX2mNpQ4vR6jL8cY1bT3fH5gD0eWq'
const A_TOKEN = 'aT9xR4mK7nQ2vL5jW8pY6cB3fH1gD0eZ'

const ENV: Record<string, string> = {
  KERFISSTJORN_ZENDESK_SUBDOMAIN: 'kerfis',
  KERFISSTJORN_ZENDESK_EMAIL: 'k@example.com',
  KERFISSTJORN_ZENDESK_API_TOKEN: 'kerfis-zendesk-api-token-0123456789ab',
  KERFISSTJORN_ZENDESK_WEBHOOK_SECRET: 'kerfis-zendesk-webhook-secret-0123456789',
  KERFISSTJORN_ONESYSTEMS_BASE_URL: ONESYS_BASE,
  KERFISSTJORN_ONESYSTEMS_APP_KEY: 'kerfis-onesystems-app-key-0123456789ab',
  KERFISSTJORN_MALASKRA_API_KEY: MALASKRA_KEY,
  VINNUEFTIRLIT_ZENDESK_SUBDOMAIN: 'vinnu',
  VINNUEFTIRLIT_ZENDESK_EMAIL: 'v@example.com',
  VINNUEFTIRLIT_ZENDESK_API_TOKEN: 'vinnu-zendesk-api-token-0123456789abcd',
  VINNUEFTIRLIT_ZENDESK_WEBHOOK_SECRET: 'vinnu-zendesk-webhook-secret-0123456789',
  VINNUEFTIRLIT_GOPRO_BASE_URL: GOPRO_BASE,
  VINNUEFTIRLIT_GOPRO_USERNAME: 'vuser',
  VINNUEFTIRLIT_GOPRO_PASSWORD: 'vinnu-gopro-password-0123456789',
  VINNUEFTIRLIT_MALASKRA_API_KEY: MALASKRA_KEY,
  SAMGONGUSTOFA_ZENDESK_SUBDOMAIN: 'samgongu',
  SAMGONGUSTOFA_ZENDESK_EMAIL: 's@example.com',
  SAMGONGUSTOFA_ZENDESK_API_TOKEN: 'samg-zendesk-api-token-0123456789abcd',
  SAMGONGUSTOFA_ZENDESK_WEBHOOK_SECRET: 'samg-zendesk-webhook-secret-0123456789',
  SAMGONGUSTOFA_ONESYSTEMS_BASE_URL: ONESYS_BASE,
  SAMGONGUSTOFA_ONESYSTEMS_APP_KEY: 'samg-onesystems-app-key-0123456789abcd',
  SAMGONGUSTOFA_MALASKRA_API_KEY: MALASKRA_KEY,
  TRYGGINGASTOFNUN_ZENDESK_SUBDOMAIN: 'trygg',
  TRYGGINGASTOFNUN_ZENDESK_EMAIL: 't@example.com',
  TRYGGINGASTOFNUN_ZENDESK_API_TOKEN: 'trygg-zendesk-api-token-0123456789ab',
  TRYGGINGASTOFNUN_ZENDESK_WEBHOOK_SECRET: 'trygg-zendesk-webhook-secret-012345678',
  TRYGGINGASTOFNUN_ONESYSTEMS_BASE_URL: ONESYS_BASE,
  TRYGGINGASTOFNUN_ONESYSTEMS_APP_KEY: 'trygg-onesystems-app-key-0123456789ab',
  TRYGGINGASTOFNUN_MALASKRA_API_KEY: MALASKRA_KEY,
  TRYGGINGASTOFNUN_INTERNAL_ZENDESK_SUBDOMAIN: 'trygg',
  TRYGGINGASTOFNUN_INTERNAL_ZENDESK_EMAIL: 't@example.com',
  TRYGGINGASTOFNUN_INTERNAL_ZENDESK_API_TOKEN: 'tryggint-zendesk-api-token-0123456789',
  TRYGGINGASTOFNUN_INTERNAL_ZENDESK_WEBHOOK_SECRET: 'tryggint-zendesk-webhook-secret-01234',
  TRYGGINGASTOFNUN_INTERNAL_ONESYSTEMS_BASE_URL: ONESYS_BASE,
  TRYGGINGASTOFNUN_INTERNAL_ONESYSTEMS_APP_KEY: 'tryggint-onesystems-app-key-012345678',
  TRYGGINGASTOFNUN_INTERNAL_MALASKRA_API_KEY: MALASKRA_KEY,
  HMS_ZENDESK_SUBDOMAIN: 'digitaliceland',
  HMS_ZENDESK_EMAIL: 'h@example.com',
  HMS_ZENDESK_API_TOKEN: 'hms-zendesk-api-token-0123456789abcd',
  HMS_ZENDESK_WEBHOOK_SECRET: 'hms-zendesk-webhook-secret-0123456789',
  HMS_ONESYSTEMS_BASE_URL: ONESYS_BASE,
  HMS_ONESYSTEMS_APP_KEY: 'hms-onesystems-app-key-0123456789abcd',
  HMS_MALASKRA_API_KEY: MALASKRA_KEY,
  // Three email accounts — keys are operator-chosen and appear nowhere in src.
  EMAIL_ACCOUNTS: 'acct-a,acct-b,acct-c',
  EMAIL_ACCT_A_ZENDESK_SUBDOMAIN: 'wire-a',
  EMAIL_ACCT_A_ZENDESK_EMAIL: 'agent-a@example.test',
  EMAIL_ACCT_A_ZENDESK_API_TOKEN: A_TOKEN,
  EMAIL_ACCT_A_ZENDESK_WEBHOOK_SECRET: A_SECRET,
  EMAIL_ACCT_B_ZENDESK_SUBDOMAIN: 'wire-b',
  EMAIL_ACCT_B_ZENDESK_EMAIL: 'agent-b@example.test',
  EMAIL_ACCT_B_ZENDESK_API_TOKEN: 'bT3xR8mK5nQ9vL2jW7pY4cB6fH0gD1eY',
  EMAIL_ACCT_B_ZENDESK_WEBHOOK_SECRET: 'sB4kX6mN1pQ8vR3jL9cY2bT7fH5gD0eX',
  EMAIL_ACCT_C_ZENDESK_SUBDOMAIN: 'wire-c',
  EMAIL_ACCT_C_ZENDESK_EMAIL: 'agent-c@example.test',
  EMAIL_ACCT_C_ZENDESK_API_TOKEN: 'cT5xR2mK9nQ4vL7jW1pY8cB0fH6gD3eW',
  EMAIL_ACCT_C_ZENDESK_WEBHOOK_SECRET: 'sC9kX3mN7pQ2vR5jL1cY8bT4fH6gD0eV',
}

const savedEnv: Record<string, string | undefined> = {}
for (const [k, v] of Object.entries(ENV)) {
  savedEnv[k] = process.env[k]
  process.env[k] = v
}
const savedPort = process.env.PORT
const savedAuditDir = process.env.AUDIT_DIR
process.env.AUDIT_DIR = `/tmp/mm-emailhttp-audit-${process.pid}`
process.env.PORT = '0'

// ─── fetch stub: Zendesk hostnames only, everything else passes through ─────
// The test itself fetches the ephemeral loopback port, so a stub that
// swallowed every host would deadlock the request it is meant to observe.
const realFetch = global.fetch
let zendeskStatus = 429
let zendeskCalls = 0
global.fetch = (async (input: unknown, init?: unknown) => {
  const url = typeof input === 'string' ? input : String((input as { url?: string }).url ?? input)
  if (url.includes('.zendesk.com')) {
    zendeskCalls += 1
    if (zendeskStatus === 200) {
      return new Response(JSON.stringify({ audits: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response('Too Many Requests', { status: zendeskStatus })
  }
  return realFetch(input as RequestInfo, init as RequestInit)
}) as typeof fetch

let server: Server
let port: number

type Resp = { status: number; body: unknown; headers: Record<string, string | string[] | undefined> }

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
      },
      (res) => {
        let data = ''
        res.on('data', (c) => (data += c))
        res.on('end', () => resolve({
          status: res.statusCode!,
          body: data ? JSON.parse(data) : null,
          headers: res.headers as Record<string, string | string[] | undefined>,
        }))
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
}

function signedHeaders(body: unknown, secret: string): Record<string, string> {
  const rawBody = JSON.stringify(body)
  const timestamp = new Date().toISOString()
  return {
    'x-zendesk-webhook-signature': createHmac('sha256', secret).update(timestamp + rawBody).digest('base64'),
    'x-zendesk-webhook-signature-timestamp': timestamp,
  }
}

beforeAll(async () => {
  await import('../src/index.js')
  server = capturedServers[capturedServers.length - 1]
  if (!server) throw new Error('index.ts did not create an http server')
  await new Promise<void>((res) => {
    if (server.listening) return res()
    server.once('listening', () => res())
  })
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  if (server) await new Promise<void>((res) => server.close(() => res()))
  global.fetch = realFetch
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  if (savedPort === undefined) delete process.env.PORT
  else process.env.PORT = savedPort
  if (savedAuditDir === undefined) delete process.env.AUDIT_DIR
  else process.env.AUDIT_DIR = savedAuditDir
})

describe('POST /v1/email-events over real HTTP — Retry-After survives the platform', () => {
  it('answers 503 with a Retry-After header under 60 when the audit fetch is throttled', async () => {
    zendeskStatus = 429
    const body = { account: 'acct-a', ticket_id: 171 }
    const res = await post('/v1/email-events', body, signedHeaders(body, A_SECRET))

    expect(res.status).toBe(503)
    const retryAfter = Number(res.headers['retry-after'])
    expect(Number.isFinite(retryAfter)).toBe(true)
    expect(retryAfter).toBeGreaterThanOrEqual(1)
    expect(retryAfter).toBeLessThan(60)
    expect(res.body).toMatchObject({ ok: false, outcome: 'rate_limited' })
    expect(zendeskCalls).toBeGreaterThan(0)
  })

  it('answers 409 audit_not_ready with no Retry-After when the audit is simply not there yet', async () => {
    zendeskStatus = 200
    const body = { account: 'acct-b', ticket_id: 172 }
    const res = await post('/v1/email-events', body, signedHeaders(body, ENV.EMAIL_ACCT_B_ZENDESK_WEBHOOK_SECRET))

    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ ok: false, outcome: 'audit_not_ready' })
    expect(res.headers['retry-after']).toBeUndefined()
  })

  it('answers the neutral 401 for an unknown account and for a bad signature', async () => {
    const unknownBody = { account: 'acct-does-not-exist', ticket_id: 1 }
    const unknown = await post('/v1/email-events', unknownBody, signedHeaders(unknownBody, A_SECRET))
    const badSig = await post('/v1/email-events', { account: 'acct-a', ticket_id: 1 }, {
      'x-zendesk-webhook-signature': 'nope',
      'x-zendesk-webhook-signature-timestamp': new Date().toISOString(),
    })
    for (const res of [unknown, badSig]) {
      expect(res.status).toBe(401)
      expect(res.body).toEqual({ error: 'Unauthorized' })
    }
  })

  it('needs no brand_id — the route resolves no tenant', async () => {
    zendeskStatus = 200
    const body = { account: 'acct-c', ticket_id: 9 }
    const res = await post('/v1/email-events', body, signedHeaders(body, ENV.EMAIL_ACCT_C_ZENDESK_WEBHOOK_SECRET))
    expect(res.status).not.toBe(400)
    expect(res.status).toBe(409)
  })

  it('never answers 500 over the wire, whatever the upstream does', async () => {
    for (const status of [429, 500, 200]) {
      zendeskStatus = status
      const body = { account: 'acct-a', ticket_id: 5 }
      const res = await post('/v1/email-events', body, signedHeaders(body, A_SECRET))
      expect(res.status).not.toBe(500)
    }
  })
})
