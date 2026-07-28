/**
 * Wire-level proof for the EMAIL_ACCOUNTS-UNSET deployment.
 *
 * A container with no email variables must not expose the endpoint at all —
 * `/v1/email-events` 404s — while the archive routes keep dispatching exactly
 * as before. This is the deployment affordance that lets the email service
 * ship before DevOps provisions its secrets.
 *
 * This lives in its own file because `src/index.js` starts the server at
 * module scope and ESM caches modules: the EMAIL_ACCOUNTS-set case in
 * `tests/emailHttp.test.ts` cannot be re-booted with different env in the same
 * module graph.
 */

import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest'
import { request as httpRequest, type Server } from 'node:http'
import { AddressInfo } from 'node:net'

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

const ONESYS_BASE = 'https://api.onesystems.test'
const GOPRO_BASE = 'https://api.gopro.test'
const MALASKRA_KEY = 'test-malaskra-key-shared-0123456789ab'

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
}

const savedEnv: Record<string, string | undefined> = {}
for (const [k, v] of Object.entries(ENV)) {
  savedEnv[k] = process.env[k]
  process.env[k] = v
}
// The whole point of this file: no email variables at all.
const savedEmailAccounts = process.env.EMAIL_ACCOUNTS
delete process.env.EMAIL_ACCOUNTS
const savedPort = process.env.PORT
const savedAuditDir = process.env.AUDIT_DIR
process.env.AUDIT_DIR = `/tmp/mm-emailhttp-noacct-audit-${process.pid}`
process.env.PORT = '0'

let server: Server
let port: number

type Resp = { status: number; body: unknown }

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
        res.on('end', () => resolve({ status: res.statusCode!, body: data ? JSON.parse(data) : null }))
      }
    )
    req.on('error', reject)
    req.write(payload)
    req.end()
  })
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
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  if (savedEmailAccounts !== undefined) process.env.EMAIL_ACCOUNTS = savedEmailAccounts
  if (savedPort === undefined) delete process.env.PORT
  else process.env.PORT = savedPort
  if (savedAuditDir === undefined) delete process.env.AUDIT_DIR
  else process.env.AUDIT_DIR = savedAuditDir
})

describe('EMAIL_ACCOUNTS unset — the email service is simply not deployed', () => {
  it('404s POST /v1/email-events', async () => {
    const res = await post('/v1/email-events', { account: 'acct-a', ticket_id: 1 })
    expect(res.status).toBe(404)
    expect(res.body).toEqual({ error: 'Not found' })
  })

  it('still dispatches the archive routes', async () => {
    // Reaching the archive handler's own auth check (401), not the router's
    // 404, is what proves dispatch is unaffected.
    for (const path of ['/v1/cases', '/v1/attachments', '/v1/webhook']) {
      const res = await post(path, { ticket_id: 123, brand_id: '30220057411090' })
      expect(res.status, `${path} must not 404`).not.toBe(404)
    }
  })
})
