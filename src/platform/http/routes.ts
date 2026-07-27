import type { TenantConfig, AuditStore, HandlerResult } from '../types.js'

/**
 * What every route handler receives regardless of tenant resolution.
 */
export interface BaseRequest {
  body: Record<string, unknown>
  rawBody: string
  headers: Record<string, string>
  auditStore?: AuditStore
}

/**
 * A tenant-resolved request. Name kept so every archive import is unchanged.
 * `tenantConfig` stays required — widening it to optional would spray
 * non-null assertions across every archive handler and pipeline stage.
 */
export type GatewayRequest = BaseRequest & { tenantConfig: TenantConfig }

export interface ServiceRoute {
  method: 'POST'            // GET routes (health, audit) stay owned by the platform
  path: string               // exact match, e.g. '/v1/webhook'
  resolve?: 'tenant'         // default — the platform resolves brand_id → TenantConfig
  handler: (req: GatewayRequest) => Promise<HandlerResult>
}

/**
 * A route that opts out of tenant resolution: the platform performs no
 * brand_id lookup and passes no tenantConfig, so such a handler structurally
 * cannot reach tenant credentials. This bypasses resolution only — never
 * authentication, which the handler still owns.
 */
export interface UnresolvedRoute {
  method: 'POST'
  path: string
  resolve: 'none'
  handler: (req: BaseRequest) => Promise<HandlerResult>
}

export type AnyRoute = ServiceRoute | UnresolvedRoute

export function findRoute<T extends { method: string; path: string }>(
  routes: T[],
  method: string,
  path: string
): T | undefined {
  return routes.find(r => r.method === method && r.path === path)
}
