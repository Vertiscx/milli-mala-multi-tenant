/**
 * Milli-Mala Service - Node.js Entry Point
 * Standalone HTTP server for non-Cloudflare deployments (Docker, K8s).
 *
 * Routes:
 *   POST /v1/webhook       — Zendesk webhook (ticket close → PDF → archive)
 *   POST /v1/attachments   — Malaskrá attachment forwarding
 *   POST /v1/email-events  — email inspectors (only when EMAIL_ACCOUNTS is set)
 *   GET  /v1/health        — Health check
 *   GET  /v1/audit         — Audit log query (requires AUDIT_SECRET)
 */

import { timingSafeEqual, createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { getConfig } from './platform/config.js'
import { findRoute, type AnyRoute } from './platform/http/routes.js'
import { archiveRoutes } from './services/archive/routes.js'
import { FileTenantStore, resolveTenantConfig, sanitizeAuditParam } from './platform/tenant.js'
import { loadTenants } from './tenants.config.js'
import { EmailAccountStore } from './services/email/accounts.js'
import { createEmailRoutes } from './services/email/routes.js'
import { loadEmailAccounts } from './accounts.config.js'
import { FileAuditStore } from './platform/fileAuditStore.js'
import { createLogger } from './platform/logger.js'
import type { Logger } from './platform/types.js'

export { handleWebhook, verifyWebhookSignature, isTimestampFresh } from './services/archive/webhook.js'
export { handleAttachments } from './services/archive/attachments.js'
export { handleCases } from './services/archive/cases.js'

const logger: Logger = createLogger('main')

const MAX_BODY_SIZE = 1024 * 1024 // 1MB

/**
 * Build the tenant store from `src/tenants.config.ts`. Secrets are read
 * from environment variables; missing variables cause `loadTenants` to
 * throw, which intentionally crashes startup (fail fast).
 */
function loadTenantStore(): FileTenantStore {
  try {
    return new FileTenantStore(loadTenants())
  } catch (err) {
    logger.error('Failed to load tenant config', { error: (err as Error).message })
    throw err
  }
}

/**
 * Build the email account store from `EMAIL_ACCOUNTS` + `EMAIL_<KEY>_*`.
 * A misconfigured account must crash the container at boot, so this rethrows
 * exactly like `loadTenantStore` — an unset `EMAIL_ACCOUNTS` is not a
 * misconfiguration and yields an empty store instead (see `startServer`).
 */
function loadEmailAccountStore(): EmailAccountStore {
  try {
    return new EmailAccountStore(loadEmailAccounts())
  } catch (err) {
    logger.error('Failed to load email account config', { error: (err as Error).message })
    throw err
  }
}

function getRequestBody(req: IncomingMessage, maxSize: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = ''
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxSize) {
        req.destroy()
        reject(new Error('Request body too large'))
        return
      }
      body += chunk
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders })
  res.end(JSON.stringify(data))
}

function handleHealth(_req: IncomingMessage, res: ServerResponse): void {
  sendJson(res, 200, { status: 'ok', service: 'milli-mala', version: '2.0.0', timestamp: new Date().toISOString() })
}

async function dispatchServiceRoute(
  req: IncomingMessage,
  res: ServerResponse,
  route: AnyRoute,
  tenantStore: FileTenantStore,
  auditStore: FileAuditStore
): Promise<void> {
  try {
    const rawBody = await getRequestBody(req, MAX_BODY_SIZE)
    let body: Record<string, unknown>
    try {
      body = JSON.parse(rawBody) as Record<string, unknown>
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' })
    }
    const headers = req.headers as Record<string, string>

    // Routes that resolve their own account context (e.g. the email service,
    // which is keyed on the Zendesk subdomain, not brand_id) skip tenant
    // resolution entirely and never receive a tenantConfig.
    if (route.resolve === 'none') {
      const unresolved = await route.handler({ body, rawBody, headers, auditStore })
      return sendJson(res, unresolved.status, unresolved.body, unresolved.headers)
    }

    const brandId = body.brand_id != null ? String(body.brand_id) : undefined
    if (!brandId) return sendJson(res, 400, { error: 'Missing brand_id' })

    const tenantConfig = await resolveTenantConfig(brandId, tenantStore)
    if (!tenantConfig) return sendJson(res, 400, { error: 'Invalid request' })

    const result = await route.handler({ body, rawBody, headers, tenantConfig, auditStore })
    sendJson(res, result.status, result.body, result.headers)
  } catch (error) {
    logger.error('HTTP handler error', { error: (error as Error).message })
    sendJson(res, 500, { error: 'Internal server error' })
  }
}

async function handleAuditHttp(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  auditStore: FileAuditStore,
  auditSecret: string
): Promise<void> {
  const authHeader = req.headers['authorization'] as string | undefined
  const expectedAuth = `Bearer ${auditSecret}`
  let authValid = false
  if (authHeader) {
    const a = createHash('sha256').update(authHeader).digest()
    const b = createHash('sha256').update(expectedAuth).digest()
    authValid = timingSafeEqual(a, b)
  }
  if (!auditSecret || !authValid) {
    return sendJson(res, 401, { error: 'Unauthorized' })
  }

  const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10), 100)
  const brandId = sanitizeAuditParam(url.searchParams.get('brand_id'))
  const ticketId = sanitizeAuditParam(url.searchParams.get('ticket_id'))

  let prefix = 'audit:'
  if (brandId && ticketId) {
    prefix = `ticket:${brandId}:${ticketId}:`
  } else if (brandId) {
    prefix = `audit:${brandId}:`
  }

  const keys = await auditStore.list({ prefix, limit })
  const entries = await Promise.all(
    keys.keys.map(async (key) => {
      const value = await auditStore.get(key.name, 'json')
      return value
    })
  )
  sendJson(res, 200, { count: entries.length, entries })
}

function startServer(): void {
  const config = getConfig()
  const port = config.service.port
  const tenantStore = loadTenantStore()
  const emailAccountStore = loadEmailAccountStore()
  const auditStore = new FileAuditStore(process.env.AUDIT_DIR || './audit-data')

  // Two halves of one rule. First half — a deployment affordance: with no
  // EMAIL_ACCOUNTS configured the email service is simply not deployed on this
  // container, so the route is not registered at all and /v1/email-events 404s.
  // That lets this code ship before DevOps provisions the email variables.
  // Second half — strictness is NOT weakened: the moment EMAIL_ACCOUNTS names a
  // key, every validation in the registry applies and any failure has already
  // crashed the boot above.
  let registry: AnyRoute[]
  if (emailAccountStore.size === 0) {
    logger.warn('EMAIL_ACCOUNTS is not set — email service not registered on this container')
    registry = [...archiveRoutes]
  } else {
    registry = [...archiveRoutes, ...createEmailRoutes({ store: emailAccountStore })]
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, `http://localhost:${port}`)

    if (url.pathname === '/v1/health' && req.method === 'GET') return handleHealth(req, res)
    if (url.pathname === '/v1/audit' && req.method === 'GET') return handleAuditHttp(req, res, url, auditStore, config.auditSecret)

    const route = req.method === 'POST' ? findRoute(registry, req.method, url.pathname) : undefined
    if (route) return dispatchServiceRoute(req, res, route, tenantStore, auditStore)

    sendJson(res, 404, { error: 'Not found' })
  })

  server.listen(port, () => logger.info('Server started', { port }))
}

const isCloudFunction = process.env.K_SERVICE !== undefined || process.env.FUNCTION_TARGET !== undefined
if (!isCloudFunction) startServer()
