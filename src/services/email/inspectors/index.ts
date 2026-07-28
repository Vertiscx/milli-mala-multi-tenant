/**
 * The inspector seam.
 *
 * An inspector is one independent reading of an email event: "does this ticket
 * need splitting?", "does this note need forwarding?". Phase 9 shipped the seam
 * with an EMPTY registry — the whole point was that Phase 10's ticket-splitter
 * would be written against a dispatch path that already existed, was already
 * wired to the outcome table, and already had its error isolation proven.
 * Phase 10 fills it.
 */

import { classifyError } from '../outcomes.js'
import type { EmailContext, InspectorResult } from '../types.js'
import type { SupportAddressCache } from '../addressCache.js'
// A VALUE import, and the only one in this file. The reverse direction is
// type-only (`ticketSplit/index.ts` imports `Inspector` as a type), so no
// runtime cycle exists.
import { createTicketSplitInspector } from './ticketSplit/index.js'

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
 * What every inspector needs built for it. One field today; it is an interface
 * rather than a bare parameter so a second inspector can add its own dependency
 * without changing the registry's shape.
 */
export interface InspectorDeps {
  addressCache: SupportAddressCache
}

/** An entry in the registry: a constructor, not a constructed inspector. */
export type InspectorFactory = (deps: InspectorDeps) => Inspector

/**
 * The ordered registry — FACTORIES, not module-level inspector objects.
 *
 * Why the indirection: the splitter needs this account's `SupportAddressCache`,
 * and `EmailContext` deliberately does not carry one. Phase 9 injects the cache
 * per route table precisely so one account's support addresses can never answer
 * another account's lookup (T-09-13); a module-level inspector object would
 * have to reach for a module-level cache and reintroduce exactly that.
 *
 * Order is part of the contract, because inspectors write internal notes and
 * those land on the ticket in dispatch order. The splitter is #1 and is
 * currently the only member — `tests/emailInspector.test.ts` pins both facts, so
 * a second inspector arriving later re-opens the ordering question deliberately
 * rather than silently (T-10-16).
 */
export const EMAIL_INSPECTORS: InspectorFactory[] = [createTicketSplitInspector]

/** Build the registry (or an injected subset of it) for one account's deps. */
export function buildInspectors(
  deps: InspectorDeps,
  factories: readonly InspectorFactory[] = EMAIL_INSPECTORS
): Inspector[] {
  return factories.map(factory => factory(deps))
}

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
