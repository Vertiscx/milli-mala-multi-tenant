import { describe, it, expect } from 'vitest'
import { findRoute } from '../src/platform/http/routes.js'
import type { BaseRequest, GatewayRequest, ServiceRoute, UnresolvedRoute, AnyRoute } from '../src/platform/http/routes.js'
import { archiveRoutes } from '../src/services/archive/routes.js'
import type { AuditStore, TenantConfig } from '../src/platform/types.js'

const noopAuditStore: AuditStore = {
  put: async () => undefined,
  get: async () => undefined,
  list: async () => ({ keys: [] })
}

function makeTenantConfig(): TenantConfig {
  return {
    brand_id: '360001234567',
    name: 'Test Tenant',
    zendesk: {
      subdomain: 'test',
      email: 'test@example.com',
      apiToken: 'aaT5kX9mR2vL7nQ8pW3jY6cB4fH1gD0e',
      webhookSecret: 'wS7xK2mN9pQ4vR6jL8cY1bT3fH5gA0eD'
    },
    services: {}
  }
}

describe('findRoute generics', () => {
  it('still finds archive routes by method and path', () => {
    const found = findRoute(archiveRoutes, 'POST', '/v1/webhook')
    expect(found).toBeDefined()
    expect(found!.path).toBe('/v1/webhook')
  })

  it('still returns undefined for an unknown path', () => {
    expect(findRoute(archiveRoutes, 'POST', '/v1/nope')).toBeUndefined()
  })

  it('narrows to ServiceRoute when called with a ServiceRoute[] (worker.ts compiles unchanged)', () => {
    const routes: ServiceRoute[] = [
      { method: 'POST', path: '/v1/x', handler: async (_req: GatewayRequest) => ({ status: 200, body: {} }) }
    ]
    const found: ServiceRoute | undefined = findRoute(routes, 'POST', '/v1/x')
    expect(found).toBe(routes[0])
  })

  it('narrows to UnresolvedRoute when called with an UnresolvedRoute[]', () => {
    const routes: UnresolvedRoute[] = [
      { method: 'POST', path: '/v1/y', resolve: 'none', handler: async (_req: BaseRequest) => ({ status: 200, body: {} }) }
    ]
    const found: UnresolvedRoute | undefined = findRoute(routes, 'POST', '/v1/y')
    expect(found!.resolve).toBe('none')
  })

  it('excludes /v1/email-events from the archive registry the CF Worker dispatches on', () => {
    // src/worker.ts routes exclusively via findRoute(archiveRoutes, ...), so an
    // undefined lookup here IS the Worker's 404 for the email route.
    expect(findRoute(archiveRoutes, 'POST', '/v1/email-events')).toBeUndefined()
  })
})

describe('route resolution discriminator', () => {
  it('gives a resolve: "none" handler body, rawBody, headers and auditStore — and no tenantConfig', async () => {
    let seen: BaseRequest | undefined
    const route: UnresolvedRoute = {
      method: 'POST',
      path: '/v1/email-events',
      resolve: 'none',
      handler: async (req) => {
        seen = req
        return { status: 202, body: { ok: true } }
      }
    }

    const result = await route.handler({
      body: { ticket_id: 1 },
      rawBody: '{"ticket_id":1}',
      headers: { 'x-test': '1' },
      auditStore: noopAuditStore
    })

    expect(result).toEqual({ status: 202, body: { ok: true } })
    expect(seen!.body).toEqual({ ticket_id: 1 })
    expect(seen!.rawBody).toBe('{"ticket_id":1}')
    expect(seen!.headers).toEqual({ 'x-test': '1' })
    expect(seen!.auditStore).toBe(noopAuditStore)
    expect((seen as Record<string, unknown>).tenantConfig).toBeUndefined()
  })

  it('leaves archive routes on the tenant path — no resolve field means tenant resolution', () => {
    for (const route of archiveRoutes) {
      expect(route.resolve).toBeUndefined()
    }
  })

  it('accepts a tenant route whose handler reads tenantConfig', async () => {
    const route: ServiceRoute = {
      method: 'POST',
      path: '/v1/tenanted',
      resolve: 'tenant',
      handler: async (req: GatewayRequest) => ({ status: 200, body: { brand: req.tenantConfig.brand_id } })
    }
    const result = await route.handler({
      body: {}, rawBody: '{}', headers: {}, tenantConfig: makeTenantConfig()
    })
    expect(result.body).toEqual({ brand: '360001234567' })
  })

  it('an AnyRoute list can hold both kinds and be discriminated on resolve', () => {
    const routes: AnyRoute[] = [
      { method: 'POST', path: '/v1/a', handler: async () => ({ status: 200, body: {} }) },
      { method: 'POST', path: '/v1/b', resolve: 'none', handler: async () => ({ status: 200, body: {} }) }
    ]
    expect(routes.filter(r => r.resolve === 'none').map(r => r.path)).toEqual(['/v1/b'])
  })
})
