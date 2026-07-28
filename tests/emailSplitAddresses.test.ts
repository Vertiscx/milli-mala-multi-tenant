/**
 * The recipient classifier — which IS the cross-account write guard (SPLT-03)
 * and the fail-closed brand resolution (T-10-01).
 */

import { describe, it, expect } from 'vitest'
import {
  indexSupportAddresses,
  matchSupportRecipients,
} from '../src/services/email/inspectors/ticketSplit/addresses.js'
import type { SupportAddress } from '../src/services/email/addressCache.js'
import {
  BRAND_A,
  BRAND_B,
  CC_SUPPORT,
  EXTERNAL_ADDRESS,
  SENDER,
  SUPPORT_A,
  SUPPORT_B,
  UNMAPPED_SUPPORT,
  supportAddressesA,
} from './fixtures/emailAudits.js'

const index = () => indexSupportAddresses(supportAddressesA)

describe('indexSupportAddresses', () => {
  it('keys on the lowercased, trimmed email', () => {
    const built = indexSupportAddresses([{ id: 1, email: '  MiXeD@Stofnun.Test  ' }])
    expect([...built.keys()]).toEqual(['mixed@stofnun.test'])
  })

  it('keeps the first entry when two addresses collide on the same key', () => {
    const built = indexSupportAddresses([
      { id: 1, email: 'a@stofnun.test', brand_id: BRAND_A },
      { id: 2, email: 'A@STOFNUN.TEST', brand_id: BRAND_B },
    ])
    expect(built.size).toBe(1)
    expect(built.get('a@stofnun.test')?.id).toBe(1)
  })

  it('indexes every address in the listing, filtering nothing', () => {
    expect(index().size).toBe(supportAddressesA.length)
  })

  it('returns an empty map for an empty listing', () => {
    expect(indexSupportAddresses([]).size).toBe(0)
  })
})

describe('matchSupportRecipients — the same-account write guard (SPLT-03)', () => {
  it('returns only recipients present in the index, in recipient order', () => {
    expect(matchSupportRecipients([SUPPORT_B, SENDER, SUPPORT_A], index())).toEqual([
      { address: SUPPORT_B, brandId: BRAND_B },
      { address: SUPPORT_A, brandId: BRAND_A },
    ])
  })

  it('never matches a support address belonging to another of our accounts', () => {
    expect(matchSupportRecipients([EXTERNAL_ADDRESS], index())).toEqual([])
  })

  it('never matches an ordinary citizen or an external body', () => {
    expect(
      matchSupportRecipients([SENDER, 'skrifstofa@raduneyti.test'], index())
    ).toEqual([])
  })

  it('matches a recipient differing only in case', () => {
    expect(matchSupportRecipients([SUPPORT_A.toUpperCase()], index())).toEqual([
      { address: SUPPORT_A.toUpperCase(), brandId: BRAND_A },
    ])
  })

  it('matches a recipient with surrounding whitespace', () => {
    expect(matchSupportRecipients([`  ${CC_SUPPORT} `], index())).toEqual([
      { address: `  ${CC_SUPPORT} `, brandId: BRAND_A },
    ])
  })

  it('returns an empty list against an empty index — no listing means no writes', () => {
    expect(matchSupportRecipients([SUPPORT_A, SUPPORT_B], new Map())).toEqual([])
  })

  it('keeps duplicates as separate matches rather than silently deduping', () => {
    expect(matchSupportRecipients([SUPPORT_A, SUPPORT_A], index())).toHaveLength(2)
  })
})

describe('brand resolution fails closed (T-10-01)', () => {
  it('yields brandId null for a matched address with no brand_id', () => {
    expect(matchSupportRecipients([UNMAPPED_SUPPORT], index())).toEqual([
      { address: UNMAPPED_SUPPORT, brandId: null },
    ])
  })

  it('never substitutes the account default brand for a missing brand_id', () => {
    // The default-flagged address in the fixture carries BRAND_A; an unmapped
    // address must NOT inherit it.
    const [match] = matchSupportRecipients([UNMAPPED_SUPPORT], index())
    expect(match.brandId).not.toBe(BRAND_A)
    expect(match.brandId).toBeNull()
  })

  it('yields null rather than 0 or undefined, so a caller cannot treat it as a brand', () => {
    const listing: SupportAddress[] = [{ id: 1, email: 'x@stofnun.test' }]
    const [match] = matchSupportRecipients(['x@stofnun.test'], indexSupportAddresses(listing))
    expect(match.brandId).toBeNull()
    expect(match.brandId).not.toBe(0)
    expect(Object.keys(match)).toEqual(['address', 'brandId'])
  })
})
