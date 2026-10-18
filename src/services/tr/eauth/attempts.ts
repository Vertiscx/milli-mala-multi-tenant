/**
 * In-memory e-ID attempts and their state machine (design D2, §7).
 *
 * pending → verified | failed | cancelled | expired, exactly once: the
 * first terminal transition wins and later ones (a late TR answer after
 * cancel, a timer after verify) are ignored. Each terminal transition
 * aborts any in-flight TR call and fires `onFinish` once, which writes the
 * internal note and the audit entry.
 *
 * Valid while the gateway runs as one ECS task. A restart drops pending
 * attempts; the app then sees `expired` and the agent starts again.
 */

import { randomBytes } from 'node:crypto'
import type { AuditStore, TrEauthConfig } from '../../../platform/types.js'
import type { FailReason } from './mapper.js'
import type { TerminalStatus } from './note.js'

export type AttemptStatus = 'pending' | TerminalStatus
export type NoteState = 'none' | 'pending' | 'written' | 'failed'

export interface Attempt {
  id: string
  brandId: string
  subdomain: string
  ticketId: string
  agentEmail: string
  targetMasked: string
  targetKind: 'kennitala' | 'phone'
  status: AttemptStatus
  reason?: FailReason
  nationalId?: string
  createdAt: number
  expiresAt: number
  endedAt?: number
  note: NoteState
  abort: AbortController
  expiryTimer?: ReturnType<typeof setTimeout>
  // What onFinish needs to write the note and the audit entry.
  zendeskOAuth: TrEauthConfig['zendeskOAuth']
  auditStore?: AuditStore
}

export interface Finish {
  status: TerminalStatus
  reason?: FailReason
  nationalId?: string
}

// Terminal attempts stay readable this long after they expire, so a slow
// poll still sees the outcome (design §7).
const RETAIN_AFTER_EXPIRY_MS = 10 * 60_000
export const MAX_ATTEMPTS = 1_000

export class AttemptStore {
  private attempts = new Map<string, Attempt>()

  constructor(private onFinish: (attempt: Attempt) => void) {}

  get size(): number {
    return this.attempts.size
  }

  /** Returns null when the store is full (after sweeping). */
  create(input: Omit<Attempt, 'id' | 'status' | 'createdAt' | 'expiresAt' | 'note' | 'abort'>, ttlMs: number, now = Date.now()): Attempt | null {
    if (this.attempts.size >= MAX_ATTEMPTS) this.sweep(now)
    if (this.attempts.size >= MAX_ATTEMPTS) return null

    const attempt: Attempt = {
      ...input,
      id: randomBytes(16).toString('base64url'), // 128-bit, unguessable
      status: 'pending',
      createdAt: now,
      expiresAt: now + ttlMs,
      note: 'none',
      abort: new AbortController()
    }
    attempt.expiryTimer = setTimeout(() => this.finish(attempt.id, { status: 'expired' }), ttlMs)
    attempt.expiryTimer.unref?.()
    this.attempts.set(attempt.id, attempt)
    return attempt
  }

  get(id: string): Attempt | undefined {
    return this.attempts.get(id)
  }

  /** First terminal transition wins. Returns whether this call won. */
  finish(id: string, outcome: Finish, now = Date.now()): boolean {
    const attempt = this.attempts.get(id)
    if (!attempt || attempt.status !== 'pending') return false
    attempt.status = outcome.status
    attempt.reason = outcome.reason
    attempt.nationalId = outcome.status === 'verified' ? outcome.nationalId : undefined
    attempt.endedAt = now
    clearTimeout(attempt.expiryTimer)
    attempt.abort.abort()
    this.onFinish(attempt)
    return true
  }

  /** Drop terminal attempts past their retention, and any stale pending ones. */
  sweep(now = Date.now()): void {
    for (const [id, a] of this.attempts) {
      if (now > a.expiresAt + RETAIN_AFTER_EXPIRY_MS) {
        clearTimeout(a.expiryTimer)
        this.attempts.delete(id)
      }
    }
  }

  clear(): void {
    for (const a of this.attempts.values()) {
      clearTimeout(a.expiryTimer)
      a.abort.abort()
    }
    this.attempts.clear()
  }
}
