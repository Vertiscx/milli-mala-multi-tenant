/**
 * The Icelandic internal note (SPLT-04, SPLT-08), pinned byte-for-byte.
 *
 * Every assertion here is `toBe` on the FULL string rather than `toContain`:
 * the note is read by agents in Icelandic, so a lost `þ`, a stray blank line or
 * an English heading sneaking back in must fail the suite, not pass it.
 */

import { describe, it, expect } from 'vitest'
import {
  ATTACHMENT_FAILURE_LABELS,
  SPLIT_FAILURE_LABELS,
  composeOriginNote,
  composeSplitNote,
} from '../src/services/email/inspectors/ticketSplit/notes.js'

const A = 'thjonusta@stofnun.test'
const B = 'annad@stofnun.test'
const CC = 'borgari@borgari.test'

describe('composeSplitNote', () => {
  it('composes the recipient list and the origin reference, byte for byte', () => {
    expect(composeSplitNote({ serviceAddresses: [A, B], endUserCcs: [] }, { ticketId: 171, address: A })).toBe(
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n- #171 (' + A + ')'
    )
  })

  it('inserts the CC block between the recipient list and the origin reference', () => {
    expect(composeSplitNote({ serviceAddresses: [A, B], endUserCcs: [CC] }, { ticketId: 171, address: A })).toBe(
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Afrit sent á:\n' +
      `- ${CC}\n` +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n- #171 (' + A + ')'
    )
  })

  it('emits no CC heading and no extra blank line when endUserCcs is empty', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [] }, { ticketId: 9, address: A })
    expect(note).toBe(`Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n- ${A}\n\nÞetta erindi varð einnig til sem miði:\n- #9 (${A})`)
    expect(note).not.toContain('Afrit sent á:')
    expect(note).not.toContain('\n\n\n')
  })

  it('has no trailing newline', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [CC] }, { ticketId: 1, address: A })
    expect(note.endsWith('\n')).toBe(false)
  })

  it('round-trips the Icelandic characters in its own headings', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [CC] }, { ticketId: 1, address: A })
    // ó, þ and í all come from the recipient heading ("þjónustunetfang í Zendesk").
    // ð left the headings with the 2026-07-28 rewording; it is still covered by
    // the failure-detail round-trip case below.
    for (const ch of ['ó', 'þ', 'í']) {
      expect(note).toContain(ch)
    }
    expect(note.slice(0, 65)).toBe('Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:')
    expect(note).toContain('\nAfrit sent á:\n')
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
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${B} (varanleg villa frá Zendesk: þðæöáíóú)`
    )
  })

  it('carries no English heading and no To/Cc grouping', () => {
    const note = composeSplitNote({ serviceAddresses: [A, B], endUserCcs: [CC] }, { ticketId: 171, address: A })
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
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n' +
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
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      '\n' +
      'Afrit sent á:\n' +
      `- ${CC}\n` +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n' +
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
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n' +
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
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${B} (varanleg villa frá Zendesk: HTTP 422)`
    )
  })

  it('emits no "Þetta erindi varð einnig til sem miði:" heading when nothing was created', () => {
    const note = composeOriginNote(
      { serviceAddresses: [A], endUserCcs: [] },
      [],
      [{ address: B, reason: 'fanout_capped' }]
    )
    expect(note).toBe(
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${B} (fjöldatakmörkum náð)`
    )
    expect(note).not.toContain('Þetta erindi varð einnig til sem miði:')
  })

  it('carries no origin reference — it is on the split note only', () => {
    const note = composeOriginNote({ serviceAddresses: [A], endUserCcs: [] }, [{ ticketId: 1, address: A }], [])
    expect(note).not.toContain('Upprunalegt erindi')  // heading is gone by design (2026-07-28)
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

describe('the viðhengi block (Phase 11)', () => {
  const capped = { filename: 'umsókn.pdf', reason: 'attachment_capped' as const }
  const failedFile = { filename: 'fylgiskjal.docx', reason: 'attachment_failed' as const }

  it('maps the two attachment reasons to their exact Icelandic labels', () => {
    expect(ATTACHMENT_FAILURE_LABELS).toEqual({
      attachment_capped: 'viðhengi yfir mörkum',
      attachment_failed: 'viðhengi tókst ekki að afrita',
    })
  })

  it('leaves composeSplitNote byte-identical when the parameter is omitted or empty', () => {
    const args = [{ serviceAddresses: [A, B], endUserCcs: [CC] }, { ticketId: 171, address: A }] as const
    expect(composeSplitNote(...args, [])).toBe(composeSplitNote(...args))
    expect(composeSplitNote(...args)).toBe(
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Afrit sent á:\n' +
      `- ${CC}\n` +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n' +
      `- #171 (${A})`
    )
  })

  it('leaves composeOriginNote byte-identical when the parameter is omitted or empty', () => {
    const args = [
      { serviceAddresses: [A], endUserCcs: [] },
      [{ ticketId: 900, address: B }],
      [{ address: B, reason: 'brand_unresolved' as const }],
    ] as const
    expect(composeOriginNote(...args, [])).toBe(composeOriginNote(...args))
  })

  it('places the block between the recipients and the origin reference on the split note', () => {
    expect(
      composeSplitNote({ serviceAddresses: [A], endUserCcs: [] }, { ticketId: 171, address: A }, [capped, failedFile])
    ).toBe(
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      '\n' +
      'Viðhengi sem fylgdu ekki með:\n' +
      '- umsókn.pdf (viðhengi yfir mörkum)\n' +
      '- fylgiskjal.docx (viðhengi tókst ekki að afrita)\n' +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n- #171 (' + A + ')'
    )
  })

  it('appends the detail after the label when one is supplied', () => {
    expect(
      composeSplitNote({ serviceAddresses: [A], endUserCcs: [] }, { ticketId: 9, address: A }, [
        { filename: 'stórt.pdf', reason: 'attachment_failed', detail: 'download status 404' },
      ])
    ).toBe(
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      '\n' +
      'Viðhengi sem fylgdu ekki með:\n' +
      '- stórt.pdf (viðhengi tókst ekki að afrita: download status 404)\n' +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n' +
      `- #9 (${A})`
    )
  })

  it('places the block last on the origin note, after created and failed', () => {
    expect(
      composeOriginNote(
        { serviceAddresses: [A, B], endUserCcs: [] },
        [{ ticketId: 900, address: B }],
        [{ address: A, reason: 'fanout_capped' }],
        [capped]
      )
    ).toBe(
      'Þetta erindi var sent á fleiri en eitt þjónustunetfang í Zendesk:\n' +
      `- ${A}\n` +
      `- ${B}\n` +
      '\n' +
      'Þetta erindi varð einnig til sem miði:\n' +
      `- #900 (${B})\n` +
      '\n' +
      'Ekki tókst að stofna erindi fyrir:\n' +
      `- ${A} (fjöldatakmörkum náð)\n` +
      '\n' +
      'Viðhengi sem fylgdu ekki með:\n' +
      '- umsókn.pdf (viðhengi yfir mörkum)'
    )
  })

  it('emits no heading when the list is empty and no triple newline anywhere', () => {
    const note = composeOriginNote(
      { serviceAddresses: [A], endUserCcs: [] },
      [{ ticketId: 1, address: A }],
      [],
      []
    )
    expect(note).not.toContain('Viðhengi sem fylgdu ekki með:')
    expect(note).not.toContain('\n\n\n')
    expect(note.endsWith('\n')).toBe(false)
  })

  it('round-trips every Icelandic character in the heading and both labels', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [] }, { ticketId: 1, address: A }, [capped, failedFile])
    expect(note).toContain('Viðhengi sem fylgdu ekki með:')
    expect(note).toContain('viðhengi yfir mörkum')
    expect(note).toContain('viðhengi tókst ekki að afrita')
    expect(note).not.toMatch(/Attachments/)
    expect(note).not.toMatch(/vidhengi/)
  })

  it('passes an Icelandic filename through unmangled', () => {
    const note = composeSplitNote({ serviceAddresses: [A], endUserCcs: [] }, { ticketId: 1, address: A }, [
      { filename: 'þðæöáíóú.pdf', reason: 'attachment_capped' },
    ])
    expect(note).toContain('- þðæöáíóú.pdf (viðhengi yfir mörkum)')
  })
})
