/**
 * The inspector seam and the completed handler outcome path.
 *
 * Sequencing, per-inspector error isolation and the full 200/400/401/409/503
 * matrix — with 500 structurally unreachable.
 */

import { describe, it, expect, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  EMAIL_INSPECTORS,
  buildInspectors,
  runInspectors,
  type Inspector,
} from '../src/services/email/inspectors/index.js'
import { SupportAddressCache } from '../src/services/email/addressCache.js'
import { handleEmailEvent } from '../src/services/email/handler.js'
import { createEmailRoutes } from '../src/services/email/routes.js'
import { EmailAccountStore } from '../src/services/email/accounts.js'
import {
  SIGNATURE_HEADER,
  SIGNATURE_TIMESTAMP_HEADER,
} from '../src/platform/webhookAuth.js'
import type { BaseRequest } from '../src/platform/http/routes.js'
import type { ZendeskClient } from '../src/platform/zendesk.js'
import type { Logger, ZendeskAudit } from '../src/platform/types.js'
import type { EmailAccountConfig, EmailContext, InspectorResult } from '../src/services/email/types.js'
import {
  auditMultiRecipient,
  auditNoEmailSource,
  auditSingleRecipient,
} from './fixtures/emailAudits.js'

// SYNTHETIC, TEST-ONLY credentials.
const SECRET_A = 'sA7kX2mNpQ4vR6jL8cY1bT3fH5gD0eWq'
const TOKEN_A = 'aT9xR4mK7nQ2vL5jW8pY6cB3fH1gD0eZ'

const ACCOUNT: EmailAccountConfig = {
  key: 'acct-a',
  name: 'Account A',
  auth: { type: 'api_token' },
  zendesk: { subdomain: 'sub-a', email: 'agent@example.test', apiToken: TOKEN_A, webhookSecret: SECRET_A },
}

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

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

function context(overrides: Partial<EmailContext> = {}): EmailContext {
  return {
    account: ACCOUNT,
    ticketId: 171,
    createAudit: auditMultiRecipient,
    sender: 'borgari@borgari.test',
    viaToAddress: null,
    originalRecipients: [],
    otherRecipients: [],
    ccStrings: [],
    ccUserIds: [],
    zendesk: {} as ZendeskClient,
    logger: silentLogger,
    startedAt: Date.now(),
    ...overrides,
  }
}

function inspector(name: string, impl: Partial<Inspector> = {}): Inspector {
  return {
    name,
    applies: () => true,
    run: async () => ({ inspector: name, outcome: 'completed' }) as InspectorResult,
    ...impl,
  }
}

// ─── runInspectors ──────────────────────────────────────────────────────────

describe('runInspectors — ordered, sequential dispatch (SKEL-05)', () => {
  it('calls inspectors in registry order', async () => {
    const calls: string[] = []
    const results = await runInspectors(context(), [
      inspector('first', { run: async () => { calls.push('first'); return { inspector: 'first', outcome: 'completed' } } }),
      inspector('second', { run: async () => { calls.push('second'); return { inspector: 'second', outcome: 'no_action' } } }),
    ])
    expect(calls).toEqual(['first', 'second'])
    expect(results.map(r => r.inspector)).toEqual(['first', 'second'])
  })

  it('waits for a slow inspector before starting the next one', async () => {
    const events: string[] = []
    await runInspectors(context(), [
      inspector('slow', {
        run: async () => {
          events.push('slow:start')
          await new Promise(resolve => setTimeout(resolve, 20))
          events.push('slow:end')
          return { inspector: 'slow', outcome: 'completed' }
        },
      }),
      inspector('fast', {
        run: async () => { events.push('fast:start'); return { inspector: 'fast', outcome: 'completed' } },
      }),
    ])
    expect(events).toEqual(['slow:start', 'slow:end', 'fast:start'])
  })

  it('records a non-applying inspector as skipped without calling run', async () => {
    const run = vi.fn()
    const results = await runInspectors(context(), [
      inspector('nope', { applies: () => false, run: run as unknown as Inspector['run'] }),
    ])
    expect(results).toEqual([{ inspector: 'nope', outcome: 'skipped' }])
    expect(run).not.toHaveBeenCalled()
  })

  it('passes the context to both applies and run', async () => {
    const ctx = context({ ticketId: 4242 })
    const seen: number[] = []
    await runInspectors(ctx, [
      inspector('sees', {
        applies: (c) => { seen.push(c.ticketId); return true },
        run: async (c) => { seen.push(c.ticketId); return { inspector: 'sees', outcome: 'completed' } },
      }),
    ])
    expect(seen).toEqual([4242, 4242])
  })

  it('returns an empty array for an empty registry', async () => {
    expect(await runInspectors(context(), [])).toEqual([])
  })

  it('registers the ticket splitter as inspector #1, and ORDER is part of the contract', () => {
    // The registry holds FACTORIES: the splitter needs a per-account address
    // cache, and a module-level inspector object would have to reach for a
    // module-level one (T-09-13).
    expect(EMAIL_INSPECTORS).toHaveLength(1)
    expect(typeof EMAIL_INSPECTORS[0]).toBe('function')

    const stubCache = new SupportAddressCache(async () => [])
    const built = EMAIL_INSPECTORS.map(factory => factory({ addressCache: stubCache }))
    expect(built.map(i => i.name)).toEqual(['ticket-split'])

    // buildInspectors is that same mapping, and preserves registry order.
    expect(buildInspectors({ addressCache: stubCache }).map(i => i.name)).toEqual(['ticket-split'])
  })

  it('buildInspectors passes the deps straight to each factory, in order', () => {
    const stubCache = new SupportAddressCache(async () => [])
    const seen: string[] = []
    const factory = (name: string) => (deps: { addressCache: SupportAddressCache }): Inspector => {
      expect(deps.addressCache).toBe(stubCache)
      seen.push(name)
      return inspector(name)
    }
    const built = buildInspectors({ addressCache: stubCache }, [factory('one'), factory('two')])
    expect(seen).toEqual(['one', 'two'])
    expect(built.map(i => i.name)).toEqual(['one', 'two'])
  })
})

describe('runInspectors — one failure cannot abort the run (T-09-16)', () => {
  it('catches a throwing inspector, records it resumable, and still runs the next', async () => {
    const results = await runInspectors(context(), [
      inspector('boom', { run: async () => { throw new TypeError('kaboom') } }),
      inspector('after', {}),
    ])
    expect(results[0]).toMatchObject({ inspector: 'boom', outcome: 'resumable', error: 'kaboom' })
    expect(results[1]).toMatchObject({ inspector: 'after', outcome: 'completed' })
  })

  it('classifies a Zendesk 429 as rate_limited', async () => {
    const results = await runInspectors(context(), [
      inspector('throttled', { run: async () => { throw new Error('Zendesk API error: 429 - Too Many Requests') } }),
    ])
    expect(results[0].outcome).toBe('rate_limited')
  })

  it('catches a throw from applies too', async () => {
    const results = await runInspectors(context(), [
      inspector('bad-predicate', { applies: () => { throw new Error('predicate exploded') } }),
      inspector('after', {}),
    ])
    expect(results[0].outcome).toBe('resumable')
    expect(results[1].outcome).toBe('completed')
  })

  it('logs the inspector name and ticket id only — never the context addresses', async () => {
    const logger = collectingLogger()
    await runInspectors(
      context({ logger, otherRecipients: ['thjonusta@stofnun.test'] }),
      [inspector('boom', { run: async () => { throw new Error('kaboom') } })]
    )
    const serialized = JSON.stringify(logger.entries)
    expect(serialized).toContain('boom')
    expect(serialized).toContain('171')
    expect(serialized).not.toContain('stofnun.test')
  })

  it('never throws out of the loop, whatever the inspectors do', async () => {
    const results = await runInspectors(context(), [
      inspector('a', { run: async () => { throw 'a bare string' } }),
      inspector('b', { run: async () => { throw new Error('later') } }),
    ])
    expect(results).toHaveLength(2)
    expect(results.every(r => r.outcome === 'resumable')).toBe(true)
  })
})

// ─── Handler wiring ─────────────────────────────────────────────────────────

function sign(rawBody: string, timestamp: string, secret: string): string {
  return createHmac('sha256', secret).update(timestamp + rawBody).digest('base64')
}

function makeRequest(payload: Record<string, unknown>, secret = SECRET_A): BaseRequest {
  const rawBody = JSON.stringify(payload)
  const timestamp = new Date().toISOString()
  return {
    body: payload,
    rawBody,
    headers: {
      [SIGNATURE_HEADER]: sign(rawBody, timestamp, secret),
      [SIGNATURE_TIMESTAMP_HEADER]: timestamp,
    },
  }
}

function clientReturning(audits: ZendeskAudit[] | (() => never)) {
  return () => ({
    getTicketAudits: async () => (typeof audits === 'function' ? audits() : audits),
    getUsersMany: async () => [],
  }) as unknown as ZendeskClient
}

const store = () => new EmailAccountStore([ACCOUNT])
const noSleep = async () => {}

describe('handleEmailEvent — the completed outcome path (SKEL-06)', () => {
  it('answers 409 audit_not_ready without running any inspector', async () => {
    const run = vi.fn()
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 171 }), {
      store: store(),
      logger: silentLogger,
      sleep: noSleep,
      zendeskFactory: clientReturning([]),
      inspectors: [inspector('never', { run: run as unknown as Inspector['run'] })],
    })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ ok: false, outcome: 'audit_not_ready' })
    expect(run).not.toHaveBeenCalled()
  })

  it('answers 200 no_action for a ticket that did not arrive by email', async () => {
    const run = vi.fn()
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 173 }), {
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning([auditNoEmailSource]),
      inspectors: [inspector('never', { run: run as unknown as Inspector['run'] })],
    })
    expect(res).toEqual({ status: 200, body: { ok: true, results: [] } })
    expect(run).not.toHaveBeenCalled()
  })

  it('runs the inspectors on a ready context and maps the aggregate through the outcome table', async () => {
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 171 }), {
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning([auditMultiRecipient]),
      inspectors: [inspector('one', {}), inspector('two', { applies: () => false })],
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      ok: true,
      results: [
        { inspector: 'one', outcome: 'completed' },
        { inspector: 'two', outcome: 'skipped' },
      ],
    })
  })

  it('returns 200 with results: [] for the empty default registry', async () => {
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 172 }), {
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning([auditSingleRecipient]),
    })
    expect(res).toEqual({ status: 200, body: { ok: true, results: [] } })
  })

  it('answers 503 with a Retry-After under 60 when an inspector is rate limited', async () => {
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 171 }), {
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning([auditMultiRecipient]),
      inspectors: [inspector('throttled', {
        run: async () => { throw new Error('Zendesk API error: 429 - Too Many Requests') },
      })],
    })
    expect(res.status).toBe(503)
    const retryAfter = Number(res.headers!['Retry-After'])
    expect(retryAfter).toBeGreaterThan(0)
    expect(retryAfter).toBeLessThan(60)
  })

  it('answers 409 resumable when an inspector fails for any other reason', async () => {
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 171 }), {
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning([auditMultiRecipient]),
      inspectors: [inspector('broken', { run: async () => { throw new Error('nope') } })],
    })
    expect(res.status).toBe(409)
    expect(res.body).toMatchObject({ outcome: 'resumable' })
  })

  it('never answers 500 — an audit fetch that explodes becomes 409, a 429 becomes 503', async () => {
    const exploding = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 171 }), {
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning(() => { throw new TypeError('socket hang up') }),
    })
    const throttled = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 171 }), {
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning(() => { throw new Error('Zendesk API error: 429') }),
    })
    expect(exploding.status).toBe(409)
    expect(throttled.status).toBe(503)
    for (const res of [exploding, throttled]) expect(res.status).not.toBe(500)
  })

  it('answers 401 before any Zendesk client is built', async () => {
    const zendeskFactory = vi.fn(clientReturning([auditMultiRecipient]))
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 1 }, 'wrong-secret-wrong-secret-wrong!!'), {
      store: store(), logger: silentLogger, zendeskFactory,
    })
    expect(res.status).toBe(401)
    expect(zendeskFactory).not.toHaveBeenCalled()
  })

  it('answers 400 for a bad ticket_id before any Zendesk client is built', async () => {
    const zendeskFactory = vi.fn(clientReturning([auditMultiRecipient]))
    const res = await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 'nope' }), {
      store: store(), logger: silentLogger, zendeskFactory,
    })
    expect(res.status).toBe(400)
    expect(zendeskFactory).not.toHaveBeenCalled()
  })

  it('logs exactly one info line per completed request, carrying the outcome', async () => {
    const logger = collectingLogger()
    await handleEmailEvent(makeRequest({ account: 'acct-a', ticket_id: 171 }), {
      store: store(), logger, sleep: noSleep, zendeskFactory: clientReturning([]),
    })
    const info = logger.entries.filter(e => e.level === 'info')
    expect(info).toHaveLength(1)
    expect(info[0].data).toMatchObject({ account: 'acct-a', ticket_id: 171, outcome: 'audit_not_ready' })
  })
})

describe('createEmailRoutes — deps flow straight through to the handler', () => {
  it('dispatches a signed request through the route with injected inspectors', async () => {
    const routes = createEmailRoutes({
      store: store(),
      logger: silentLogger,
      zendeskFactory: clientReturning([auditMultiRecipient]),
      inspectors: [inspector('routed', {})],
    })
    const res = await routes[0].handler(makeRequest({ account: 'acct-a', ticket_id: 171 }))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, results: [{ inspector: 'routed', outcome: 'completed' }] })
  })

  it('keeps its 09-02 signature — one deps object, one route', () => {
    const routes = createEmailRoutes({ store: store() })
    expect(routes).toHaveLength(1)
    expect(routes[0].path).toBe('/v1/email-events')
    expect(routes[0].resolve).toBe('none')
  })
})
