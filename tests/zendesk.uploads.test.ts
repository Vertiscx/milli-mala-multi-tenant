/**
 * The wire contract of `uploadAttachment`, and the three `fetchAttachments`
 * defects Phase 11 fixes (ATT-01, ATT-02, LD-04, LD-06).
 *
 * WHY a separate file from `tests/zendesk.test.ts`: that file pins the
 * pre-Phase-11 behaviour and must stay byte-unchanged, because "the fixes are
 * additive" is only a claim until an untouched suite proves it.
 *
 * The timeout assertions go through `AbortSignal.timeout` rather than a
 * `fetchWithTimeout` mock: the timeout is applied inside the shared seam, so
 * the abort signal's construction argument is the only place the effective
 * per-call ceiling is observable from outside.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ZendeskClient } from '../src/platform/zendesk.js'

global.fetch = vi.fn() as unknown as typeof fetch

const fetchMock = () => global.fetch as unknown as ReturnType<typeof vi.fn>

let timeoutSpy: ReturnType<typeof vi.spyOn>

/** The ms values handed to `AbortSignal.timeout`, in call order. */
const timeoutArgs = (): number[] => timeoutSpy.mock.calls.map(c => c[0] as number)

const att = (i: number, name: string, extra: Record<string, unknown> = {}) => ({
  id: i,
  file_name: name,
  content_url: `https://test-subdomain.zendesk.com/attachments/${i}`,
  content_type: 'application/octet-stream',
  size: 8,
  ...extra,
})

const comments = (...attachments: unknown[]) => [{ id: 1, attachments }] as never

describe('ZendeskClient.uploadAttachment', () => {
  let client: ZendeskClient

  beforeEach(() => {
    vi.resetAllMocks()
    timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    client = new ZendeskClient('test-subdomain', 'test-token', 'test@example.com')
  })

  afterEach(() => {
    timeoutSpy.mockRestore()
  })

  const okUpload = (token = 'tok-1') =>
    fetchMock().mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ upload: { token } }) })

  it('POSTs the raw Buffer to /uploads.json under the file real MIME type', async () => {
    okUpload()
    const data = Buffer.from('%PDF-1.4 fake')

    const token = await client.uploadAttachment(data, 'umsókn.pdf', 'application/pdf')

    expect(token).toBe('tok-1')
    const [url, init] = fetchMock().mock.calls[0]
    expect(url).toBe('https://test-subdomain.zendesk.com/api/v2/uploads.json?filename=ums%C3%B3kn.pdf')
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/pdf')
    expect(init.headers['Authorization']).toBe(`Basic ${client.auth}`)
    // The body is the Buffer itself — not JSON, not multipart.
    expect(init.body).toBe(data)
    expect(Buffer.isBuffer(init.body)).toBe(true)
    expect(typeof init.body).not.toBe('string')
    expect(JSON.stringify(init.body)).not.toBe(JSON.stringify(JSON.stringify(data)))
  })

  it('never sends a multipart or JSON envelope', async () => {
    okUpload()
    await client.uploadAttachment(Buffer.from('x'), 'a.txt', 'text/plain')
    const init = fetchMock().mock.calls[0][1]
    expect(String(init.headers['Content-Type'])).not.toContain('multipart')
    expect(String(init.headers['Content-Type'])).not.toContain('application/json')
  })

  it('joins a second file to the same upload by passing the first token', async () => {
    okUpload('tok-1')
    await client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain', { token: 'a b/c' })
    const [url] = fetchMock().mock.calls[0]
    expect(url).toBe(
      'https://test-subdomain.zendesk.com/api/v2/uploads.json?filename=b.txt&token=a%20b%2Fc'
    )
  })

  it('omits the token parameter entirely when no token is supplied', async () => {
    okUpload()
    await client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain')
    expect(fetchMock().mock.calls[0][0]).not.toContain('token=')
  })

  it('resolves upload.token from the response body', async () => {
    okUpload('hX0TsMPY8sDHrpmnUtDFqqNtJ')
    await expect(client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain'))
      .resolves.toBe('hX0TsMPY8sDHrpmnUtDFqqNtJ')
  })

  it('throws on a 200 whose body carries no upload token', async () => {
    fetchMock().mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ upload: {} }) })
    await expect(client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain'))
      .rejects.toThrow(/no token/i)
  })

  it('throws on a 200 with no upload object at all', async () => {
    fetchMock().mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({}) })
    await expect(client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain'))
      .rejects.toThrow(/no token/i)
  })

  it('throws the shared Zendesk API error shape on a non-2xx', async () => {
    fetchMock().mockResolvedValueOnce({
      ok: false, status: 422, statusText: '', text: async () => '{"error":"TooLarge"}'
    })
    await expect(client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain'))
      .rejects.toThrow('Zendesk API error: 422 - {"error":"TooLarge"}')
  })

  it('forwards an explicit timeoutMs to the shared timeout seam', async () => {
    okUpload()
    await client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain', { timeoutMs: 4321 })
    expect(timeoutArgs()).toEqual([4321])
  })

  it('leaves the 30 s default in force when timeoutMs is omitted', async () => {
    okUpload()
    await client.uploadAttachment(Buffer.from('b'), 'b.txt', 'text/plain')
    expect(timeoutArgs()).toEqual([30_000])
  })
})

describe('ZendeskClient.fetchAttachments — per-download timeout (defect 1)', () => {
  let client: ZendeskClient

  beforeEach(() => {
    vi.resetAllMocks()
    timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    client = new ZendeskClient('test-subdomain', 'test-token', 'test@example.com')
  })

  afterEach(() => timeoutSpy.mockRestore())

  it('forwards timeoutMs to EVERY per-file download', async () => {
    fetchMock()
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })

    await client.fetchAttachments(comments(att(1, 'a.bin'), att(2, 'b.bin')), { timeoutMs: 1234 })

    expect(fetchMock()).toHaveBeenCalledTimes(2)
    expect(timeoutArgs()).toEqual([1234, 1234])
  })

  it('leaves the 30 s default in force when timeoutMs is omitted', async () => {
    fetchMock().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })
    await client.fetchAttachments(comments(att(1, 'a.bin')))
    expect(timeoutArgs()).toEqual([30_000])
  })
})

describe('ZendeskClient.fetchAttachments — pre-download size check (defect 2)', () => {
  let client: ZendeskClient

  beforeEach(() => {
    vi.resetAllMocks()
    client = new ZendeskClient('test-subdomain', 'test-token', 'test@example.com')
  })

  it('puts ZERO bytes on the wire for a file whose declared size breaks the cap', async () => {
    const result = await client.fetchAttachments(
      comments(att(1, 'big.bin', { size: 999 }), att(2, 'after.bin', { size: 999 })),
      { maxTotalBytes: 10 }
    )

    expect(fetchMock()).toHaveBeenCalledTimes(0)
    expect(result).toEqual([])
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'big.bin', reason: 'total size limit reached' },
      { filename: 'after.bin', reason: 'total size limit reached' },
    ])
  })

  it('composes the declared size with bytes already accumulated', async () => {
    fetchMock().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(5) })

    const result = await client.fetchAttachments(
      comments(att(1, 'small.bin', { size: 5 }), att(2, 'big.bin', { size: 999 })),
      { maxTotalBytes: 10 }
    )

    expect(fetchMock()).toHaveBeenCalledTimes(1)
    expect(result).toHaveLength(1)
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'big.bin', reason: 'total size limit reached' },
    ])
  })

  it('treats an absent declared size as 0 and falls through to the post-download backstop', async () => {
    fetchMock().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(999) })
    const noSize = att(1, 'undeclared.bin') as Record<string, unknown>
    delete noSize.size

    const result = await client.fetchAttachments(comments(noSize), { maxTotalBytes: 10 })

    // The pre-check must not compare against NaN: the download DOES happen,
    // and the post-download backstop is what catches the under-declaration.
    expect(fetchMock()).toHaveBeenCalledTimes(1)
    expect(result).toEqual([])
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'undeclared.bin', reason: 'total size limit reached' },
    ])
  })

  it('keeps the post-download backstop for an under-declared size', async () => {
    fetchMock().mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(999) })

    const result = await client.fetchAttachments(
      comments(att(1, 'liar.bin', { size: 1 })),
      { maxTotalBytes: 10 }
    )

    expect(fetchMock()).toHaveBeenCalledTimes(1)
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'liar.bin', reason: 'total size limit reached' },
    ])
  })

  it('classifies a hostile URL as a URL problem, not a size problem', async () => {
    const result = await client.fetchAttachments(
      comments(
        att(1, 'evil.bin', { content_url: 'https://evil-zendesk.com/attachments/1', size: 999 }),
        att(2, 'http.bin', { content_url: 'http://test-subdomain.zendesk.com/attachments/2', size: 999 })
      ),
      { maxTotalBytes: 10 }
    )

    expect(fetchMock()).toHaveBeenCalledTimes(0)
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'evil.bin', reason: 'non-Zendesk URL' },
      { filename: 'http.bin', reason: 'non-HTTPS URL' },
    ])
  })
})

describe('ZendeskClient.fetchAttachments — aggregate budget (defect 3)', () => {
  let client: ZendeskClient

  beforeEach(() => {
    vi.resetAllMocks()
    timeoutSpy = vi.spyOn(AbortSignal, 'timeout')
    client = new ZendeskClient('test-subdomain', 'test-token', 'test@example.com')
  })

  afterEach(() => timeoutSpy.mockRestore())

  const okDownload = () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) })

  it('re-derives the per-file timeout from the CURRENT budget before every download', async () => {
    fetchMock()
      .mockResolvedValueOnce(okDownload())
      .mockResolvedValueOnce(okDownload())
      .mockResolvedValueOnce(okDownload())
    const budget = [5000, 3000, 1000]
    let i = 0

    await client.fetchAttachments(
      comments(att(1, 'a.bin'), att(2, 'b.bin'), att(3, 'c.bin')),
      { timeoutMs: 10_000, remainingMs: () => budget[i++] }
    )

    expect(timeoutArgs()).toEqual([5000, 3000, 1000])
  })

  it('never hands the seam a value above the caller per-call ceiling', async () => {
    fetchMock().mockResolvedValueOnce(okDownload())
    await client.fetchAttachments(comments(att(1, 'a.bin')), {
      timeoutMs: 1500, remainingMs: () => 8000,
    })
    expect(timeoutArgs()).toEqual([1500])
  })

  it('clamps a nearly-spent budget to 1 ms rather than aborting immediately', async () => {
    fetchMock().mockResolvedValueOnce(okDownload())
    await client.fetchAttachments(comments(att(1, 'a.bin')), { remainingMs: () => 0.4 })
    expect(timeoutArgs()).toEqual([1])
  })

  it('stops the loop when the injected clock runs the budget to zero mid-way', async () => {
    fetchMock()
      .mockResolvedValueOnce(okDownload())
      .mockResolvedValueOnce(okDownload())
    const budget = [5000, 4000, 0, 0, 0]
    let i = 0

    const result = await client.fetchAttachments(
      comments(att(1, 'a'), att(2, 'b'), att(3, 'c'), att(4, 'd'), att(5, 'e')),
      { remainingMs: () => budget[i++] }
    )

    expect(fetchMock()).toHaveBeenCalledTimes(2)
    expect(result).toHaveLength(2)
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'c', reason: 'download budget exhausted' },
      { filename: 'd', reason: 'download budget exhausted' },
      { filename: 'e', reason: 'download budget exhausted' },
    ])
  })

  it('downloads nothing at all when the budget is already spent on the first file', async () => {
    const result = await client.fetchAttachments(
      comments(att(1, 'a'), att(2, 'b')),
      { remainingMs: () => -5 }
    )

    expect(fetchMock()).toHaveBeenCalledTimes(0)
    expect(result).toEqual([])
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'a', reason: 'download budget exhausted' },
      { filename: 'b', reason: 'download budget exhausted' },
    ])
  })

  it('leaves the loop exactly as it is today when remainingMs is omitted', async () => {
    fetchMock()
      .mockResolvedValueOnce(okDownload())
      .mockResolvedValueOnce(okDownload())

    const result = await client.fetchAttachments(comments(att(1, 'a'), att(2, 'b')))

    expect(fetchMock()).toHaveBeenCalledTimes(2)
    expect(result).toHaveLength(2)
    expect((result as never as { failed: unknown[] }).failed).toEqual([])
    expect(timeoutArgs()).toEqual([30_000, 30_000])
  })

  it('keeps the maxFiles early exit ahead of the budget check', async () => {
    fetchMock().mockResolvedValueOnce(okDownload())

    const result = await client.fetchAttachments(
      comments(att(1, 'a'), att(2, 'b')),
      { maxFiles: 1, remainingMs: () => 5000 }
    )

    expect(fetchMock()).toHaveBeenCalledTimes(1)
    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'b', reason: 'file count limit reached' },
    ])
  })

  it('still records a thrown download as a download error under a live budget', async () => {
    fetchMock().mockRejectedValueOnce(new Error('network down'))

    const result = await client.fetchAttachments(
      comments(att(1, 'oops.bin')),
      { remainingMs: () => 5000 }
    )

    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'oops.bin', reason: 'download error' },
    ])
  })

  it('still records a non-OK download status under a live budget', async () => {
    fetchMock().mockResolvedValueOnce({ ok: false, status: 404 })

    const result = await client.fetchAttachments(
      comments(att(1, 'gone.bin')),
      { remainingMs: () => 5000 }
    )

    expect((result as never as { failed: unknown[] }).failed).toEqual([
      { filename: 'gone.bin', reason: 'download status 404' },
    ])
  })
})
