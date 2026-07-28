/**
 * The Icelandic internal note (SPLT-04, SPLT-08), pinned byte-for-byte.
 *
 * Every assertion here is `toBe` on the FULL string rather than `toContain`:
 * the note is read by agents in Icelandic, so a lost `þ`, a stray blank line or
 * an English heading sneaking back in must fail the suite, not pass it.
 */

import { describe, it, expect } from 'vitest'
import {
  SPLIT_FAILURE_LABELS,
  composeOriginNote,
  composeSplitNote,
} from '../src/services/email/inspectors/ticketSplit/notes.js'

const A = 'thjonusta@stofnun.test'
const B = 'annad@stofnun.test'
const CC = 'borgari@borgari.test'

describe('composeSplitNote', () => {
  it('composes the recipient list and the origin reference, byte for byte', () => {
    expect(composeSplitNote({ serviceAddresses: [A, B], endUserCcs: [] }, 171)).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Upprunalegt erindi: #171'
    )
  })

  it('inserts the CC block between the recipient list and the origin reference', () => {
    expect(composeSplitNote({ serviceAddresses: [A, B], endUserCcs: [CC] }, 171)).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Afrit (almennir viðtakendur):\n' +
      `- ${CC}\n` +
      '\n' +
      'Upprunalegt erindi: #171'
    )
  })

  it('emits no CC heading and no extra blank line when endUserCcs is empty', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [] }, 9)
    expect(note).toBe(`Móttakendur þessa erindis:\n- ${A}\n\nUpprunalegt erindi: #9`)
    expect(note).not.toContain('Afrit (almennir viðtakendur):')
    expect(note).not.toContain('\n\n\n')
  })

  it('has no trailing newline', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [CC] }, 1)
    expect(note.endsWith('\n')).toBe(false)
  })

  it('round-trips the Icelandic characters in its own headings', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [CC] }, 1)
    // ó and þ from the recipient heading, ð from the CC heading.
    for (const ch of ['ó', 'þ', 'ð']) {
      expect(note).toContain(ch)
    }
    expect(note.slice(0, 26)).toBe('Móttakendur þessa erindis:')
    expect(note).toContain('\nAfrit (almennir viðtakendur):\n')
  })

  it('passes caller-supplied Icelandic text through unmangled', () => {
    // The composer must never normalise to ASCII, so a detail carrying the
    // full special-character set has to survive verbatim.
    const detail = 'þðæöáíóú'
    expect(
      composeOriginNote({ serviceAddresses: [A], endUserCcs: [] }, [], [
        { address: B, reason: 'permanent_error', detail },
      ])
    ).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${B} (varanleg villa frá Zendesk: þðæöáíóú)`
    )
  })

  it('carries no English heading and no To/Cc grouping', () => {
    const note = composeSplitNote({ serviceAddresses: [A, B], endUserCcs: [CC] }, 171)
    expect(note).not.toMatch(/Til:/)
    expect(note).not.toMatch(/Split from ticket/)
    expect(note).not.toMatch(/^Recipients:/m)
    expect(note).not.toMatch(/^Afrit:/m)
  })
})

describe('composeOriginNote', () => {
  it('lists the created splits after the recipient block', () => {
    expect(
      composeOriginNote(
        { serviceAddresses: [A, B], endUserCcs: [] },
        [{ ticketId: 900, address: B }],
        []
      )
    ).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Afrit erindis stofnuð:\n' +
      `- #900 (${B})`
    )
  })

  it('includes the CC block when there are end-user CCs', () => {
    expect(
      composeOriginNote(
        { serviceAddresses: [A], endUserCcs: [CC] },
        [{ ticketId: 900, address: B }],
        []
      )
    ).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      '\n' +
      'Afrit (almennir viðtakendur):\n' +
      `- ${CC}\n` +
      '\n' +
      'Afrit erindis stofnuð:\n' +
      `- #900 (${B})`
    )
  })

  it('lists failures with their Icelandic label', () => {
    expect(
      composeOriginNote(
        { serviceAddresses: [A, B], endUserCcs: [] },
        [{ ticketId: 900, address: A }],
        [{ address: B, reason: 'brand_unresolved' }]
      )
    ).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Afrit erindis stofnuð:\n' +
      `- #900 (${A})\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${B} (vörumerki fannst ekki)`
    )
  })

  it('appends the detail after the label when one is supplied', () => {
    expect(
      composeOriginNote(
        { serviceAddresses: [A], endUserCcs: [] },
        [],
        [{ address: B, reason: 'permanent_error', detail: 'HTTP 422' }]
      )
    ).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${B} (varanleg villa frá Zendesk: HTTP 422)`
    )
  })

  it('emits no "Afrit erindis stofnuð:" heading when nothing was created', () => {
    const note = composeOriginNote(
      { serviceAddresses: [A], endUserCcs: [] },
      [],
      [{ address: B, reason: 'fanout_capped' }]
    )
    expect(note).toBe(
      'Móttakendur þessa erindis:\n' +
      `- ${A}\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${B} (fjöldatakmörkum náð)`
    )
    expect(note).not.toContain('Afrit erindis stofnuð:')
  })

  it('carries no origin reference — it is on the split note only', () => {
    const note = composeOriginNote({ serviceAddresses: [A], endUserCcs: [] }, [{ ticketId: 1, address: A }], [])
    expect(note).not.toContain('Upprunalegt erindi')
  })

  it('joins blocks with exactly one blank line and leaves no trailing newline', () => {
    const note = composeOriginNote(
      { serviceAddresses: [A], endUserCcs: [CC] },
      [{ ticketId: 1, address: A }],
      [{ address: B, reason: 'brand_unresolved' }]
    )
    expect(note).not.toContain('\n\n\n')
    expect(note.endsWith('\n')).toBe(false)
    expect(note.split('\n\n')).toHaveLength(4)
  })

  it('carries no To/Cc grouping', () => {
    const note = composeOriginNote(
      { serviceAddresses: [A, B], endUserCcs: [CC] },
      [{ ticketId: 1, address: A }],
      []
    )
    expect(note).not.toMatch(/Til:/)
    expect(note).not.toMatch(/^Afrit:/m)
  })
})

describe('SPLIT_FAILURE_LABELS', () => {
  it('maps the three reasons to their exact Icelandic labels', () => {
    expect(SPLIT_FAILURE_LABELS).toEqual({
      brand_unresolved: 'vörumerki fannst ekki',
      permanent_error: 'varanleg villa frá Zendesk',
      fanout_capped: 'fjöldatakmörkum náð',
    })
  })
})
