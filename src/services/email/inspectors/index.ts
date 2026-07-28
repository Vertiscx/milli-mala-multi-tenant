/**
 * The inspector seam.
 *
 * An inspector is one independent reading of an email event: "does this ticket
 * need splitting?", "does this note need forwarding?". Phase 9 ships the seam
 * with an EMPTY registry — the whole point is that Phase 10's ticket-splitter
 * is written against a dispatch path that already exists, is already wired to
 * the outcome table, and already has its error isolation proven.
 */

import { classifyError } from '../outcomes.js'
import type { EmailContext, InspectorResult } from '../types.js'

/**
 * One inspector. `applies` is a CHEAP, synchronous predicate over the context
 * that is already in hand — it performs no I/O, so an inspector that does not
 * apply costs nothing and cannot fail.
 */
export interface Inspector {
  readonly name: string
  applies(ctx: EmailContext): boolean
  run(ctx: EmailContext): Promise<InspectorResult>
}

/**
 * The ordered registry. Empty in Phase 9 BY DESIGN, not by omission: the
 * ticket-splitter registers here in Phase 10. Order is part of the contract,
 * because inspectors write internal notes and those land on the ticket in
 * dispatch order.
 */
export const EMAIL_INSPECTORS: Inspector[] = []

/**
 * Run the registry against one context, sequentially.
 *
 * Sequential, never parallel. Three reasons, each independently sufficient:
 * Zendesk rate limits are per account, so parallel calls burn the same bucket
 * faster without finishing sooner; note ordering is observable to the agent
 * reading the ticket; and a parallel rejection cannot be attributed back to the
 * recipient that caused it.
 *
 * One inspector failing can never abort the rest. A throw becomes an
 * InspectorResult carrying the classified outcome — the same "failures travel
 * as data" shape the attachment downloader's `failed` sidecar already uses —
 * so the aggregate decides the HTTP answer and no event is lost to an
 * exception escaping the loop (T-09-16).
 */
export async function runInspectors(
  ctx: EmailContext,
  inspectors: readonly Inspector[]
): Promise<InspectorResult[]> {
  const results: InspectorResult[] = []
  for (const inspector of inspectors) {
    try {
      if (!inspector.applies(ctx)) {
        results.push({ inspector: inspector.name, outcome: 'skipped' })
        continue
      }
      results.push(await inspector.run(ctx))
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err)
      // Ticket id and inspector name only — the context's addresses never
      // reach a log line (T-09-12).
      ctx.logger.error('Inspector failed', {
        inspector: inspector.name,
        ticket_id: ctx.ticketId,
        error,
      })
      results.push({ inspector: inspector.name, outcome: classifyError(err), error })
    }
  }
  return results
}
