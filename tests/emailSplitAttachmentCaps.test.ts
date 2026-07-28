/**
 * The attachment caps (ATT-02, LD-03) and the download-failure classifier.
 *
 * Every case passes an EXPLICIT env record. `process.env` is never mutated:
 * these caps decide how many bytes one webhook may move inside a ~9 s budget,
 * and a test that leaks a cap into a sibling suite would be testing the leak.
 */

import { describe, it, expect } from 'vitest'
import {
  DEFAULT_MAX_ATTACHMENT_FILES,
  DEFAULT_MAX_ATTACHMENT_BYTES,
  loadAttachmentCaps,
  classifyDownloadFailure,
} from '../src/services/email/inspectors/ticketSplit/attachments.js'

describe('loadAttachmentCaps', () => {
  it('defaults to 8 files and 5 MB', () => {
    expect(loadAttachmentCaps({})).toEqual({ maxFiles: 8, maxTotalBytes: 5_242_880 })
  })

  it('exports those defaults as named constants', () => {
    expect(DEFAULT_MAX_ATTACHMENT_FILES).toBe(8)
    expect(DEFAULT_MAX_ATTACHMENT_BYTES).toBe(5_242_880)
    expect(loadAttachmentCaps({})).toEqual({
      maxFiles: DEFAULT_MAX_ATTACHMENT_FILES,
      maxTotalBytes: DEFAULT_MAX_ATTACHMENT_BYTES,
    })
  })

  it('overrides the file cap independently of the byte cap', () => {
    expect(loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_FILES: '3' })).toEqual({
      maxFiles: 3, maxTotalBytes: DEFAULT_MAX_ATTACHMENT_BYTES,
    })
  })

  it('overrides the byte cap independently of the file cap', () => {
    expect(loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_BYTES: '1048576' })).toEqual({
      maxFiles: DEFAULT_MAX_ATTACHMENT_FILES, maxTotalBytes: 1_048_576,
    })
  })

  it('overrides both at once', () => {
    expect(loadAttachmentCaps({
      EMAIL_SPLIT_MAX_ATTACHMENT_FILES: '2',
      EMAIL_SPLIT_MAX_ATTACHMENT_BYTES: '4096',
    })).toEqual({ maxFiles: 2, maxTotalBytes: 4096 })
  })

  it('tolerates surrounding whitespace on a valid value', () => {
    expect(loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_FILES: ' 4 ' }).maxFiles).toBe(4)
  })

  for (const bad of ['8x', 'eight', '1.5', '0x8', '', '   ', '0', '-1', '+3']) {
    it(`throws on the file cap value ${JSON.stringify(bad)}, naming the variable`, () => {
      expect(() => loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_FILES: bad }))
        .toThrow(/EMAIL_SPLIT_MAX_ATTACHMENT_FILES/)
    })

    it(`throws on the byte cap value ${JSON.stringify(bad)}, naming the variable`, () => {
      expect(() => loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_BYTES: bad }))
        .toThrow(/EMAIL_SPLIT_MAX_ATTACHMENT_BYTES/)
    })
  }

  it('refuses a file cap of 10 and states the rate-limit reason', () => {
    expect(() => loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_FILES: '10' }))
      .toThrow(/10 requests per minute per upload/)
    expect(() => loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_FILES: '10' }))
      .toThrow(/EMAIL_SPLIT_MAX_ATTACHMENT_FILES/)
  })

  it('refuses anything above 10 as well', () => {
    expect(() => loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_FILES: '50' })).toThrow()
  })

  it('accepts 9 — the last value below the documented per-upload ceiling', () => {
    expect(loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_FILES: '9' }).maxFiles).toBe(9)
  })

  it('places no ceiling on the byte cap', () => {
    expect(loadAttachmentCaps({ EMAIL_SPLIT_MAX_ATTACHMENT_BYTES: '104857600' }).maxTotalBytes)
      .toBe(104_857_600)
  })

  it('does not read process.env when an explicit record is supplied', () => {
    // An env record that is empty must produce the defaults even if the real
    // process environment carries something else.
    expect(loadAttachmentCaps(Object.create(null) as Record<string, string | undefined>))
      .toEqual({ maxFiles: 8, maxTotalBytes: 5_242_880 })
  })
})

describe('classifyDownloadFailure', () => {
  it('maps the two cap reasons to attachment_capped', () => {
    expect(classifyDownloadFailure('file count limit reached')).toBe('attachment_capped')
    expect(classifyDownloadFailure('total size limit reached')).toBe('attachment_capped')
  })

  it('maps every transport reason to attachment_failed', () => {
    expect(classifyDownloadFailure('non-HTTPS URL')).toBe('attachment_failed')
    expect(classifyDownloadFailure('non-Zendesk URL')).toBe('attachment_failed')
    expect(classifyDownloadFailure('download status 404')).toBe('attachment_failed')
    expect(classifyDownloadFailure('download error')).toBe('attachment_failed')
  })

  it('maps a spent download budget to attachment_failed, not capped', () => {
    // The operator did not ask for this file to be dropped — we ran out of
    // time to fetch it. Naming it as "capped" would misreport the cause.
    expect(classifyDownloadFailure('download budget exhausted')).toBe('attachment_failed')
  })

  it('fails an unrecognised reason toward attachment_failed', () => {
    expect(classifyDownloadFailure('something nobody has written yet')).toBe('attachment_failed')
    expect(classifyDownloadFailure('')).toBe('attachment_failed')
  })
})
