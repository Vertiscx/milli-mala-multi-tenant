import { describe, it, expect, afterEach, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import {
  verifyWebhookSignature,
  isTimestampFresh,
  WEBHOOK_TIMESTAMP_TOLERANCE_MS,
  SIGNATURE_HEADER,
  SIGNATURE_TIMESTAMP_HEADER
} from '../src/platform/webhookAuth.js'

// Synthetic test fixture — not a real credential. 32 varied chars (SYN-MUT-28-1).
const FIXTURE_WEBHOOK_SECRET = 'wS7xK2mN9pQ4vR6jL8cY1bT3fH5gA0eD'
// Synthetic test fixture — a DIFFERENT secret, same length class.
const FIXTURE_OTHER_SECRET = 'zP4dV8hJ2rN6tX0mQ5wL9cB3kY7fG1sE'

function sign(rawBody: string, timestamp: string, secret = FIXTURE_WEBHOOK_SECRET): string {
  return createHmac('sha256', secret).update(timestamp + rawBody).digest('base64')
}

describe('header name constants', () => {
  it('match the Zendesk webhook signature headers', () => {
    expect(SIGNATURE_HEADER).toBe('x-zendesk-webhook-signature')
    expect(SIGNATURE_TIMESTAMP_HEADER).toBe('x-zendesk-webhook-signature-timestamp')
  })

  it('exposes a 5-minute default tolerance', () => {
    expect(WEBHOOK_TIMESTAMP_TOLERANCE_MS).toBe(5 * 60 * 1000)
  })
})

describe('verifyWebhookSignature', () => {
  const rawBody = '{"ticket_id":123,"brand_id":"360001234567"}'
  const timestamp = '2026-07-27T12:00:00Z'

  it('verifies a signature produced over (timestamp + rawBody)', () => {
    const sig = sign(rawBody, timestamp)
    expect(verifyWebhookSignature(rawBody, timestamp, sig, FIXTURE_WEBHOOK_SECRET)).toBe(true)
  })

  it('rejects a signature made with a different secret', () => {
    const sig = sign(rawBody, timestamp, FIXTURE_OTHER_SECRET)
    expect(verifyWebhookSignature(rawBody, timestamp, sig, FIXTURE_WEBHOOK_SECRET)).toBe(false)
  })

  it('rejects a tampered body', () => {
    const sig = sign(rawBody, timestamp)
    expect(verifyWebhookSignature('{"ticket_id":999}', timestamp, sig, FIXTURE_WEBHOOK_SECRET)).toBe(false)
  })

  it('rejects a mismatched timestamp', () => {
    const sig = sign(rawBody, timestamp)
    expect(verifyWebhookSignature(rawBody, '2026-07-27T12:00:01Z', sig, FIXTURE_WEBHOOK_SECRET)).toBe(false)
  })

  it('returns false without throwing when the timestamp is missing', () => {
    const sig = sign(rawBody, timestamp)
    expect(verifyWebhookSignature(rawBody, '', sig, FIXTURE_WEBHOOK_SECRET)).toBe(false)
  })

  it('returns false without throwing when the signature is missing', () => {
    expect(verifyWebhookSignature(rawBody, timestamp, '', FIXTURE_WEBHOOK_SECRET)).toBe(false)
  })

  it('returns false without throwing when the secret is missing', () => {
    const sig = sign(rawBody, timestamp)
    expect(verifyWebhookSignature(rawBody, timestamp, sig, '')).toBe(false)
  })

  it('returns false for a signature of a different byte length (timingSafeEqual throws internally)', () => {
    expect(verifyWebhookSignature(rawBody, timestamp, 'short', FIXTURE_WEBHOOK_SECRET)).toBe(false)
  })
})

describe('isTimestampFresh', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('accepts a timestamp inside the 5-minute tolerance', () => {
    const ts = new Date(Date.now() - 60 * 1000).toISOString()
    expect(isTimestampFresh(ts)).toBe(true)
  })

  it('rejects a timestamp 6 minutes old', () => {
    const ts = new Date(Date.now() - 6 * 60 * 1000).toISOString()
    expect(isTimestampFresh(ts)).toBe(false)
  })

  it('rejects a timestamp in the far future', () => {
    const ts = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    expect(isTimestampFresh(ts)).toBe(false)
  })

  it('rejects an unparseable timestamp', () => {
    expect(isTimestampFresh('not-a-date')).toBe(false)
    expect(isTimestampFresh('')).toBe(false)
  })

  it('honours an explicit toleranceMs that widens the window', () => {
    const ts = new Date(Date.now() - 6 * 60 * 1000).toISOString()
    expect(isTimestampFresh(ts, 10 * 60 * 1000)).toBe(true)
  })

  it('honours an explicit toleranceMs that narrows the window', () => {
    const ts = new Date(Date.now() - 60 * 1000).toISOString()
    expect(isTimestampFresh(ts, 1000)).toBe(false)
  })
})
