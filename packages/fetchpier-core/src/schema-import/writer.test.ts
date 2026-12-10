import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { writeSchemaToDisk, type WriteResult } from './writer'
import { parseHttpFile } from '../requests/parser'
import type { IntermediateSchema } from '@shared/types'
import { DEFAULT_REQUEST_STATE } from '@shared/types'

function fakeSchema(): IntermediateSchema {
  return {
    title: 'Pets',
    format: 'openapi',
    baseUrl: 'https://petstore.example.com',
    operations: [
      {
        id: 'op-1',
        name: 'listPets',
        displayName: 'List Pets',
        folderPath: ['pets'],
        comment: 'List all pets',
        request: {
          method: 'GET',
          url: 'https://petstore.example.com/pets',
          headers: {}
        },
        editorState: {
          ...DEFAULT_REQUEST_STATE,
          method: 'GET',
          url: 'https://petstore.example.com/pets'
        }
      },
      {
        id: 'op-2',
        name: 'createPet',
        displayName: 'Create Pet',
        folderPath: ['pets'],
        request: {
          method: 'POST',
          url: 'https://petstore.example.com/pets',
          headers: { 'Content-Type': 'application/json' },
          body: '{"name":"a"}'
        },
        editorState: {
          ...DEFAULT_REQUEST_STATE,
          method: 'POST',
          url: 'https://petstore.example.com/pets',
          bodyType: 'raw',
          rawSubtype: 'json',
          body: '{"name":"a"}'
        }
      }
    ]
  }
}

describe('writeSchemaToDisk', () => {
  let workspace: string
  beforeEach(async () => {
    workspace = await fs.mkdtemp(join(tmpdir(), 'orc-schema-writer-'))
  })
  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true })
  })

  it('creates the expected folder structure and files', async () => {
    const result = await writeSchemaToDisk(fakeSchema(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      workspacePath: workspace
    })
    expect(result.operationsCreated).toBe(2)
    expect(result.warnings).toHaveLength(0)
    const listFile = join(result.collectionPath, 'pets', 'listPets.http')
    expect((await fs.readFile(listFile, 'utf8')).length).toBeGreaterThan(0)
  })

  it('aborts when target exists and strategy is abort', async () => {
    await fs.mkdir(join(workspace, 'Pets'), { recursive: true })
    const err = await writeSchemaToDisk(fakeSchema(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      workspacePath: workspace
    }).catch((e: Error) => e)
    // IMP-28: a stable leading code, the collection named by its folder, never
    // the absolute path.
    expect((err as Error).message).toMatch(/^TARGET_EXISTS: .*"Pets"/)
    expect((err as Error).message).not.toContain(workspace)
  })

  // CA-04: there is no destructive "replace" — merge never wipes the folder, so
  // unrelated hand-authored requests survive an import into an existing collection.
  it('merge preserves unrelated hand-authored requests in the target collection', async () => {
    await fs.mkdir(join(workspace, 'Pets', 'old'), { recursive: true })
    await fs.writeFile(join(workspace, 'Pets', 'old', 'keep.http'), 'hand-authored', 'utf8')
    const result = await writeSchemaToDisk(fakeSchema(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'merge',
      workspacePath: workspace
    })
    expect(result.operationsCreated).toBe(2)
    const kept = await fs.readFile(join(result.collectionPath, 'old', 'keep.http'), 'utf8')
    expect(kept).toBe('hand-authored')
  })

  it('merge keeps existing files and warns', async () => {
    await fs.mkdir(join(workspace, 'Pets', 'pets'), { recursive: true })
    await fs.writeFile(join(workspace, 'Pets', 'pets', 'listPets.http'), 'existing', 'utf8')
    const result = await writeSchemaToDisk(fakeSchema(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'merge',
      workspacePath: workspace
    })
    expect(result.operationsCreated).toBe(1)
    expect(result.warnings.some((w) => w.kind === 'name-collision')).toBe(true)
    const kept = await fs.readFile(join(workspace, 'Pets', 'pets', 'listPets.http'), 'utf8')
    expect(kept).toBe('existing')
  })

  // IMP-10: the importers dedupe names case-sensitively and on the raw folder
  // path, so two operations of the same import can land on one on-disk path
  // (case-insensitive file systems, or names that sanitize alike).
  describe('collisions within one import (IMP-10)', () => {
    function op(
      id: string,
      name: string,
      folderPath: string[]
    ): IntermediateSchema['operations'][0] {
      const url = `https://petstore.example.com/${id}`
      return {
        id,
        name,
        displayName: name,
        folderPath,
        request: { method: 'GET', url, headers: {} },
        editorState: { ...DEFAULT_REQUEST_STATE, method: 'GET', url }
      }
    }
    function schemaOf(...ops: IntermediateSchema['operations']): IntermediateSchema {
      return { title: 'Pets', format: 'openapi', operations: ops }
    }
    async function writeMerge(schema: IntermediateSchema): Promise<WriteResult> {
      return writeSchemaToDisk(schema, {
        targetFolder: workspace,
        collectionName: 'Pets',
        conflictStrategy: 'merge',
        workspacePath: workspace
      })
    }
    async function urlIn(file: string): Promise<string> {
      return (await fs.readFile(file, 'utf8')).split('\n').find((l) => l.startsWith('GET '))!
    }

    it('writes both operations when their names differ only by case', async () => {
      const result = await writeMerge(
        schemaOf(op('a', 'getUser', ['default']), op('b', 'GetUser', ['default']))
      )
      expect(result.warnings).toEqual([])
      expect(result.operationsCreated).toBe(2)
      const dir = join(result.collectionPath, 'default')
      expect((await fs.readdir(dir)).sort()).toEqual(['GetUser-2.http', 'getUser.http'])
      expect(await urlIn(join(dir, 'getUser.http'))).toContain('/a')
      expect(await urlIn(join(dir, 'GetUser-2.http'))).toContain('/b')
    })

    it('writes both operations when raw folder or op names sanitize to the same path', async () => {
      const result = await writeMerge(
        schemaOf(
          op('a', 'List', ['Users/Admin']),
          op('b', 'List', ['Users-Admin']),
          op('c', 'a/b', []),
          op('d', 'a-b', [])
        )
      )
      expect(result.warnings).toEqual([])
      expect(result.operationsCreated).toBe(4)
      expect((await fs.readdir(join(result.collectionPath, 'Users-Admin'))).sort()).toEqual([
        'List-2.http',
        'List.http'
      ])
      const root = (await fs.readdir(result.collectionPath)).filter((n) => n.endsWith('.http'))
      expect(root.sort()).toEqual(['a-b-2.http', 'a-b.http'])
    })

    it('numbers a third colliding operation -3', async () => {
      const result = await writeMerge(
        schemaOf(op('a', 'x', ['f']), op('b', 'X', ['f']), op('c', 'x', ['f']))
      )
      expect(result.operationsCreated).toBe(3)
      expect((await fs.readdir(join(result.collectionPath, 'f'))).sort()).toEqual([
        'X-2.http',
        'x-3.http',
        'x.http'
      ])
    })

    it('still skips a file that existed before the import, compared case-insensitively', async () => {
      await fs.mkdir(join(workspace, 'Pets', 'f'), { recursive: true })
      await fs.writeFile(join(workspace, 'Pets', 'f', 'getuser.http'), 'existing', 'utf8')
      const result = await writeMerge(schemaOf(op('a', 'getUser', ['f'])))
      expect(result.operationsCreated).toBe(0)
      expect(result.warnings).toEqual([
        expect.objectContaining({
          kind: 'name-collision',
          message: 'File already exists, skipped: getUser.http'
        })
      ])
      expect(await fs.readdir(join(workspace, 'Pets', 'f'))).toEqual(['getuser.http'])
      expect(await fs.readFile(join(workspace, 'Pets', 'f', 'getuser.http'), 'utf8')).toBe(
        'existing'
      )
    })

    it('a suffix never lands on a file that existed before the import', async () => {
      await fs.mkdir(join(workspace, 'Pets', 'f'), { recursive: true })
      await fs.writeFile(join(workspace, 'Pets', 'f', 'X-2.http'), 'existing', 'utf8')
      const result = await writeMerge(schemaOf(op('a', 'x', ['f']), op('b', 'X', ['f'])))
      expect(result.warnings).toEqual([])
      expect(result.operationsCreated).toBe(2)
      expect((await fs.readdir(join(workspace, 'Pets', 'f'))).sort()).toEqual([
        'X-2.http',
        'X-3.http',
        'x.http'
      ])
      expect(await fs.readFile(join(workspace, 'Pets', 'f', 'X-2.http'), 'utf8')).toBe('existing')
    })
  })

  // Atomic writes — closing the write-safety coverage gap: this writer used
  // to do a direct fs.writeFile with no temp file at all.
  it('retries the rename through a transient error and eventually writes the request (CA-06)', async () => {
    const transient = Object.assign(new Error('EBUSY: resource busy or locked, rename'), {
      code: 'EBUSY'
    })
    const renameSpy = vi.spyOn(fs, 'rename').mockRejectedValueOnce(transient)

    const result = await writeSchemaToDisk(fakeSchema(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      workspacePath: workspace
    })

    expect(renameSpy).toHaveBeenCalled()
    renameSpy.mockRestore()
    expect(result.operationsCreated).toBe(2)
    const listFile = join(result.collectionPath, 'pets', 'listPets.http')
    expect((await fs.readFile(listFile, 'utf8')).length).toBeGreaterThan(0)
  })
})

describe('writeSchemaToDisk — environment handling', () => {
  let workspace: string
  beforeEach(async () => {
    workspace = await fs.mkdtemp(join(tmpdir(), 'orc-schema-writer-env-'))
    // Mark this as a Fetchpier workspace (for symmetry with real workspaces).
    await fs.mkdir(join(workspace, '.fetchpier'), { recursive: true })
  })
  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true })
  })

  function schemaWithVars(): IntermediateSchema {
    return {
      ...fakeSchema(),
      envVariables: { base_url: 'https://api.example.com', id: '1' }
    }
  }

  it('does not touch environments when strategy is none', async () => {
    const result = await writeSchemaToDisk(schemaWithVars(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      postman: { environmentStrategy: 'none' },
      workspacePath: workspace
    })
    expect(result.environmentCreated).toBeUndefined()
    expect(result.environmentMerged).toBeUndefined()
    const envDir = join(workspace, 'environments')
    await expect(fs.access(envDir)).rejects.toThrow()
  })

  it('creates a new environment folder when strategy is new', async () => {
    const result = await writeSchemaToDisk(schemaWithVars(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      postman: { environmentStrategy: 'new', environmentName: 'RESTful Blueprint' },
      workspacePath: workspace
    })
    expect(result.environmentCreated).toBe('restful-blueprint')
    const raw = await fs.readFile(
      join(workspace, 'environments', 'restful-blueprint', 'config.json'),
      'utf8'
    )
    const env = JSON.parse(raw)
    expect(env.name).toBe('RESTful Blueprint')
    expect(env.variables).toEqual({ base_url: 'https://api.example.com', id: '1' })
  })

  it('throws ENVIRONMENT_NAME_CONFLICT when the derived env folder is taken', async () => {
    const envDir = join(workspace, 'environments')
    await fs.mkdir(join(envDir, 'pets'), { recursive: true })
    await fs.writeFile(
      join(envDir, 'pets', 'config.json'),
      JSON.stringify({ id: 'pets', name: 'Pets', variables: {} }),
      'utf8'
    )
    await expect(
      writeSchemaToDisk(schemaWithVars(), {
        targetFolder: workspace,
        collectionName: 'Pets',
        conflictStrategy: 'abort',
        postman: { environmentStrategy: 'new', environmentName: 'Pets' },
        workspacePath: workspace
      })
    ).rejects.toThrow(/ENVIRONMENT_NAME_CONFLICT/)
    // IMP-15: the conflict is found before any request is written.
    await expect(fs.access(join(workspace, 'Pets'))).rejects.toThrow()
  })

  describe('environment availability is checked before any request is written (IMP-15)', () => {
    // ISS-0170 (owner decision 1a 2c): git removed config.json but left the
    // gitignored `.state/` behind — the name is free and the state is set aside.
    it('creates the environment over a leftover folder holding only .state/', async () => {
      const state = join(workspace, 'environments', 'pets', '.state')
      await fs.mkdir(state, { recursive: true })
      await fs.writeFile(join(state, 'cookies.json'), '{}')
      const result = await writeSchemaToDisk(schemaWithVars(), {
        targetFolder: workspace,
        collectionName: 'Pets',
        conflictStrategy: 'abort',
        postman: { environmentStrategy: 'new', environmentName: 'Pets' },
        workspacePath: workspace
      })
      expect(result.environmentCreated).toBe('pets')
      await expect(fs.access(state)).rejects.toThrow()
      const setAside = await fs.readdir(
        join(workspace, '.fetchpier', '.state', 'set-aside-environments')
      )
      expect(setAside).toHaveLength(1)
    })

    it('rejects a config-less env folder holding other content and writes nothing', async () => {
      await fs.mkdir(join(workspace, 'environments', 'pets', '.state'), { recursive: true })
      await fs.writeFile(join(workspace, 'environments', 'pets', 'notes.txt'), 'mine')
      await expect(
        writeSchemaToDisk(schemaWithVars(), {
          targetFolder: workspace,
          collectionName: 'Pets',
          conflictStrategy: 'abort',
          postman: { environmentStrategy: 'new', environmentName: 'Pets' },
          workspacePath: workspace
        })
      ).rejects.toThrow(/^ENVIRONMENT_NAME_CONFLICT/)
      await expect(fs.access(join(workspace, 'Pets'))).rejects.toThrow()
      // A retry with the same settings meets the same conflict, not TARGET_EXISTS.
      await expect(
        writeSchemaToDisk(schemaWithVars(), {
          targetFolder: workspace,
          collectionName: 'Pets',
          conflictStrategy: 'abort',
          postman: { environmentStrategy: 'new', environmentName: 'Pets' },
          workspacePath: workspace
        })
      ).rejects.toThrow(/^ENVIRONMENT_NAME_CONFLICT/)
    })

    it('rejects a name that derives to no folder before writing', async () => {
      await expect(
        writeSchemaToDisk(schemaWithVars(), {
          targetFolder: workspace,
          collectionName: 'Pets',
          conflictStrategy: 'abort',
          postman: { environmentStrategy: 'new', environmentName: '!!!' },
          workspacePath: workspace
        })
      ).rejects.toThrow(/^ENVIRONMENT_NAME_EMPTY/)
      await expect(fs.access(join(workspace, 'Pets'))).rejects.toThrow()
    })

    it('skips the check when there are no variables to create an environment from', async () => {
      await fs.mkdir(join(workspace, 'environments', 'pets'), { recursive: true })
      const result = await writeSchemaToDisk(
        { ...fakeSchema(), envVariables: {} },
        {
          targetFolder: workspace,
          collectionName: 'Pets',
          conflictStrategy: 'abort',
          postman: { environmentStrategy: 'new', environmentName: 'Pets' },
          workspacePath: workspace
        }
      )
      expect(result.operationsCreated).toBe(2)
      expect(result.environmentCreated).toBeUndefined()
    })
  })

  it('a merge keeps the environment order and appends only the missing keys (IMP-14)', async () => {
    const envDir = join(workspace, 'environments')
    await fs.mkdir(join(envDir, 'dev'), { recursive: true })
    await fs.writeFile(
      join(envDir, 'dev', 'config.json'),
      JSON.stringify({
        id: 'dev',
        name: 'Dev',
        variables: { baseUrl: 'a', apiKey: 'b', userId: 'c' }
      }),
      'utf8'
    )
    await writeSchemaToDisk(
      { ...fakeSchema(), envVariables: { token: 't', userId: 'imported' } },
      {
        targetFolder: workspace,
        collectionName: 'Pets',
        conflictStrategy: 'abort',
        postman: { environmentStrategy: 'merge', mergeEnvironmentId: 'dev' },
        workspacePath: workspace
      }
    )
    const env = JSON.parse(await fs.readFile(join(envDir, 'dev', 'config.json'), 'utf8'))
    expect(Object.keys(env.variables)).toEqual(['baseUrl', 'apiKey', 'userId', 'token'])
    expect(env.variables.userId).toBe('c')
  })

  it('merges into an existing environment without overwriting existing vars', async () => {
    const envDir = join(workspace, 'environments')
    await fs.mkdir(join(envDir, 'dev'), { recursive: true })
    await fs.writeFile(
      join(envDir, 'dev', 'config.json'),
      JSON.stringify({
        id: 'dev',
        name: 'Dev',
        variables: { base_url: 'http://localhost:3000', existing_only: 'keep' }
      }),
      'utf8'
    )
    const result = await writeSchemaToDisk(schemaWithVars(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      postman: { environmentStrategy: 'merge', mergeEnvironmentId: 'dev' },
      workspacePath: workspace
    })
    expect(result.environmentMerged).toBe('dev')
    const raw = await fs.readFile(join(envDir, 'dev', 'config.json'), 'utf8')
    const env = JSON.parse(raw)
    // existing value wins; new `id` var was added
    expect(env.variables).toEqual({
      base_url: 'http://localhost:3000',
      existing_only: 'keep',
      id: '1'
    })
  })

  // Atomic writes — closing the write-safety coverage gap: the merge branch
  // used to hand-roll its own JSON.stringify + fs.writeFile with no temp file.
  it('leaves the previous environment config intact when the merge write is interrupted (CA-05)', async () => {
    const envDir = join(workspace, 'environments')
    await fs.mkdir(join(envDir, 'dev'), { recursive: true })
    const before = JSON.stringify({
      id: 'dev',
      name: 'Dev',
      variables: { base_url: 'http://localhost:3000', existing_only: 'keep' }
    })
    await fs.writeFile(join(envDir, 'dev', 'config.json'), before, 'utf8')

    // Target only the env-config rename (the operations loop runs first and
    // renames its own `.http` temp files — a blanket `mockRejectedValueOnce`
    // would fail one of those instead).
    const realRename = fs.rename.bind(fs)
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).includes(join('dev', 'config.json'))) {
        throw new Error('ENOSPC: simulated disk full')
      }
      return realRename(from, to)
    })

    const result = await writeSchemaToDisk(schemaWithVars(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      postman: { environmentStrategy: 'merge', mergeEnvironmentId: 'dev' },
      workspacePath: workspace
    })
    renameSpy.mockRestore()

    // The merge failure is reported as a warning (existing contract), not thrown.
    expect(result.environmentMerged).toBeUndefined()
    expect(result.warnings.some((w) => w.kind === 'other')).toBe(true)
    const raw = await fs.readFile(join(envDir, 'dev', 'config.json'), 'utf8')
    expect(raw).toBe(before)
  })

  it('emits a warning when merge target is missing', async () => {
    const result = await writeSchemaToDisk(schemaWithVars(), {
      targetFolder: workspace,
      collectionName: 'Pets',
      conflictStrategy: 'abort',
      postman: { environmentStrategy: 'merge', mergeEnvironmentId: 'ghost' },
      workspacePath: workspace
    })
    expect(result.environmentMerged).toBeUndefined()
    expect(result.warnings.some((w) => w.message.includes('ghost'))).toBe(true)
  })
})

describe('writeSchemaToDisk — the variables warning reports what was written (ISS-0101)', () => {
  let workspace: string
  beforeEach(async () => {
    workspace = await fs.mkdtemp(join(tmpdir(), 'orc-schema-writer-vars-'))
  })
  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true })
  })

  const VARS = { baseUrl: 'https://api.example.com', token: 't' }

  async function write(
    postman: Parameters<typeof writeSchemaToDisk>[1]['postman'],
    envVariables: Record<string, string> | undefined = VARS
  ): Promise<WriteResult> {
    return writeSchemaToDisk(
      { ...fakeSchema(), envVariables },
      {
        targetFolder: workspace,
        collectionName: 'Pets',
        conflictStrategy: 'merge',
        postman,
        workspacePath: workspace
      }
    )
  }

  function kinds(result: WriteResult): string[] {
    return result.warnings
      .filter((w) => w.kind === 'variable-collected' || w.kind === 'variable-not-written')
      .map((w) => w.kind)
  }

  it('a new environment reports the variables collected into it', async () => {
    const result = await write({ environmentStrategy: 'new', environmentName: 'Team API' })
    expect(kinds(result)).toEqual(['variable-collected'])
    const w = result.warnings.find((x) => x.kind === 'variable-collected')
    expect(w?.message).toContain('2')
    expect(w?.message).toContain('team-api')
  })

  it('a merge reports the variables collected into the merged environment', async () => {
    await fs.mkdir(join(workspace, 'environments', 'dev'), { recursive: true })
    await fs.writeFile(
      join(workspace, 'environments', 'dev', 'config.json'),
      JSON.stringify({ id: 'dev', name: 'Dev', variables: { token: 'kept' } }),
      'utf8'
    )
    const result = await write({ environmentStrategy: 'merge', mergeEnvironmentId: 'dev' })
    expect(result.environmentMerged).toBe('dev')
    expect(kinds(result)).toEqual(['variable-collected'])
    expect(result.warnings.find((x) => x.kind === 'variable-collected')?.message).toContain('dev')
  })

  it.each([
    ['no environment options', undefined],
    ['the skip strategy', { environmentStrategy: 'none' as const }],
    ['a merge with no target', { environmentStrategy: 'merge' as const }],
    [
      'a merge into a missing environment',
      { environmentStrategy: 'merge' as const, mergeEnvironmentId: 'ghost' }
    ]
  ])('%s reports the variables as not written, never as collected', async (_label, postman) => {
    const result = await write(postman)
    expect(result.environmentCreated).toBeUndefined()
    expect(result.environmentMerged).toBeUndefined()
    expect(kinds(result)).toEqual(['variable-not-written'])
    expect(result.warnings.find((x) => x.kind === 'variable-not-written')?.message).toContain('2')
  })

  it('a schema without variables reports neither', async () => {
    expect(kinds(await write({ environmentStrategy: 'new', environmentName: 'X' }, {}))).toEqual([])
    expect(kinds(await write(undefined, {}))).toEqual([])
  })
})

describe('writeSchemaToDisk — an imported description stays a plain comment (ISS-0108)', () => {
  const OP_ID = '3f2b8c1e-4d5a-4b6c-8e7f-0a1b2c3d4e5f'
  let workspace: string
  let run = 0
  beforeEach(async () => {
    workspace = await fs.mkdtemp(join(tmpdir(), 'orc-schema-writer-comment-'))
  })
  afterEach(async () => {
    await fs.rm(workspace, { recursive: true, force: true })
  })

  /** Writes one GET operation with this description and returns the file text. */
  async function writeWith(comment: string | undefined): Promise<string> {
    run += 1
    const schema: IntermediateSchema = {
      title: 'Pets',
      format: 'openapi',
      baseUrl: 'https://petstore.example.com',
      operations: [
        {
          id: OP_ID,
          name: 'listPets',
          displayName: 'List Pets',
          folderPath: ['pets'],
          ...(comment === undefined ? {} : { comment }),
          request: { method: 'GET', url: 'https://petstore.example.com/pets', headers: {} },
          editorState: {
            ...DEFAULT_REQUEST_STATE,
            method: 'GET',
            url: 'https://petstore.example.com/pets'
          }
        }
      ]
    }
    const result = await writeSchemaToDisk(schema, {
      targetFolder: workspace,
      collectionName: `Pets${run}`,
      conflictStrategy: 'abort',
      workspacePath: workspace
    })
    expect(result.operationsCreated).toBe(1)
    return fs.readFile(join(result.collectionPath, 'pets', 'listPets.http'), 'utf8')
  }

  /** The parsed file, minus the comment lines (and the raw text holding them): what the
   *  description must not change. */
  function withoutComments(text: string): unknown {
    const parsed = parseHttpFile(text)
    return {
      ...parsed,
      requests: parsed.requests.map((r) => {
        const { comments: _comments, rawText: _rawText, ...rest } = r
        return rest
      })
    }
  }

  async function expectSameRequestAsWithoutDescription(text: string): Promise<void> {
    const baseline = await writeWith(undefined)
    const parsed = parseHttpFile(text)
    expect(parsed.warnings).toBeUndefined()
    expect(parsed.requestId).toBe(OP_ID)
    expect(parsed.requests).toHaveLength(1)
    expect(parsed.requests[0].loadWarnings ?? []).toEqual([])
    expect(withoutComments(text)).toEqual(withoutComments(baseline))
  }

  it('splits on a bare CR, CRLF and LF alike, so no line of the description becomes the request line', async () => {
    const text = await writeWith('First line\rsecond line\r\nthird line\nfourth line')
    expect(text).not.toContain('\r')
    expect(text.split('\n').slice(0, 4)).toEqual([
      '# First line',
      '# second line',
      '# third line',
      '# fourth line'
    ])
    await expectSameRequestAsWithoutDescription(text)
    expect(parseHttpFile(text).requests[0].comments).toEqual(
      expect.arrayContaining(['# First line', '# second line', '# third line', '# fourth line'])
    )
  })

  it.each([
    '@auth',
    '@end-auth',
    '@pre-request-script',
    '@post-response-script',
    '@end-script',
    '@settings',
    '@end-settings',
    '@disable-cookie-jar',
    '@rawSubtype: xml',
    '@binary-file: x',
    '@disabled header 0 X-Trace: 1',
    '   @pre-request-script',
    '@anything-else'
  ])('writes the description line %j as "# > …" and loads it as a comment', async (line) => {
    const text = await writeWith(`Some text\n${line}\nmore`)
    expect(text.split('\n').slice(0, 3)).toEqual(['# Some text', `# > ${line}`, '# more'])
    await expectSameRequestAsWithoutDescription(text)
    expect(parseHttpFile(text).requests[0].comments).toContain(`# > ${line}`)
  })

  it('a description line "@id <uuid>" does not take over the file id', async () => {
    const text = await writeWith('@id 00000000-0000-4000-8000-000000000000')
    expect(text.split('\n')[0]).toBe('# > @id 00000000-0000-4000-8000-000000000000')
    await expectSameRequestAsWithoutDescription(text)
  })

  it('leaves a line with "@" past its start, and a line already starting with ">", as written', async () => {
    const text = await writeWith('write to ops@example.com\n> quoted @auth')
    expect(text.split('\n').slice(0, 2)).toEqual(['# write to ops@example.com', '# > quoted @auth'])
    await expectSameRequestAsWithoutDescription(text)
  })
})
