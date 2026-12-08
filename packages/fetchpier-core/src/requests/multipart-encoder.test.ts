import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fs, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { MultipartFilePart, MultipartPart, MultipartTextPart } from '@shared/types'
import { encodeContentDisposition, encodeMultipart, generateBoundary } from './multipart-encoder'
import { stageBinary } from './binary-store'

function textPart(
  name: string,
  value: string,
  overrides: Partial<MultipartTextPart> = {}
): MultipartTextPart {
  return { kind: 'text', id: `t-${name}`, name, value, ...overrides }
}

async function stagedFilePart(
  workspacePath: string,
  name: string,
  filename: string,
  content: Buffer | string,
  overrides: Partial<MultipartFilePart> = {}
): Promise<MultipartFilePart> {
  const src = join(workspacePath, filename)
  await fs.writeFile(src, content)
  const staged = await stageBinary(workspacePath, src)
  return {
    kind: 'file',
    id: `f-${name}`,
    name,
    file: {
      ref: staged.ref,
      originalName: staged.originalName,
      sizeBytes: staged.sizeBytes,
      mimeType: staged.mimeType
    },
    ...overrides
  }
}

describe('multipart-encoder', () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'core-mp-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  describe('generateBoundary', () => {
    it('emits a fetchpier- prefixed boundary with sufficient entropy', () => {
      const b = generateBoundary()
      expect(b.startsWith('fetchpier-')).toBe(true)
      // 32 random bytes → base64url ≈ 43 chars. Total ≥ 50.
      expect(b.length).toBeGreaterThanOrEqual(50)
      // RFC 2046 bcharsnospace: alnum, -, _ (base64url alphabet).
      expect(b).toMatch(/^fetchpier-[A-Za-z0-9_-]+$/)
    })

    it('never returns a value containing "--"', () => {
      for (let i = 0; i < 200; i += 1) {
        expect(generateBoundary().includes('--')).toBe(false)
      }
    })

    it('returns distinct boundaries (probabilistically) across calls', () => {
      const a = generateBoundary()
      const b = generateBoundary()
      expect(a).not.toBe(b)
    })
  })

  describe('encodeContentDisposition', () => {
    it('emits form-data; name="..." for a text part', () => {
      const p = textPart('field1', 'value')
      expect(encodeContentDisposition(p)).toBe('form-data; name="field1"')
    })

    it('escapes quotes and backslashes in the name', () => {
      const p = textPart('he said "hi" \\path', 'value')
      expect(encodeContentDisposition(p)).toBe('form-data; name="he said \\"hi\\" \\\\path"')
    })

    it('emits ASCII filename for safe wire-filename', async () => {
      const p = await stagedFilePart(dir, 'photo', 'beach.jpg', 'x')
      expect(encodeContentDisposition(p, 'beach.jpg')).toBe(
        'form-data; name="photo"; filename="beach.jpg"'
      )
    })

    // ISS-0066: RFC 7578 §4.2 forbids `filename*` in multipart/form-data; the
    // file name goes as is, in UTF-8, in a single `filename=` parameter.
    it.each([
      ['a Latin name', 'informe-año.pdf', 'informe-año.pdf'],
      ['a CJK name', '報告書.pdf', '報告書.pdf'],
      ['an astral (emoji) name', '📄 notes.txt', '📄 notes.txt'],
      ['a double quote, as %22', 'odd"name.jpg', 'odd%22name.jpg'],
      ['a backslash, quoted-string escaped', 'a\\b.jpg', 'a\\\\b.jpg'],
      ['a trailing backslash, kept off the closing quote', 'end\\', 'end\\\\'],
      ['a percent sign, as is', '100%.txt', '100%.txt'],
      ['non-ASCII and quotes together', 'año "final".pdf', 'año %22final%22.pdf']
    ])('sends %s in one filename= parameter (ISS-0066)', (_label, wire, expected) => {
      const p: MultipartFilePart = {
        kind: 'file',
        id: 'f-x',
        name: 'doc',
        file: { ref: 'a'.repeat(64) + '__x', originalName: 'x', sizeBytes: 0, mimeType: '' }
      }
      expect(encodeContentDisposition(p, wire)).toBe(
        `form-data; name="doc"; filename="${expected}"`
      )
    })

    it('throws MULTIPART_INVALID_PART when the part name contains CR/LF', () => {
      expect(() => encodeContentDisposition(textPart('bad\rname', 'v'))).toThrow(/CR or LF/)
      expect(() => encodeContentDisposition(textPart('bad\nname', 'v'))).toThrow(/CR or LF/)
    })

    it('throws MULTIPART_INVALID_PART when filename contains CR/LF', async () => {
      const p = await stagedFilePart(dir, 'f', 'a.jpg', 'x')
      expect(() => encodeContentDisposition(p, 'bad\rname')).toThrow(/CR or LF/)
    })
  })

  describe('encodeMultipart', () => {
    async function decodeBody(buf: Buffer): Promise<string> {
      return buf.toString('utf8')
    }

    it('encodes a single text part with the closing boundary', async () => {
      const parts: MultipartPart[] = [textPart('field', 'hello')]
      const { contentType, body, boundary } = await encodeMultipart(parts, { workspacePath: dir })
      expect(contentType).toBe(`multipart/form-data; boundary=${boundary}`)
      const text = await decodeBody(body)
      expect(text).toBe(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="field"\r\n` +
          `\r\n` +
          `hello\r\n` +
          `--${boundary}--\r\n`
      )
    })

    it('skips disabled parts (CA-12)', async () => {
      const parts: MultipartPart[] = [
        textPart('keep', 'yes'),
        textPart('skip', 'no', { disabled: true })
      ]
      const { body, boundary } = await encodeMultipart(parts, { workspacePath: dir })
      const text = await decodeBody(body)
      expect(text).toContain(`name="keep"`)
      expect(text).not.toContain(`name="skip"`)
      expect(text).toContain(`--${boundary}--\r\n`)
    })

    it('emits Content-Type when set on a text part, otherwise omits it', async () => {
      const parts: MultipartPart[] = [
        textPart('plain', 'aaa'),
        textPart('json', '{}', { contentType: 'application/json' })
      ]
      const { body } = await encodeMultipart(parts, { workspacePath: dir })
      const text = await decodeBody(body)
      const plainBlock = text.split(/(?:--[A-Za-z0-9_-]+\r\n)|(?:--[A-Za-z0-9_-]+--\r\n)/)[1]
      const jsonBlock = text.split(/(?:--[A-Za-z0-9_-]+\r\n)|(?:--[A-Za-z0-9_-]+--\r\n)/)[2]
      expect(plainBlock).not.toContain('Content-Type:')
      expect(jsonBlock).toContain('Content-Type: application/json')
    })

    it('reads file bytes and emits with the staged mime as Content-Type (file part)', async () => {
      const filePart = await stagedFilePart(dir, 'photo', 'a.jpg', Buffer.from([0x01, 0x02, 0x03]))
      const { body, boundary } = await encodeMultipart([filePart], { workspacePath: dir })
      const expected = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\n` +
            `Content-Disposition: form-data; name="photo"; filename="a.jpg"\r\n` +
            `Content-Type: image/jpeg\r\n` +
            `\r\n`,
          'utf8'
        ),
        Buffer.from([0x01, 0x02, 0x03]),
        Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
      ])
      expect(body.equals(expected)).toBe(true)
    })

    it('overrides Content-Type for a file part when explicitly set', async () => {
      const fp = await stagedFilePart(dir, 'doc', 'a.bin', 'xy', { contentType: 'custom/foo' })
      const { body } = await encodeMultipart([fp], { workspacePath: dir })
      expect(body.toString('utf8')).toContain('Content-Type: custom/foo')
    })

    it('falls back to application/octet-stream when neither override nor mime is set', async () => {
      const fp: MultipartFilePart = {
        kind: 'file',
        id: 'x',
        name: 'doc',
        file: {
          ref: 'a'.repeat(64) + '__unknown',
          originalName: 'unknown',
          sizeBytes: 0,
          mimeType: ''
        }
      }
      // Stage by hand to match the ref above.
      await fs.mkdir(join(dir, 'requests', '.files'), { recursive: true })
      await fs.writeFile(join(dir, 'requests', '.files', fp.file.ref), Buffer.alloc(0))
      const { body } = await encodeMultipart([fp], { workspacePath: dir })
      expect(body.toString('utf8')).toContain('Content-Type: application/octet-stream')
    })

    it('sends a non-ASCII wire-filename as UTF-8 bytes, without filename* (CA-09, ISS-0066)', async () => {
      const fp = await stagedFilePart(dir, 'photo', 'cafe.jpg', 'x', { filename: 'café 報告.jpg' })
      const { body } = await encodeMultipart([fp], { workspacePath: dir })
      expect(body.includes(Buffer.from('; filename="café 報告.jpg"\r\n', 'utf8'))).toBe(true)
      expect(body.toString('utf8')).not.toContain('filename*')
    })

    it('sends a staged non-ASCII original name the same way when no override is set (ISS-0066)', async () => {
      const fp = await stagedFilePart(dir, 'photo', 'informe-año.pdf', 'x')
      const { body } = await encodeMultipart([fp], { workspacePath: dir })
      expect(body.toString('utf8')).toContain(
        'Content-Disposition: form-data; name="photo"; filename="informe-año.pdf"\r\n'
      )
    })

    it('uses the overridden filename when set, else the staged original', async () => {
      const fp = await stagedFilePart(dir, 'photo', 'a.jpg', 'x', { filename: 'pretty.jpg' })
      const { body } = await encodeMultipart([fp], { workspacePath: dir })
      expect(body.toString('utf8')).toContain('filename="pretty.jpg"')
    })

    it('encodes multi-file under the same name (one marker per file)', async () => {
      const f1 = await stagedFilePart(dir, 'photo', 'a.jpg', 'A')
      const f2 = await stagedFilePart(dir, 'photo', 'b.jpg', 'B')
      const { body } = await encodeMultipart([f1, f2], { workspacePath: dir })
      const text = body.toString('utf8')
      const matches = text.match(/name="photo"/g)
      expect(matches?.length).toBe(2)
    })

    it('produces a minimal body for an empty parts list (closing boundary only)', async () => {
      const { body, boundary } = await encodeMultipart([], { workspacePath: dir })
      expect(body.toString('utf8')).toBe(`--${boundary}--\r\n`)
    })

    it('respects an overridden boundary (used for desktop/CLI parity tests)', async () => {
      const fixed = 'fetchpier-fixed-for-tests'
      const { boundary, contentType } = await encodeMultipart([textPart('a', 'b')], {
        workspacePath: dir,
        boundary: fixed
      })
      expect(boundary).toBe(fixed)
      expect(contentType).toBe(`multipart/form-data; boundary=${fixed}`)
    })

    it('rejects an overridden boundary that collides with a part body', async () => {
      const colliding = 'fetchpier-COLLIDE'
      const parts: MultipartPart[] = [textPart('x', `before--${colliding}after`)]
      await expect(
        encodeMultipart(parts, { workspacePath: dir, boundary: colliding })
      ).rejects.toThrow(/BOUNDARY_COLLISION|appears as/)
    })

    it('throws MULTIPART_FILE_MISSING when a file part references an unknown ref', async () => {
      const fp: MultipartFilePart = {
        kind: 'file',
        id: 'x',
        name: 'doc',
        file: {
          ref: 'b'.repeat(64) + '__nope.bin',
          originalName: 'nope.bin',
          sizeBytes: 0,
          mimeType: ''
        }
      }
      await expect(encodeMultipart([fp], { workspacePath: dir })).rejects.toThrow(/missing file/)
    })
  })
})
