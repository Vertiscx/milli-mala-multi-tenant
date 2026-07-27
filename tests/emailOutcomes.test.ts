import { describe, it, expect } from 'vitest'
import {
  EMAIL_OUTCOMES,
  toHandlerResult,
  aggregateOutcome,
  classifyError,
} from '../src/services/email/outcomes.js'
import type { EmailOutcome } from '../src/services/email/outcomes.js'
import type { InspectorResult } from '../src/services/email/types.js'

function result(inspector: string, outcome: InspectorResult['outcome']): InspectorResult {
  return { inspector, outcome }
}

describe('toHandlerResult — status contract', () => {
  const table: [EmailOutcome, number][] = [
    ['ok', 200],
    ['no_action', 200],
    ['audit_not_ready', 409],
    ['resumable', 409],
    ['rate_limited', 503],
    ['unauthorized', 401],
    ['invalid_request', 400],
  ]

  for (const [outcome, status] of table) {
    it(`maps '${outcome}' to ${status}`, () => {
      expect(toHandlerResult(outcome).status).toBe(status)
    })
  }

  it('covers every outcome in EMAIL_OUTCOMES with the table above', () => {
    expect([...EMAIL_OUTCOMES].sort()).toEqual(table.map(([o]) => o).sort())
  })

  it('never maps any outcome to a 5xx other than the 503 back-off', () => {
    for (const outcome of EMAIL_OUTCOMES) {
      const { status } = toHandlerResult(outcome)
      expect(status).not.toBe(500)
      if (status >= 500) expect(status).toBe(503)
    }
  })

  it('returns 200 with { ok: true, results } for a successful outcome', () => {
    expect(toHandlerResult('ok', { results: [] })).toEqual({ status: 200, body: { ok: true, results: [] } })
  })

  it('defaults results to an empty array', () => {
    expect(toHandlerResult('ok').body).toEqual({ ok: true, results: [] })
  })

  it('carries inspector results through on success', () => {
    const results = [result('recipient', 'completed')]
    expect(toHandlerResult('ok', { results }).body).toEqual({ ok: true, results })
  })

  it('returns { ok: false, outcome, results } for a resumable outcome', () => {
    expect(toHandlerResult('resumable').body).toEqual({ ok: false, outcome: 'resumable', results: [] })
  })

  it('returns { ok: false, outcome, results } for audit_not_ready', () => {
    expect(toHandlerResult('audit_not_ready').body).toEqual({
      ok: false, outcome: 'audit_not_ready', results: [],
    })
  })
})

describe('toHandlerResult — neutral 401', () => {
  it('is the exact neutral body every time', () => {
    expect(toHandlerResult('unauthorized')).toEqual({ status: 401, body: { error: 'Unauthorized' } })
  })

  it('leaks nothing about which check failed, even when results are supplied', () => {
    const withResults = toHandlerResult('unauthorized', { results: [result('recipient', 'completed')] })
    expect(withResults).toEqual(toHandlerResult('unauthorized'))
    expect(Object.keys(withResults.body)).toEqual(['error'])
  })

  it('returns a fresh object each call so no caller can mutate the shared shape', () => {
    const a = toHandlerResult('unauthorized')
    const b = toHandlerResult('unauthorized')
    expect(a.body).not.toBe(b.body)
    ;(a.body as Record<string, unknown>).leak = 'account-key'
    expect(b.body).toEqual({ error: 'Unauthorized' })
  })
})

describe('toHandlerResult — Retry-After clamp', () => {
  const clampTable: [number | undefined, string][] = [
    [undefined, '5'],
    [0, '1'],
    [-10, '1'],
    [1, '1'],
    [30, '30'],
    [59, '59'],
    [60, '59'],
    [3600, '59'],
    [NaN, '5'],
    [Infinity, '5'],
    [2.2, '3'],
  ]

  for (const [input, expected] of clampTable) {
    it(`clamps Retry-After ${String(input)} to ${expected}`, () => {
      const res = toHandlerResult('rate_limited', { retryAfterSeconds: input })
      expect(res.headers?.['Retry-After']).toBe(expected)
    })
  }

  it('always yields a Retry-After Zendesk will honour (>= 1 and < 60)', () => {
    for (const [input] of clampTable) {
      const value = Number(toHandlerResult('rate_limited', { retryAfterSeconds: input }).headers!['Retry-After'])
      expect(value).toBeGreaterThanOrEqual(1)
      expect(value).toBeLessThan(60)
    }
  })

  it('sets no Retry-After header on non-rate-limited outcomes', () => {
    for (const outcome of EMAIL_OUTCOMES) {
      if (outcome === 'rate_limited') continue
      expect(toHandlerResult(outcome).headers?.['Retry-After']).toBeUndefined()
    }
  })
})

describe('aggregateOutcome', () => {
  it("returns 'ok' for no results at all", () => {
    expect(aggregateOutcome([])).toBe('ok')
  })

  it("returns 'ok' when every inspector skipped or completed", () => {
    expect(aggregateOutcome([
      result('a', 'skipped'), result('b', 'completed'), result('c', 'skipped'),
    ])).toBe('ok')
  })

  it("returns 'no_action' when an inspector reports no_action and nothing worse", () => {
    expect(aggregateOutcome([result('a', 'completed'), result('b', 'no_action')])).toBe('no_action')
  })

  it("returns 'resumable' when any inspector is resumable", () => {
    expect(aggregateOutcome([
      result('a', 'completed'), result('b', 'no_action'), result('c', 'resumable'),
    ])).toBe('resumable')
  })

  it("lets 'rate_limited' win over 'resumable'", () => {
    expect(aggregateOutcome([
      result('a', 'resumable'), result('b', 'rate_limited'), result('c', 'no_action'),
    ])).toBe('rate_limited')
  })

  it("lets 'rate_limited' win regardless of order", () => {
    expect(aggregateOutcome([
      result('a', 'rate_limited'), result('b', 'resumable'),
    ])).toBe('rate_limited')
  })
})

describe('classifyError', () => {
  it("classifies a Zendesk 429 as 'rate_limited'", () => {
    expect(classifyError(new Error('Zendesk API error: 429 - Too Many Requests'))).toBe('rate_limited')
  })

  it("classifies a Zendesk 503 as 'resumable'", () => {
    expect(classifyError(new Error('Zendesk API error: 503'))).toBe('resumable')
  })

  it("classifies an unexpected TypeError as 'resumable', never a crash", () => {
    expect(classifyError(new TypeError("Cannot read properties of undefined (reading 'via')"))).toBe('resumable')
  })

  it("classifies a non-Error throw as 'resumable'", () => {
    expect(classifyError('boom')).toBe('resumable')
    expect(classifyError(undefined)).toBe('resumable')
    expect(classifyError({ weird: true })).toBe('resumable')
  })

  it('never classifies anything into an outcome that would answer 500', () => {
    for (const err of [new Error('Zendesk API error: 429'), new TypeError('x'), null]) {
      expect(toHandlerResult(classifyError(err)).status).not.toBe(500)
    }
  })
})
