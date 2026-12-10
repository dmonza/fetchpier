import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import {
  captureFromResponse as _captureFromResponse,
  clear as _clear,
  deleteJar as _deleteJar,
  getCookieHeaderFor as _getCookieHeaderFor,
  getMatchingCookies as _getMatchingCookies,
  list as _list,
  loadJar as _loadJar,
  matchesRequest,
  openCookieSession as _openCookieSession,
  remove as _remove,
  saveJar as _saveJar,
  update as _update,
  upsert as _upsert,
  CookieDomainInvalidError,
  CookieIdentityConflictError,
  CookieJarReadError,
  type CookieCaptureResult,
  type CookieSession
} from './cookie-jar'
import type { Cookie, CookieJar } from '@shared/types'

let workspaceDir = ''

// F5: the jar takes the workspace path explicitly (no singleton). These wrappers
// inject the per-test workspace dir so the existing call-sites stay unchanged.
const captureFromResponse = (
  envId: string,
  url: string,
  headers: string[]
): Promise<CookieCaptureResult> => _captureFromResponse(workspaceDir, envId, url, headers)

/**
 * REQ-0115: the parser is no longer part of the module's surface — a function
 * that hands back a cookie the jar would refuse, with no verdict attached, is
 * the shape that caused the defect. Behaviors that used to be asserted against
 * it are asserted here against what actually gets **stored**, which is the thing
 * that matters.
 *
 * Returns the single stored cookie, or null when the header was refused.
 */
async function captureOne(header: string, url: string): Promise<Cookie | null> {
  await clear('dev')
  const res = await _captureFromResponse(workspaceDir, 'dev', url, [header])
  return res.accepted[0] ?? null
}
const clear = (envId: string): Promise<void> => _clear(workspaceDir, envId)
const deleteJar = (envId: string): Promise<void> => _deleteJar(workspaceDir, envId)
const getCookieHeaderFor = (envId: string, url: string): Promise<string> =>
  _getCookieHeaderFor(workspaceDir, envId, url)
const getMatchingCookies = (envId: string, url: string): Promise<Cookie[]> =>
  _getMatchingCookies(workspaceDir, envId, url)
const list = (envId: string): Promise<Cookie[]> => _list(workspaceDir, envId)
const loadJar = (envId: string): Promise<CookieJar> => _loadJar(workspaceDir, envId)
const remove = (envId: string, cookieId: string): Promise<void> =>
  _remove(workspaceDir, envId, cookieId)
const saveJar = (jar: CookieJar): Promise<void> => _saveJar(workspaceDir, jar)
const update = (envId: string, cookieId: string, changes: Partial<Cookie>): Promise<Cookie> =>
  _update(workspaceDir, envId, cookieId, changes)
const upsert = (
  envId: string,
  cookie: Omit<Cookie, 'id' | 'createdAt' | 'updatedAt'>
): Promise<Cookie> => _upsert(workspaceDir, envId, cookie)
const openCookieSession = (envId: string): Promise<CookieSession> =>
  _openCookieSession(workspaceDir, envId)

beforeEach(async () => {
  workspaceDir = await fs.mkdtemp(join(tmpdir(), 'cookie-jar-test-'))
  // The jar lives inside its environment's folder, which is resolved from the
  // opaque identifier — so the environment has to exist for a jar to be
  // addressable at all. `dev` is a legacy-shaped environment (id === folder).
  const envDir = join(workspaceDir, 'environments', 'dev')
  await fs.mkdir(envDir, { recursive: true })
  await fs.writeFile(
    join(envDir, 'config.json'),
    JSON.stringify({ id: 'dev', name: 'dev', variables: {} })
  )
})

afterEach(async () => {
  await fs.rm(workspaceDir, { recursive: true, force: true })
})

function baseCookie(partial: Partial<Cookie> = {}): Cookie {
  return {
    id: 'id-1',
    name: 'a',
    value: 'b',
    domain: 'example.com',
    path: '/',
    expires: null,
    maxAge: null,
    secure: false,
    httpOnly: false,
    sameSite: null,
    hostOnly: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    source: 'manual',
    ...partial
  }
}

describe('Set-Cookie capture — attributes as stored', () => {
  it('stores name, value and every attribute', async () => {
    const stored = await captureOne(
      'sid=abc; Domain=example.com; Path=/app; Secure; HttpOnly; SameSite=Lax; Max-Age=3600',
      'https://api.example.com/app/list'
    )
    expect(stored).not.toBeNull()
    expect(stored!.name).toBe('sid')
    expect(stored!.value).toBe('abc')
    expect(stored!.domain).toBe('example.com')
    expect(stored!.path).toBe('/app')
    expect(stored!.secure).toBe(true)
    expect(stored!.httpOnly).toBe(true)
    expect(stored!.sameSite).toBe('Lax')
    expect(stored!.maxAge).toBe(3600)
    // An explicit Domain means the cookie also covers subdomains.
    expect(stored!.hostOnly).toBe(false)
  })

  it('strips a leading dot on Domain and keeps it a domain cookie', async () => {
    const stored = await captureOne('x=1; Domain=.example.com', 'https://example.com/')
    expect(stored!.domain).toBe('example.com')
    expect(stored!.hostOnly).toBe(false)
  })

  it('binds a cookie with no Domain attribute to the responding host', async () => {
    const stored = await captureOne('x=1', 'https://api.example.com/users/5')
    expect(stored!.domain).toBe('api.example.com')
    expect(stored!.hostOnly).toBe(true)
  })

  it('derives default-path from the request path', async () => {
    const stored = await captureOne('x=1', 'https://example.com/app/list')
    expect(stored!.path).toBe('/app')
  })

  it('refuses a header with no name=value pair', async () => {
    const res = await captureFromResponse('dev', 'https://example.com/', ['Secure; HttpOnly'])
    expect(res.accepted).toHaveLength(0)
    expect(res.rejected).toEqual([
      { name: 'Secure; HttpOnly', host: 'example.com', reason: 'MALFORMED' }
    ])
  })

  it('stores Expires as an ISO date', async () => {
    const stored = await captureOne(
      'x=1; Expires=Wed, 09 Jun 2027 10:18:14 GMT',
      'https://example.com/'
    )
    expect(stored!.expires).toBe(new Date('Wed, 09 Jun 2027 10:18:14 GMT').toISOString())
  })
})

describe('matchesRequest', () => {
  it('matches exact host-only cookie', () => {
    expect(
      matchesRequest(baseCookie({ domain: 'api.example.com' }), 'https://api.example.com/')
    ).toBe(true)
  })

  it('matches subdomain for domain-cookie', () => {
    // REQ-0115: reaching subdomains is now the `hostOnly: false` case only —
    // a cookie captured without a Domain attribute no longer leaks downward.
    expect(
      matchesRequest(
        baseCookie({ domain: 'example.com', hostOnly: false }),
        'https://api.example.com/'
      )
    ).toBe(true)
  })

  it('does not match unrelated domain', () => {
    expect(matchesRequest(baseCookie({ domain: 'foo.com' }), 'https://example.com/')).toBe(false)
  })

  it('matches path prefix', () => {
    expect(matchesRequest(baseCookie({ path: '/app' }), 'https://example.com/app/list')).toBe(true)
    expect(matchesRequest(baseCookie({ path: '/app' }), 'https://example.com/app')).toBe(true)
    expect(matchesRequest(baseCookie({ path: '/app' }), 'https://example.com/application')).toBe(
      false
    )
  })

  it('skips Secure cookie over HTTP', () => {
    expect(matchesRequest(baseCookie({ secure: true }), 'http://example.com/')).toBe(false)
    expect(matchesRequest(baseCookie({ secure: true }), 'https://example.com/')).toBe(true)
  })

  it('skips expired cookies', () => {
    const past = new Date(Date.now() - 10_000).toISOString()
    expect(matchesRequest(baseCookie({ expires: past }), 'https://example.com/')).toBe(false)
  })
})

describe('captureFromResponse (lazy file creation)', () => {
  it('creates the file only when a cookie is captured', async () => {
    const filePath = join(workspaceDir, 'environments', 'dev', '.state', 'cookies.json')
    await expect(fs.access(filePath)).rejects.toBeTruthy()

    await captureFromResponse('dev', 'https://api.example.com/login', ['sid=abc; Path=/'])
    const saved = JSON.parse(await fs.readFile(filePath, 'utf-8'))
    expect(saved.environmentId).toBe('dev')
    expect(saved.cookies).toHaveLength(1)
  })

  it('upserts by (name, domain, path) tuple', async () => {
    await captureFromResponse('dev', 'https://example.com/', ['sid=old; Path=/'])
    await captureFromResponse('dev', 'https://example.com/', ['sid=new; Path=/'])
    const cookies = await list('dev')
    expect(cookies).toHaveLength(1)
    expect(cookies[0].value).toBe('new')
  })
})

describe('getCookieHeaderFor', () => {
  it('returns empty string when no cookies match', async () => {
    const header = await getCookieHeaderFor('dev', 'https://example.com/')
    expect(header).toBe('')
  })

  it('concatenates matching cookies', async () => {
    await upsert('dev', {
      name: 'a',
      value: '1',
      domain: 'example.com',
      path: '/',
      expires: null,
      maxAge: null,
      secure: false,
      httpOnly: false,
      sameSite: null,
      hostOnly: true,
      source: 'manual'
    })
    await upsert('dev', {
      name: 'b',
      value: '2',
      domain: 'example.com',
      path: '/',
      expires: null,
      maxAge: null,
      secure: false,
      httpOnly: false,
      sameSite: null,
      hostOnly: true,
      source: 'manual'
    })
    const header = await getCookieHeaderFor('dev', 'https://example.com/')
    expect(header.split('; ').sort()).toEqual(['a=1', 'b=2'])
  })
})

describe('loadJar cleans expired cookies on read', () => {
  it('filters and persists cleaned jar', async () => {
    await upsert('dev', {
      name: 'old',
      value: '1',
      domain: 'example.com',
      path: '/',
      expires: new Date(Date.now() - 1000).toISOString(),
      maxAge: null,
      secure: false,
      httpOnly: false,
      sameSite: null,
      hostOnly: true,
      source: 'manual'
    })
    const jar = await loadJar('dev')
    expect(jar.cookies).toHaveLength(0)
  })
})

describe('clear', () => {
  it('deletes the jar file', async () => {
    await captureFromResponse('dev', 'https://example.com/', ['sid=abc'])
    await clear('dev')
    const matching = await getMatchingCookies('dev', 'https://example.com/')
    expect(matching).toHaveLength(0)
  })

  it('is idempotent when the file does not exist', async () => {
    await clear('dev')
    await clear('dev') // second call must not throw
  })
})

// ── Coverage-gap additions (REQ-0055 §4.3.2) ───────────────────────────────

describe('environment id safety', () => {
  // The identifier is opaque and is never a path segment: it is resolved to a
  // folder first, and a path-shaped identifier resolves to nothing. The jar is
  // therefore unreachable rather than escaping — the folder it would have
  // addressed is never built.
  it('rejects a path-shaped environment id without touching the filesystem', async () => {
    await expect(list('../escape')).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_FOUND' })
    await expect(captureFromResponse('a/b', 'https://x/', ['x=1'])).rejects.toMatchObject({
      code: 'ENVIRONMENT_NOT_FOUND'
    })
  })

  it('rejects an identifier no environment folder holds', async () => {
    await expect(list('ghost')).rejects.toMatchObject({ code: 'ENVIRONMENT_NOT_FOUND' })
  })
})

describe('Set-Cookie capture — RFC 6265 §5.2 edges', () => {
  const refused = async (header: string, url = 'https://example.com/'): Promise<boolean> => {
    await clear('dev')
    const res = await captureFromResponse('dev', url, [header])
    return res.accepted.length === 0
  }

  it('refuses a header with no name=value pair at all', async () => {
    expect(await refused('Secure; HttpOnly; SameSite=Strict')).toBe(true)
  })

  it('refuses a pair with an empty name', async () => {
    expect(await refused('=value; Path=/')).toBe(true)
  })

  it('refuses an empty header', async () => {
    expect(await refused('')).toBe(true)
    expect(await refused('   ')).toBe(true)
  })

  it('ignores a non-finite Max-Age', async () => {
    expect((await captureOne('x=1; Max-Age=NaN', 'https://example.com/'))!.maxAge).toBeNull()
  })

  it('ignores an unparseable Expires date', async () => {
    expect(
      (await captureOne('x=1; Expires=not-a-date', 'https://example.com/'))!.expires
    ).toBeNull()
  })

  it('lowercases the domain after stripping the leading dot', async () => {
    const stored = await captureOne('x=1; Domain=.EXAMPLE.com', 'https://example.com/')
    expect(stored!.domain).toBe('example.com')
  })

  it('falls back to the responding host when Domain is empty', async () => {
    const stored = await captureOne('x=1; Domain=', 'https://api.example.com/')
    expect(stored!.domain).toBe('api.example.com')
    expect(stored!.hostOnly).toBe(true)
  })

  it('falls back to the default path when the Path attribute is empty', async () => {
    const stored = await captureOne('x=1; Path=', 'https://example.com/app/')
    expect(stored!.path).toBe('/app')
  })

  it('default-path is "/" when the request path is the root', async () => {
    expect((await captureOne('x=1', 'https://example.com/'))!.path).toBe('/')
  })

  it('default-path strips the last path segment when nested', async () => {
    expect((await captureOne('x=1', 'https://example.com/a/b/c'))!.path).toBe('/a/b')
  })

  it('recognises the cross-site attribute case-insensitively', async () => {
    expect((await captureOne('x=1; SameSite=strict', 'https://example.com/'))!.sameSite).toBe(
      'Strict'
    )
    expect((await captureOne('x=1; SameSite=LAX', 'https://example.com/'))!.sameSite).toBe('Lax')
    expect((await captureOne('x=1; SameSite=None; Secure', 'https://example.com/'))!.sameSite).toBe(
      'None'
    )
  })

  it('ignores an unknown cross-site value', async () => {
    expect((await captureOne('x=1; SameSite=banana', 'https://example.com/'))!.sameSite).toBeNull()
  })

  it('captures nothing when the responding URL is unparseable', async () => {
    const res = await captureFromResponse('dev', 'not-a-url', ['x=1'])
    expect(res.accepted).toHaveLength(0)
    expect(res.rejected).toHaveLength(0)
  })

  it('ignores unknown attributes silently', async () => {
    const stored = await captureOne(
      'x=1; FunkyAttr=ignored; AnotherUnknown',
      'https://example.com/'
    )
    expect(stored!.value).toBe('1')
  })

  it('preserves an embedded "=" in the value', async () => {
    const stored = await captureOne('token=a=b=c; Path=/', 'https://example.com/')
    expect(stored!.value).toBe('a=b=c')
  })
})

describe('isExpired behaviour (observed via captureFromResponse and loadJar)', () => {
  it('Max-Age=0 cookie is treated as already expired and removed', async () => {
    await captureFromResponse('dev', 'https://example.com/', ['sid=abc; Max-Age=0; Path=/'])
    expect(await list('dev')).toHaveLength(0)
  })

  it('negative Max-Age expires the existing cookie tuple', async () => {
    await captureFromResponse('dev', 'https://example.com/', ['sid=keep; Path=/'])
    expect(await list('dev')).toHaveLength(1)
    await captureFromResponse('dev', 'https://example.com/', ['sid=gone; Max-Age=-10; Path=/'])
    expect(await list('dev')).toHaveLength(0)
  })

  it('Max-Age takes precedence over Expires', async () => {
    // Max-Age=3600 keeps the cookie alive even though Expires is in the past.
    await captureFromResponse('dev', 'https://example.com/', [
      'sid=alive; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'
    ])
    expect(await list('dev')).toHaveLength(1)
  })

  it('past Expires drops the cookie when Max-Age is absent', async () => {
    await captureFromResponse('dev', 'https://example.com/', [
      'sid=gone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'
    ])
    expect(await list('dev')).toHaveLength(0)
  })
})

describe('matchesRequest edges', () => {
  it('returns false for an unparseable request URL', () => {
    expect(matchesRequest(baseCookie(), 'not a url')).toBe(false)
  })

  it('rejects when path is a prefix but next char is not "/"', () => {
    // /app prefixes /application but the next char must be "/" for a path match.
    expect(matchesRequest(baseCookie({ path: '/app' }), 'https://example.com/application')).toBe(
      false
    )
  })

  it('matches when cookiePath ends in "/"', () => {
    expect(matchesRequest(baseCookie({ path: '/api/' }), 'https://example.com/api/users')).toBe(
      true
    )
  })
})

describe('captureFromResponse — additional paths', () => {
  it('reports nothing for empty headers without touching the filesystem', async () => {
    const result = await captureFromResponse('dev', 'https://example.com/', [])
    expect(result).toEqual({ accepted: [], rejected: [], crossSiteInsecure: [] })
    const filePath = join(workspaceDir, 'environments', 'dev', '.state', 'cookies.json')
    await expect(fs.access(filePath)).rejects.toBeTruthy()
  })

  it('keeps processing the remaining headers after a refusal', async () => {
    // The "continue on refusal" contract: one bad header must not cost the user
    // the good ones that shared the response.
    const result = await captureFromResponse('dev', 'https://example.com/', [
      'Secure; HttpOnly',
      'valid=ok; Path=/'
    ])
    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0].name).toBe('valid')
    expect(result.rejected).toHaveLength(1)
    expect(result.rejected[0].reason).toBe('MALFORMED')
  })

  it('removes a pre-existing cookie when the new header expires it', async () => {
    await captureFromResponse('dev', 'https://example.com/', ['sid=alive; Path=/'])
    expect(await list('dev')).toHaveLength(1)
    await captureFromResponse('dev', 'https://example.com/', [
      'sid=tombstone; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/'
    ])
    expect(await list('dev')).toHaveLength(0)
  })

  it('preserves createdAt when re-capturing the same tuple', async () => {
    // Drive the clock instead of trusting it to advance. `updatedAt` is
    // `new Date().toISOString()` — millisecond resolution — so on a fast machine
    // both captures land inside the same millisecond and the two strings come
    // out identical. The product is right when that happens; the assertion was
    // the thing assuming real time had passed, and it reddened CI on Linux.
    //
    // `toFake: ['Date']` on purpose: this test does real filesystem work, and
    // faking the timer/IO machinery wholesale risks stalling those promises.
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      await captureFromResponse('dev', 'https://example.com/', ['sid=v1; Path=/'])
      const first = (await list('dev'))[0]

      vi.setSystemTime(new Date('2026-01-01T00:00:05.000Z'))
      await captureFromResponse('dev', 'https://example.com/', ['sid=v2; Path=/'])
      const second = (await list('dev'))[0]

      expect(second.createdAt).toBe(first.createdAt)
      expect(second.updatedAt).not.toBe(first.updatedAt)
      expect(second.value).toBe('v2')
      expect(second.id).toBe(first.id)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('upsert, update, remove', () => {
  const base = (
    overrides: Partial<Cookie> = {}
  ): Omit<Cookie, 'id' | 'createdAt' | 'updatedAt'> => ({
    name: 'a',
    value: '1',
    domain: 'example.com',
    path: '/',
    expires: null,
    maxAge: null,
    secure: false,
    httpOnly: false,
    sameSite: null,
    hostOnly: true,
    source: 'manual',
    ...overrides
  })

  it('upsert assigns a fresh UUID + createdAt on insert', async () => {
    const cookie = await upsert('dev', base())
    expect(cookie.id).toMatch(/^[0-9a-f-]+$/)
    expect(cookie.createdAt).toBeTruthy()
  })

  it('upsert preserves id + createdAt when the tuple already exists', async () => {
    const first = await upsert('dev', base())
    const second = await upsert('dev', base({ value: 'updated' }))
    expect(second.id).toBe(first.id)
    expect(second.createdAt).toBe(first.createdAt)
    expect(second.value).toBe('updated')
  })

  it('update applies partial changes by cookie id', async () => {
    const created = await upsert('dev', base())
    const updated = await update('dev', created.id, { value: 'changed' })
    expect(updated.id).toBe(created.id)
    expect(updated.createdAt).toBe(created.createdAt)
    expect(updated.value).toBe('changed')
  })

  it('update throws when id is unknown', async () => {
    await expect(update('dev', 'no-such-id', { value: 'x' })).rejects.toThrow(/Cookie not found/)
  })

  // ISS-0041: an edit may not give a cookie the (domain, path, name) another stored
  // cookie holds. Two records with one identity cannot both live in the store a send
  // seeds, so the next send would attach one and could drop the other from the file.
  describe('an edit into another cookie’s identity is refused (ISS-0041)', () => {
    const filePath = (): string =>
      join(workspaceDir, 'environments', 'dev', '.state', 'cookies.json')

    async function expectRefusedUnchanged(
      cookieId: string,
      changes: Partial<Cookie>,
      conflictingId: string
    ): Promise<void> {
      const before = await fs.readFile(filePath(), 'utf-8')
      const err = await update('dev', cookieId, changes).catch((e: unknown) => e)
      expect(err).toBeInstanceOf(CookieIdentityConflictError)
      expect((err as CookieIdentityConflictError).code).toBe('COOKIE_IDENTITY_CONFLICT')
      expect((err as Error).message.startsWith('COOKIE_IDENTITY_CONFLICT')).toBe(true)
      expect((err as CookieIdentityConflictError).conflictingId).toBe(conflictingId)
      expect(await fs.readFile(filePath(), 'utf-8')).toBe(before)
    }

    it('renaming into a name another cookie holds on the same domain and path', async () => {
      const token = await upsert('dev', base({ name: 'token', value: 'A' }))
      const token2 = await upsert('dev', base({ name: 'token2', value: 'B' }))
      await expectRefusedUnchanged(token2.id, { name: 'token' }, token.id)
      const left = await list('dev')
      expect(left.map((c) => [c.name, c.value])).toEqual([
        ['token', 'A'],
        ['token2', 'B']
      ])
      // The send still carries both, as before the refused edit.
      expect(await getCookieHeaderFor('dev', 'http://example.com/')).toBe('token=A; token2=B')
    })

    it('a domain change that normalizes into the other identity (case, leading dot)', async () => {
      const other = await upsert('dev', base({ name: 'sid', domain: 'api.example.com' }))
      const edited = await upsert('dev', base({ name: 'sid', domain: 'web.example.com' }))
      await expectRefusedUnchanged(edited.id, { domain: 'API.Example.com' }, other.id)
      await expectRefusedUnchanged(edited.id, { domain: '.api.example.com' }, other.id)
    })

    it('a path change into the other identity, an empty path counting as "/"', async () => {
      const root = await upsert('dev', base({ name: 'sid', path: '/' }))
      const nested = await upsert('dev', base({ name: 'sid', path: '/api' }))
      await expectRefusedUnchanged(nested.id, { path: '' }, root.id)
    })

    it('the host-only flag is not part of the identity', async () => {
      const hostOnly = await upsert('dev', base({ name: 'sid', hostOnly: true }))
      const other = await upsert('dev', base({ name: 'other', hostOnly: false }))
      await expectRefusedUnchanged(other.id, { name: 'sid' }, hostOnly.id)
    })

    it('an edit that keeps its own identity is not a conflict', async () => {
      await upsert('dev', base({ name: 'other' }))
      const c = await upsert('dev', base({ name: 'sid' }))
      const updated = await update('dev', c.id, {
        name: 'sid',
        domain: 'EXAMPLE.com',
        value: 'v2'
      })
      expect(updated).toMatchObject({ id: c.id, name: 'sid', domain: 'example.com', value: 'v2' })
    })

    it('moving to an identity no other cookie holds succeeds', async () => {
      await upsert('dev', base({ name: 'sid', path: '/' }))
      const c = await upsert('dev', base({ name: 'other' }))
      // Same name on another path, and same name and path on another domain.
      await expect(update('dev', c.id, { name: 'sid', path: '/api' })).resolves.toMatchObject({
        name: 'sid',
        path: '/api'
      })
      await expect(
        update('dev', c.id, { path: '/', domain: 'other.example.com' })
      ).resolves.toMatchObject({ name: 'sid', path: '/', domain: 'other.example.com' })
      expect((await list('dev')).length).toBe(2)
    })

    it('names are case-sensitive: "SID" next to "sid" is not a conflict', async () => {
      await upsert('dev', base({ name: 'sid' }))
      const c = await upsert('dev', base({ name: 'other' }))
      await expect(update('dev', c.id, { name: 'SID' })).resolves.toMatchObject({ name: 'SID' })
    })
  })

  it('remove deletes a specific cookie by id', async () => {
    const c1 = await upsert('dev', base({ name: 'a' }))
    await upsert('dev', base({ name: 'b' }))
    await remove('dev', c1.id)
    const left = await list('dev')
    expect(left.map((c) => c.name)).toEqual(['b'])
  })

  it('remove deletes the jar file once the last cookie is gone', async () => {
    const filePath = join(workspaceDir, 'environments', 'dev', '.state', 'cookies.json')
    const c1 = await upsert('dev', base())
    await expect(fs.access(filePath)).resolves.toBeUndefined()
    await remove('dev', c1.id)
    await expect(fs.access(filePath)).rejects.toBeTruthy()
  })
})

describe('saveJar / loadJar / deleteJar', () => {
  it('saveJar persists an explicit jar and loadJar reads it back', async () => {
    const cookie = baseCookie({ name: 'manual', value: 'set' })
    await saveJar({ environmentId: 'dev', cookies: [cookie] })
    const jar = await loadJar('dev')
    expect(jar.cookies).toHaveLength(1)
    expect(jar.cookies[0].name).toBe('manual')
  })

  it('saveJar with empty cookies is a no-op (does not create the file)', async () => {
    const filePath = join(workspaceDir, 'environments', 'dev', '.state', 'cookies.json')
    await saveJar({ environmentId: 'dev', cookies: [] })
    await expect(fs.access(filePath)).rejects.toBeTruthy()
  })

  it('loadJar reads a jar file that does not exist as an empty jar', async () => {
    expect((await loadJar('dev')).cookies).toEqual([])
  })

  // ENG-37: only a missing file means "no jar". Anything else that makes the
  // file unreadable fails visibly, so no later write replaces it with only the
  // new cookies (`.state/` is gitignored — the loss would be permanent).
  describe('an unreadable jar file fails visibly and is never overwritten (ENG-37)', () => {
    const dir = (): string => join(workspaceDir, 'environments', 'dev', '.state')
    const file = (): string => join(dir(), 'cookies.json')
    const seed = async (content: string): Promise<void> => {
      await fs.mkdir(dir(), { recursive: true })
      await fs.writeFile(file(), content, 'utf-8')
    }
    // A hand edit that left a trailing comma after the last field.
    const TRAILING_COMMA =
      '{ "environmentId": "dev", "cookies": [ { "id": "s", "name": "session", "value": "v", ' +
      '"domain": "example.com", "path": "/", } ] }'

    it.each([
      ['invalid JSON', TRAILING_COMMA],
      ['a cookies field that is not an array', JSON.stringify({ cookies: 'not-an-array' })],
      ['a top-level value that is not an object', 'null']
    ])('loadJar rejects %s with the typed read error', async (_l, content) => {
      await seed(content)
      const err = await loadJar('dev').catch((e) => e)
      expect(err).toBeInstanceOf(CookieJarReadError)
      expect(err.code).toBe('COOKIE_JAR_UNREADABLE')
      expect(err.message).toContain('COOKIE_JAR_UNREADABLE')
      expect(err.message).toContain(file())
    })

    // An empty or whitespace-only file holds no cookie that could be lost: it is
    // an empty jar, not a broken one (ENG-37 review).
    it.each([
      ['an empty file', ''],
      ['a whitespace-only file', ' \n\t\n']
    ])('loadJar reads %s as an empty jar, and a capture replaces it', async (_l, content) => {
      await seed(content)
      expect((await loadJar('dev')).cookies).toEqual([])
      await captureFromResponse('dev', 'https://example.com/', ['sid=1; Path=/'])
      expect((await loadJar('dev')).cookies.map((c) => c.name)).toEqual(['sid'])
    })

    it('rejects a read error other than a missing file', async () => {
      // A directory where the file should be: EISDIR, the portable stand-in
      // for a permission or lock error.
      await fs.mkdir(file(), { recursive: true })
      await expect(loadJar('dev')).rejects.toBeInstanceOf(CookieJarReadError)
    })

    it('a cookie session cannot open, so a capture never rewrites the file', async () => {
      await seed(TRAILING_COMMA)
      await expect(openCookieSession('dev')).rejects.toBeInstanceOf(CookieJarReadError)
      await expect(
        captureFromResponse('dev', 'https://other.test/', ['newc=1; Path=/'])
      ).rejects.toBeInstanceOf(CookieJarReadError)
      expect(await fs.readFile(file(), 'utf-8')).toBe(TRAILING_COMMA)
    })

    it('panel create, edit and delete reject and leave the file untouched', async () => {
      await seed(TRAILING_COMMA)
      const { id: _i, createdAt: _c, updatedAt: _u, ...authored } = baseCookie({ name: 'n' })
      await expect(upsert('dev', authored)).rejects.toBeInstanceOf(CookieJarReadError)
      await expect(update('dev', 's', { value: 'x' })).rejects.toBeInstanceOf(CookieJarReadError)
      await expect(remove('dev', 's')).rejects.toBeInstanceOf(CookieJarReadError)
      expect(await fs.readFile(file(), 'utf-8')).toBe(TRAILING_COMMA)
    })

    it('clear still removes the file, as the explicit way to start over', async () => {
      await seed(TRAILING_COMMA)
      await clear('dev')
      await expect(fs.access(file())).rejects.toBeTruthy()
    })

    it('skips a null or non-object entry and keeps the rest', async () => {
      await seed(
        JSON.stringify({ environmentId: 'dev', cookies: [null, 7, baseCookie({ name: 'kept' })] })
      )
      expect((await loadJar('dev')).cookies.map((c) => c.name)).toEqual(['kept'])
    })
  })

  it('deleteJar is an alias for clear', async () => {
    await upsert('dev', {
      name: 'a',
      value: '1',
      domain: 'example.com',
      path: '/',
      expires: null,
      maxAge: null,
      secure: false,
      httpOnly: false,
      sameSite: null,
      hostOnly: true,
      source: 'manual'
    })
    await deleteJar('dev')
    expect(await list('dev')).toHaveLength(0)
  })
})

// ── REQ-0115: storage model, host-only matching, lifetime ────────────────────

describe('REQ-0115 — a response may not set a cookie for an unrelated domain', () => {
  it('refuses a Domain the responding host does not belong to (CA-01)', async () => {
    const res = await captureFromResponse('dev', 'https://attacker.test/cb', [
      'sid=chosen-by-them; Domain=victim.test; Path=/'
    ])
    expect(res.accepted).toHaveLength(0)
    expect(res.rejected).toEqual([
      { name: 'sid', host: 'attacker.test', reason: 'DOMAIN_MISMATCH' }
    ])
    expect(await getCookieHeaderFor('dev', 'https://victim.test/admin')).toBe('')
  })

  it('refuses a Domain that merely shares a suffix with the host (CA-01)', async () => {
    // The classic suffix-matching trap: `notexample.test` must not be treated as
    // belonging to `example.test`.
    const res = await captureFromResponse('dev', 'https://notexample.test/', [
      'sid=1; Domain=example.test'
    ])
    expect(res.rejected[0]?.reason).toBe('DOMAIN_MISMATCH')
  })

  it('refuses a single-label public suffix (CA-02)', async () => {
    const res = await captureFromResponse('dev', 'https://anything.com/', ['sid=1; Domain=com'])
    expect(res.accepted).toHaveLength(0)
    expect(res.rejected[0]?.reason).toBe('PUBLIC_SUFFIX')
  })

  it('refuses a multi-label public suffix (CA-02)', async () => {
    const res = await captureFromResponse('dev', 'https://shop.co.uk/', ['sid=1; Domain=co.uk'])
    expect(res.accepted).toHaveLength(0)
    expect(res.rejected[0]?.reason).toBe('PUBLIC_SUFFIX')
  })

  it('accepts the registrable domain of the responding host', async () => {
    const res = await captureFromResponse('dev', 'https://api.example.test/', [
      'sid=1; Domain=example.test'
    ])
    expect(res.accepted).toHaveLength(1)
    expect(res.accepted[0].hostOnly).toBe(false)
  })

  it('accepts a local target, which every fixture in this project uses', async () => {
    const res = await captureFromResponse('dev', 'http://localhost:9200/', ['sid=1'])
    expect(res.accepted).toHaveLength(1)
  })

  it('reports every refusal in a response, not just the first', async () => {
    const res = await captureFromResponse('dev', 'https://attacker.test/', [
      'a=1; Domain=victim.test',
      'b=2; Domain=com',
      'c=3'
    ])
    expect(res.rejected.map((r) => r.name)).toEqual(['a', 'b'])
    expect(res.accepted.map((c) => c.name)).toEqual(['c'])
  })
})

describe('REQ-0115 — host-only matching', () => {
  it('does not send a host-only cookie to a subdomain (CA-03)', async () => {
    await captureFromResponse('dev', 'https://example.test/', ['sid=1'])
    expect(await getCookieHeaderFor('dev', 'https://sub.example.test/')).toBe('')
    expect(await getCookieHeaderFor('dev', 'https://example.test/')).toBe('sid=1')
  })

  it('does not send a host-only cookie to a host sharing its suffix (CA-03)', async () => {
    await captureFromResponse('dev', 'https://example.test/', ['sid=1'])
    expect(await getCookieHeaderFor('dev', 'https://notexample.test/')).toBe('')
  })

  it('sends a domain cookie to the domain and to any subdomain depth (CA-04)', async () => {
    await captureFromResponse('dev', 'https://api.example.test/', ['sid=1; Domain=example.test'])
    expect(await getCookieHeaderFor('dev', 'https://example.test/')).toBe('sid=1')
    expect(await getCookieHeaderFor('dev', 'https://api.example.test/')).toBe('sid=1')
    expect(await getCookieHeaderFor('dev', 'https://deep.api.example.test/')).toBe('sid=1')
  })
})

describe('REQ-0115 — a relative lifetime runs from the last capture (CA-05)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('restarts the interval when the cookie is offered again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    await captureFromResponse('dev', 'https://example.test/', ['sid=1; Max-Age=3600'])

    // Half-way through: the server refreshes the sliding session.
    vi.setSystemTime(new Date('2026-01-01T00:30:00Z'))
    await captureFromResponse('dev', 'https://example.test/', ['sid=1; Max-Age=3600'])

    // Past the ORIGINAL deadline but inside the refreshed one. Before REQ-0115 the
    // cookie was dropped here while the server still considered it valid.
    vi.setSystemTime(new Date('2026-01-01T01:10:00Z'))
    expect(await getCookieHeaderFor('dev', 'https://example.test/')).toBe('sid=1')

    // Past the refreshed deadline too.
    vi.setSystemTime(new Date('2026-01-01T01:40:00Z'))
    expect(await getCookieHeaderFor('dev', 'https://example.test/')).toBe('')
  })
})

describe('REQ-0115 — secure cookies are left alone (CA-09)', () => {
  const seedSecure = async (): Promise<void> => {
    await captureFromResponse('dev', 'https://example.test/', ['sid=safe; Secure; Path=/'])
  }

  it('refuses an insecure overwrite of a stored Secure cookie', async () => {
    await seedSecure()
    const res = await captureFromResponse('dev', 'http://example.test/', ['sid=hijacked; Path=/'])
    expect(res.rejected[0]).toEqual({
      name: 'sid',
      host: 'example.test',
      reason: 'INSECURE_OVERWRITE'
    })
    expect((await list('dev'))[0].value).toBe('safe')
  })

  it('allows the overwrite over a secure connection', async () => {
    await seedSecure()
    const res = await captureFromResponse('dev', 'https://example.test/', ['sid=rotated; Path=/'])
    expect(res.rejected).toHaveLength(0)
    expect((await list('dev'))[0].value).toBe('rotated')
  })

  it('does not guard a cookie that is not Secure', async () => {
    await captureFromResponse('dev', 'https://example.test/', ['sid=plain; Path=/'])
    const res = await captureFromResponse('dev', 'http://example.test/', ['sid=next; Path=/'])
    expect(res.rejected).toHaveLength(0)
    expect((await list('dev'))[0].value).toBe('next')
  })

  it('does not fire when nothing is stored', async () => {
    const res = await captureFromResponse('dev', 'http://example.test/', ['sid=first; Path=/'])
    expect(res.rejected).toHaveLength(0)
    expect(res.accepted).toHaveLength(1)
  })

  it('does not fire when the stored Secure cookie sits on an unrelated path', async () => {
    // An over-broad guard would refuse this and silently block a legitimate cookie.
    await captureFromResponse('dev', 'https://example.test/admin/x', [
      'sid=safe; Secure; Path=/admin'
    ])
    const res = await captureFromResponse('dev', 'http://example.test/public/y', [
      'sid=other; Path=/public'
    ])
    expect(res.rejected).toHaveLength(0)
    expect(res.accepted).toHaveLength(1)
  })
})

describe('REQ-0115 — security-prefixed names (CA-10)', () => {
  it.each([
    ['__Secure-a=1; Secure', true],
    ['__Secure-a=1', false],
    ['__Host-a=1; Secure; Path=/', true],
    ['__Host-a=1; Path=/', false],
    ['__Host-a=1; Secure; Path=/nested', false],
    ['__Host-a=1; Secure; Path=/; Domain=example.test', false]
  ])('%s -> accepted: %s', async (header, accepted) => {
    await clear('dev')
    const res = await captureFromResponse('dev', 'https://example.test/', [header as string])
    expect(res.accepted).toHaveLength(accepted ? 1 : 0)
    if (!accepted) expect(res.rejected[0]?.reason).toBe('PREFIX_VIOLATION')
  })
})

describe('ISS-0040 — a non-secure origin may not set a Secure or security-prefixed cookie', () => {
  const INSECURE = 'http://example.test/login'

  it.each([
    ['sid=1; Secure; Path=/', 'sid', 'INSECURE_ORIGIN'],
    ['sid=1; Secure; Max-Age=0', 'sid', 'INSECURE_ORIGIN'],
    ['__Secure-a=1; Secure', '__Secure-a', 'PREFIX_VIOLATION'],
    ['__Host-a=1; Secure; Path=/', '__Host-a', 'PREFIX_VIOLATION'],
    ['__secure-a=1; Secure', '__secure-a', 'PREFIX_VIOLATION'],
    ['__HOST-a=1; Secure; Path=/', '__HOST-a', 'PREFIX_VIOLATION'],
    ['__Secure-a=1', '__Secure-a', 'PREFIX_VIOLATION']
  ])('refuses %s over plain HTTP from a non-local host', async (header, name, reason) => {
    const res = await captureFromResponse('dev', INSECURE, [header])
    expect(res.accepted).toEqual([])
    expect(res.rejected).toEqual([{ name, host: 'example.test', reason }])
    expect(await list('dev')).toEqual([])
    expect(await getCookieHeaderFor('dev', 'https://example.test/account')).toBe('')
  })

  it('keeps the other cookies of the same response', async () => {
    const res = await captureFromResponse('dev', INSECURE, ['sid=1; Secure', 'theme=dark'])
    expect(res.rejected.map((r) => r.name)).toEqual(['sid'])
    expect(res.accepted.map((c) => c.name)).toEqual(['theme'])
  })

  it('an insecure Secure cookie cannot replace a stored secure one (guard bypass)', async () => {
    await captureFromResponse('dev', 'https://example.test/', ['sid=safe; Secure; Path=/'])
    const res = await captureFromResponse('dev', 'http://example.test/', [
      'sid=evil; Secure; Path=/',
      '__Host-h=1; Secure; Path=/'
    ])
    expect(res.rejected.map((r) => r.reason)).toEqual(['INSECURE_ORIGIN', 'PREFIX_VIOLATION'])
    expect(await getCookieHeaderFor('dev', 'https://example.test/account')).toBe('sid=safe')
  })

  it.each([
    'https://example.test/',
    'http://localhost:3000/',
    'http://app.localhost/',
    'http://127.0.0.1:3000/',
    'http://127.0.0.2/',
    'http://127.255.255.254/',
    'http://[::1]:8080/'
  ])('accepts Secure and prefixed cookies from a secure or loopback origin: %s', async (url) => {
    const res = await captureFromResponse('dev', url, [
      'sid=1; Secure; Path=/',
      '__Host-a=1; Secure; Path=/'
    ])
    expect(res.rejected).toEqual([])
    expect(res.accepted).toHaveLength(2)
  })

  it.each([
    'http://10.0.0.1/',
    'http://128.0.0.1/',
    'http://localhost.example.test/',
    'ws://example.test/'
  ])('treats %s as a non-secure origin', async (url) => {
    const res = await captureFromResponse('dev', url, ['sid=1; Secure; Path=/'])
    expect(res.rejected[0]?.reason).toBe('INSECURE_ORIGIN')
  })

  it('the per-hop session refuses them too, records them as offered and not stored', async () => {
    await captureFromResponse('dev', 'https://example.test/', ['sid=safe; Secure; Path=/'])
    const session = await openCookieSession('dev')
    session.capture(INSECURE, [
      'sid=evil; Secure; Path=/',
      '__Secure-a=1; Secure; Path=/',
      '__Host-b=1; Secure; Path=/',
      'theme=dark; Path=/'
    ])
    expect(session.rejected).toEqual([
      { name: 'sid', host: 'example.test', reason: 'INSECURE_ORIGIN' },
      { name: '__Secure-a', host: 'example.test', reason: 'PREFIX_VIOLATION' },
      { name: '__Host-b', host: 'example.test', reason: 'PREFIX_VIOLATION' }
    ])
    expect(session.offered.map((s) => [s.name, s.stored])).toEqual([
      ['sid', false],
      ['__Secure-a', false],
      ['__Host-b', false],
      ['theme', true]
    ])
    expect(session.headerFor('https://example.test/account')).toBe('sid=safe; theme=dark')
    await session.flush()
    expect(await getCookieHeaderFor('dev', 'https://example.test/account')).toBe(
      'sid=safe; theme=dark'
    )
  })

  it('the per-hop session accepts them from a loopback origin in 127.0.0.0/8', async () => {
    const session = await openCookieSession('dev')
    session.capture('http://127.0.0.2/login', ['sid=1; Secure; Path=/'])
    expect(session.rejected).toEqual([])
    expect(session.offered[0]?.stored).toBe(true)
    expect(session.headerFor('http://127.0.0.2/x')).toBe('sid=1')
  })

  it('matchesRequest agrees with what is sent: all of 127.0.0.0/8 is loopback', () => {
    const local = baseCookie({ secure: true, domain: '127.0.0.2' })
    expect(matchesRequest(local, 'http://127.0.0.2/')).toBe(true)
    const lan = baseCookie({ secure: true, domain: '10.0.0.1' })
    expect(matchesRequest(lan, 'http://10.0.0.1/')).toBe(false)
  })
})

describe('REQ-0115 — the cross-site attribute is fidelity, not a filter', () => {
  it('sends a Strict cookie like any other (CA-11)', async () => {
    await captureFromResponse('dev', 'https://example.test/', ['sid=1; SameSite=Strict'])
    expect(await getCookieHeaderFor('dev', 'https://example.test/')).toBe('sid=1')
    expect((await list('dev'))[0].sameSite).toBe('Strict')
  })

  it('stores None-without-Secure and reports it (CA-12)', async () => {
    const res = await captureFromResponse('dev', 'https://example.test/', ['sid=1; SameSite=None'])
    expect(res.accepted).toHaveLength(1)
    expect(res.crossSiteInsecure).toEqual([{ name: 'sid', host: 'example.test' }])
  })

  it('does not report None with Secure', async () => {
    const res = await captureFromResponse('dev', 'https://example.test/', [
      'sid=1; SameSite=None; Secure'
    ])
    expect(res.crossSiteInsecure).toHaveLength(0)
  })
})

describe('REQ-0115 — hand-authored cookies', () => {
  const authored = (over: Partial<Cookie>): Omit<Cookie, 'id' | 'createdAt' | 'updatedAt'> => {
    const {
      id: _id,
      createdAt: _c,
      updatedAt: _u,
      ...rest
    } = baseCookie({
      source: 'manual',
      ...over
    })
    return rest
  }

  it('is not origin-validated (CA-13)', async () => {
    const created = await upsert('dev', authored({ name: 'manual', domain: 'anything.test' }))
    expect(created.domain).toBe('anything.test')
    expect(created.hostOnly).toBe(true)
  })

  it('normalizes a leading dot into a domain cookie (CA-14)', async () => {
    const created = await upsert('dev', authored({ name: 'wide', domain: '.example.test' }))
    expect(created.domain).toBe('example.test')
    expect(created.hostOnly).toBe(false)
    // Before REQ-0115 the dot was stored verbatim and matched nothing at all.
    expect(await getCookieHeaderFor('dev', 'https://sub.example.test/')).toBe('wide=b')
    expect(await getCookieHeaderFor('dev', 'https://example.test/')).toBe('wide=b')
  })
})

// ISS-0044: a hand-authored domain is stored in the form the send path looks it up
// by (punycode, no port), or refused. Before, an IDN, a `host:port` or a URL was
// stored as typed, shown in the panel, and never sent.
describe('ISS-0044 — a hand-authored domain is canonical or refused', () => {
  const authored = (over: Partial<Cookie>): Omit<Cookie, 'id' | 'createdAt' | 'updatedAt'> => {
    const {
      id: _id,
      createdAt: _c,
      updatedAt: _u,
      ...rest
    } = baseCookie({ source: 'manual', ...over })
    return rest
  }
  const filePath = (): string => join(workspaceDir, 'environments', 'dev', '.state', 'cookies.json')

  /** The header the real send path (the library store a session seeds) attaches. */
  async function sentTo(url: string): Promise<string | null> {
    const session = await openCookieSession('dev')
    return session.headerFor(url)
  }

  async function expectInvalid(run: Promise<unknown>, domain: string): Promise<void> {
    const err = await run.catch((e: unknown) => e)
    expect(err).toBeInstanceOf(CookieDomainInvalidError)
    expect((err as CookieDomainInvalidError).code).toBe('COOKIE_DOMAIN_INVALID')
    expect((err as Error).message.startsWith('COOKIE_DOMAIN_INVALID')).toBe(true)
    expect((err as Error).message).toContain(JSON.stringify(domain))
  }

  it('stores an IDN as punycode, and the send path attaches it', async () => {
    const created = await upsert(
      'dev',
      authored({ name: 'k', value: 'v', domain: 'münchen.example' })
    )
    expect(created.domain).toBe('xn--mnchen-3ya.example')
    expect(await sentTo('https://münchen.example/')).toBe('k=v')
    expect(await sentTo('https://xn--mnchen-3ya.example/')).toBe('k=v')
  })

  it('canonicalizes an IDN with case and a leading dot into a domain cookie', async () => {
    const created = await upsert(
      'dev',
      authored({ name: 'k', value: 'v', domain: '.MÜNCHEN.example' })
    )
    expect(created).toMatchObject({ domain: 'xn--mnchen-3ya.example', hostOnly: false })
    expect(await sentTo('https://api.münchen.example/')).toBe('k=v')
  })

  it('the Unicode and punycode spellings are one identity', async () => {
    const first = await upsert(
      'dev',
      authored({ name: 'k', value: '1', domain: 'münchen.example' })
    )
    const second = await upsert(
      'dev',
      authored({ name: 'k', value: '2', domain: 'xn--mnchen-3ya.example' })
    )
    expect(second.id).toBe(first.id)
    expect((await list('dev')).length).toBe(1)
  })

  it.each([
    ['a port', 'localhost:3000'],
    ['a port on a name', 'api.example.com:8443'],
    ['a scheme', 'https://api.example.com'],
    ['a scheme with no slashes', 'http:api.example.com'],
    ['a path', 'api.example.com/v1'],
    ['a trailing slash', 'api.example.com/'],
    ['a query', 'api.example.com?x=1'],
    ['a fragment', 'api.example.com#top'],
    ['user info', 'user@api.example.com'],
    ['inner whitespace', 'api example.com'],
    ['a backslash', 'api.example.com\\v1'],
    ['a bracketed IPv6 literal with a port', '[::1]:3000'],
    ['a bracketed name', '[api.example.com]'],
    // Review pass 1: inputs the library's canonicalizer throws on, not returns ''.
    ['an IPv6 literal with a zone id', 'fe80::1%eth0'],
    ['a full-width colon port', 'localhost：3000'],
    ['a percent sign in an IDN', 'münchen%.example'],
    ['nothing but a dot', '.'],
    ['nothing at all', '   ']
  ])('refuses a domain with %s, writing nothing', async (_label, domain) => {
    await upsert('dev', authored({ name: 'keep', domain: 'example.com' }))
    const before = await fs.readFile(filePath(), 'utf-8')
    await expectInvalid(upsert('dev', authored({ name: 'k', domain })), domain.trim().toLowerCase())
    expect(await fs.readFile(filePath(), 'utf-8')).toBe(before)
  })

  it.each([
    ['localhost', 'localhost', 'http://localhost:3000/'],
    ['an IPv4 address', '127.0.0.1', 'http://127.0.0.1:8080/'],
    ['an IPv6 literal', '::1', 'http://[::1]:3000/'],
    ['a bracketed IPv6 literal', '[::1]', 'http://[::1]/'],
    ['a full IPv6 literal', '2001:DB8::1', 'http://[2001:db8::1]/']
  ])('accepts %s and the send path attaches it', async (_label, domain, url) => {
    const created = await upsert('dev', authored({ name: 'k', value: 'v', domain }))
    expect(created.domain).not.toMatch(/[[\]]/)
    expect(await sentTo(url)).toBe('k=v')
  })

  it('an edit into an invalid domain is refused and the record kept', async () => {
    const c = await upsert('dev', authored({ name: 'k', domain: 'localhost' }))
    const before = await fs.readFile(filePath(), 'utf-8')
    await expectInvalid(update('dev', c.id, { domain: 'localhost:3000' }), 'localhost:3000')
    expect(await fs.readFile(filePath(), 'utf-8')).toBe(before)
  })

  it('an edit into an IDN stores its punycode form', async () => {
    const c = await upsert('dev', authored({ name: 'k', value: 'v', domain: 'example.com' }))
    const updated = await update('dev', c.id, { domain: 'münchen.example' })
    expect(updated.domain).toBe('xn--mnchen-3ya.example')
    expect(await sentTo('https://münchen.example/')).toBe('k=v')
  })

  // Owner condition: a record stored before this fix with a domain that can never
  // match asks to be corrected on its next edit, whatever that edit changes.
  it('a stored record with an invalid domain must be corrected on its next edit', async () => {
    const legacy = baseCookie({ id: 'old', name: 'k', value: 'v', domain: 'localhost:3000' })
    await fs.mkdir(join(workspaceDir, 'environments', 'dev', '.state'), { recursive: true })
    await fs.writeFile(filePath(), JSON.stringify({ environmentId: 'dev', cookies: [legacy] }))
    await expectInvalid(update('dev', 'old', { value: 'v2' }), 'localhost:3000')
    const fixed = await update('dev', 'old', { value: 'v2', domain: 'localhost' })
    expect(fixed).toMatchObject({ id: 'old', domain: 'localhost', value: 'v2' })
    expect(await sentTo('http://localhost:3000/')).toBe('k=v2')
  })

  it('a stored record with a Unicode domain is read as punycode and sent', async () => {
    const legacy = baseCookie({ name: 'k', value: 'v', domain: 'münchen.example' })
    await fs.mkdir(join(workspaceDir, 'environments', 'dev', '.state'), { recursive: true })
    await fs.writeFile(filePath(), JSON.stringify({ environmentId: 'dev', cookies: [legacy] }))
    expect((await list('dev'))[0].domain).toBe('xn--mnchen-3ya.example')
    expect(await sentTo('https://münchen.example/')).toBe('k=v')
  })
})

describe('REQ-0115 — jars written before this change (CA-15)', () => {
  it('reads a record with no hostOnly field as bound to its exact host', async () => {
    const legacy = baseCookie({ name: 'old', domain: 'example.test' }) as Partial<Cookie>
    delete legacy.hostOnly
    await fs.mkdir(join(workspaceDir, 'environments', 'dev', '.state'), { recursive: true })
    await fs.writeFile(
      join(workspaceDir, 'environments', 'dev', '.state', 'cookies.json'),
      JSON.stringify({ environmentId: 'dev', cookies: [legacy] })
    )
    expect((await list('dev'))[0].hostOnly).toBe(true)
    expect(await getCookieHeaderFor('dev', 'https://sub.example.test/')).toBe('')
    expect(await getCookieHeaderFor('dev', 'https://example.test/')).toBe('old=b')
  })
})

// ── Cookie session: concurrent writers, receipt time, host-only public suffix ─

describe('cookie session flush — concurrent writers do not undo each other', () => {
  const authored = (name: string): Omit<Cookie, 'id' | 'createdAt' | 'updatedAt'> => {
    const { id: _id, createdAt: _c, updatedAt: _u, ...rest } = baseCookie({ name })
    return rest
  }
  const names = async (): Promise<string[]> => (await list('dev')).map((c) => c.name).sort()

  it('keeps the captures of two interleaved sessions', async () => {
    const slow = await openCookieSession('dev')
    const login = await openCookieSession('dev')
    login.capture('https://example.com/login', ['session=abc; Path=/'])
    expect(await login.flush()).toBe(true)
    slow.capture('https://example.com/slow', ['AWSALB=lb1; Path=/'])
    expect(await slow.flush()).toBe(true)
    expect(await names()).toEqual(['AWSALB', 'session'])
  })

  it('keeps a clear made between the session opening and its flush', async () => {
    await upsert('dev', authored('old'))
    const session = await openCookieSession('dev')
    await clear('dev')
    session.capture('https://example.com/', ['n=1; Path=/'])
    await session.flush()
    expect(await names()).toEqual(['n'])
  })

  it('keeps a delete and an edit made while the session is open', async () => {
    const gone = await upsert('dev', authored('gone'))
    const edited = await upsert('dev', authored('edited'))
    const session = await openCookieSession('dev')
    await remove('dev', gone.id)
    await update('dev', edited.id, { value: 'changed' })
    session.capture('https://example.com/', ['n=1; Path=/'])
    await session.flush()
    expect(await names()).toEqual(['edited', 'n'])
    expect((await list('dev')).find((c) => c.name === 'edited')?.value).toBe('changed')
  })

  it('applies a deletion made through Set-Cookie without touching cookies added meanwhile', async () => {
    await captureFromResponse('dev', 'https://example.com/', ['sid=alive; Path=/'])
    const session = await openCookieSession('dev')
    await upsert('dev', authored('added'))
    session.capture('https://example.com/', ['sid=; Max-Age=0; Path=/'])
    await session.flush()
    expect(await names()).toEqual(['added'])
  })

  it('a re-captured cookie keeps the identity the panel sees', async () => {
    await captureFromResponse('dev', 'https://example.com/', ['sid=v1; Path=/'])
    const before = (await list('dev'))[0]
    const session = await openCookieSession('dev')
    session.capture('https://example.com/', ['sid=v2; Path=/'])
    await session.flush()
    const after = await list('dev')
    expect(after).toHaveLength(1)
    expect(after[0]).toMatchObject({ id: before.id, createdAt: before.createdAt, value: 'v2' })
  })

  it('serializes concurrent panel writes and a flush on the same environment', async () => {
    const session = await openCookieSession('dev')
    session.capture('https://example.com/', ['fromSend=1; Path=/'])
    await Promise.all([
      upsert('dev', authored('a')),
      upsert('dev', authored('b')),
      session.flush(),
      upsert('dev', authored('c'))
    ])
    expect(await names()).toEqual(['a', 'b', 'c', 'fromSend'])
  })
})

describe('cookie session — a relative lifetime runs from receipt, not from sending', () => {
  const seedMaxAge = async (receivedAgoMs: number): Promise<Cookie> => {
    const at = new Date(Date.now() - receivedAgoMs).toISOString()
    const sid = baseCookie({
      name: 'sid',
      value: 'abc',
      domain: 'api.example.com',
      maxAge: 300,
      source: 'response',
      createdAt: at,
      updatedAt: at
    })
    await saveJar({ environmentId: 'dev', cookies: [sid] })
    return sid
  }

  it('sending a cookie without re-capturing it leaves its updatedAt unchanged', async () => {
    const sid = await seedMaxAge(290_000)
    const session = await openCookieSession('dev')
    expect(session.headerFor('http://api.example.com/x')).toBe('sid=abc')
    session.capture('http://api.example.com/x', ['lb=1; Path=/'])
    await session.flush()
    const stored = (await list('dev')).find((c) => c.name === 'sid')
    expect(stored?.updatedAt).toBe(sid.updatedAt)
  })

  it('the Sent snapshot reports the expiry from the stored receipt time', async () => {
    const sid = await seedMaxAge(290_000)
    const session = await openCookieSession('dev')
    session.headerFor('http://api.example.com/x')
    expect(session.sent[0]?.expires).toBe(
      new Date(Date.parse(sid.updatedAt) + 300_000).toISOString()
    )
  })

  it('a cookie sent on every request still expires at its original deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      const first = await openCookieSession('dev')
      first.capture('http://api.example.com/', ['sid=abc; Max-Age=60; Path=/'])
      await first.flush()

      vi.setSystemTime(new Date('2026-01-01T00:00:40.000Z'))
      const second = await openCookieSession('dev')
      expect(second.headerFor('http://api.example.com/')).toBe('sid=abc')
      second.capture('http://api.example.com/', ['lb=1; Path=/'])
      await second.flush()

      vi.setSystemTime(new Date('2026-01-01T00:01:10.000Z'))
      const third = await openCookieSession('dev')
      expect(third.headerFor('http://api.example.com/')).toBe('lb=1')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a cookie captured in the session takes the receipt time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'))
      await seedMaxAge(290_000)
      vi.setSystemTime(new Date('2026-01-01T00:00:30.000Z'))
      const session = await openCookieSession('dev')
      session.capture('http://api.example.com/', ['sid=abc; Max-Age=300; Domain=api.example.com'])
      await session.flush()
      const stored = (await list('dev')).find((c) => c.name === 'sid')
      expect(stored?.updatedAt).toBe('2026-01-01T00:00:30.000Z')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('RFC 6265 §5.3 step 5 — a Domain that is the host itself and has no registrable domain', () => {
  it.each([
    ['http://127.0.0.1:3000/', 'Domain=127.0.0.1', '127.0.0.1'],
    ['http://192.168.1.10:8080/', 'Domain=192.168.1.10', '192.168.1.10'],
    ['http://backend:8080/', 'Domain=backend', 'backend'],
    ['http://backend:8080/', 'Domain=.BACKEND', 'backend'],
    ['https://co.uk/', 'Domain=co.uk', 'co.uk']
  ])('%s with %s is stored host-only', async (url, attr, host) => {
    const res = await captureFromResponse('dev', url, [`sid=1; ${attr}`])
    expect(res.rejected).toEqual([])
    expect(res.accepted).toHaveLength(1)
    expect(res.accepted[0]).toMatchObject({ domain: host, hostOnly: true })
    expect(await getCookieHeaderFor('dev', url)).toBe('sid=1')
  })

  it('is stored host-only by the per-hop session too, and reported as stored', async () => {
    const session = await openCookieSession('dev')
    session.capture('http://backend:8080/login', ['sid=1; Domain=backend; Path=/'])
    expect(session.rejected).toEqual([])
    expect(session.offered[0]).toMatchObject({ stored: true, hostOnly: true, domain: 'backend' })
    expect(session.headerFor('http://backend:8080/x')).toBe('sid=1')
    await session.flush()
    expect((await list('dev'))[0]).toMatchObject({ domain: 'backend', hostOnly: true })
  })

  it('still refuses such a Domain offered by a different host', async () => {
    const res = await captureFromResponse('dev', 'http://127.0.0.2/', ['sid=1; Domain=127.0.0.1'])
    expect(res.accepted).toHaveLength(0)
    expect(res.rejected).toHaveLength(1)
    const session = await openCookieSession('dev')
    session.capture('http://anything.com/', ['sid=1; Domain=com'])
    expect(session.rejected[0]?.reason).toBe('PUBLIC_SUFFIX')
  })

  it('keeps a Domain equal to a host with a registrable domain a domain cookie', async () => {
    const res = await captureFromResponse('dev', 'https://example.test/', [
      'sid=1; Domain=example.test'
    ])
    expect(res.accepted[0]).toMatchObject({ domain: 'example.test', hostOnly: false })
  })
})
