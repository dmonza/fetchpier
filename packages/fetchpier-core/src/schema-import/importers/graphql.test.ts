import { describe, it, expect } from 'vitest'
import { introspectionFromSchema, buildSchema, getVariableValues, parse, validate } from 'graphql'
import { importGraphQL } from './graphql'

const SDL = `
type Query {
  users(limit: Int): [User!]!
  user(id: ID!): User
}

type Mutation {
  createUser(name: String!, email: String!): User!
}

type Subscription {
  userCreated: User
}

type User {
  id: ID!
  name: String!
  email: String!
}
`

describe('importGraphQL', () => {
  it('parses SDL and builds POST operations', () => {
    const { schema } = importGraphQL(SDL, 'https://api.example.com/graphql')
    expect(schema.format).toBe('graphql-sdl')
    expect(schema.baseUrl).toBe('https://api.example.com/graphql')

    const users = schema.operations.find((o) => o.name === 'users')
    expect(users?.editorState.method).toBe('POST')
    expect(users?.folderPath).toEqual(['queries'])
    expect(users?.editorState.body).toContain('query Users')
    expect(users?.editorState.body).toContain('$limit: Int')
    // `limit` is optional, so the sample variables leave it out (ISS-0096).
    expect(JSON.parse(users!.editorState.body).variables).toEqual({})

    const mutation = schema.operations.find((o) => o.name === 'createUser')
    expect(mutation?.folderPath).toEqual(['mutations'])
    expect(mutation?.editorState.body).toContain('mutation CreateUser')

    const sub = schema.operations.find((o) => o.name === 'userCreated')
    expect(sub?.folderPath).toEqual(['subscriptions'])
  })

  it('parses introspection JSON', () => {
    const built = buildSchema(SDL)
    const introspection = introspectionFromSchema(built)
    const raw = JSON.stringify({ data: introspection })
    const { schema } = importGraphQL(raw, 'https://api.example.com/graphql')
    expect(schema.format).toBe('graphql-introspection')
    expect(schema.operations.length).toBeGreaterThan(0)
  })
})

// ── Coverage-gap additions (REQ-0055 §4.3.5) ───────────────────────────────

describe('importGraphQL — malformed and edge inputs', () => {
  it('throws on malformed SDL', () => {
    expect(() => importGraphQL('type Query { unterminated', 'https://x/graphql')).toThrow()
  })

  it('throws on invalid JSON when input looks like introspection', () => {
    expect(() => importGraphQL('{ not valid json', 'https://x/graphql')).toThrow()
  })

  it('treats SDL with neither Query nor Mutation nor Subscription as zero operations', () => {
    const { schema } = importGraphQL('type Foo { id: ID! }', 'https://x/graphql')
    expect(schema.operations).toHaveLength(0)
  })

  it('uses the default endpoint URL when caller omits it', () => {
    const sdl = `type Query { ping: String }`
    const { schema } = importGraphQL(sdl)
    expect(schema.baseUrl).toBe('https://example.com/graphql')
  })

  it('uses generic "graphql" title when the SDL has no description', () => {
    const sdl = `type Query { ping: String }`
    const { schema } = importGraphQL(sdl, 'https://x/')
    expect(schema.title).toBe('graphql')
  })

  it('handles introspection JSON wrapped without a top-level "data" key', () => {
    const built = buildSchema('type Query { ping: String }')
    const introspection = introspectionFromSchema(built)
    const raw = JSON.stringify(introspection)
    const { schema, warnings } = importGraphQL(raw, 'https://x/')
    expect(schema.format).toBe('graphql-introspection')
    expect(schema.operations.length).toBeGreaterThan(0)
    expect(Array.isArray(warnings)).toBe(true)
  })

  it('renders enum + list + non-null variable types in the operation body', () => {
    const sdl = `
      enum Role { ADMIN USER }
      type Query {
        usersByRole(roles: [Role!]!): [String!]!
      }
    `
    const { schema } = importGraphQL(sdl, 'https://x/')
    const op = schema.operations[0]
    expect(op.editorState.body).toContain('[Role!]!')
    expect(op.editorState.body).toContain('ADMIN')
  })

  it('emits a POST request with application/json content-type', () => {
    const sdl = `type Query { ping: String }`
    const { schema } = importGraphQL(sdl, 'https://x/')
    const op = schema.operations[0]
    expect(op.editorState.method).toBe('POST')
    const ct = op.editorState.headers.find((h) => h.key.toLowerCase() === 'content-type')
    expect(ct?.value).toBe('application/json')
  })
})

describe('importGraphQL — selection sets', () => {
  /** Every generated operation, parsed back and validated against the schema. */
  function validationErrors(sdl: string): string[] {
    const { schema } = importGraphQL(sdl)
    const gql = buildSchema(sdl)
    return schema.operations.flatMap((op) => {
      const { query } = JSON.parse(op.editorState.body) as { query: string }
      return validate(gql, parse(query)).map((e) => e.message)
    })
  }

  it('produces a valid operation for a self-referencing type', () => {
    const sdl = `
      type User { id: ID! name: String friends: [User!]! }
      type Query { user(id: ID!): User }
    `
    expect(validationErrors(sdl)).toEqual([])
  })

  it('produces a valid operation for a five-level object chain', () => {
    const sdl = `
      type E { v: String }
      type D { e: E }
      type C { d: D }
      type B { c: C }
      type A { b: B }
      type Query { a: A }
    `
    expect(validationErrors(sdl)).toEqual([])
  })

  it('falls back to __typename when a type has only composite fields past the depth cap', () => {
    const sdl = `
      type Node { next: Node }
      type Query { node: Node }
    `
    expect(validationErrors(sdl)).toEqual([])
    const { schema } = importGraphQL(sdl)
    expect(schema.operations[0].editorState.body).toContain('__typename')
  })

  /** The query text of the first generated operation. */
  function firstQuery(raw: string): string {
    const { schema } = importGraphQL(raw)
    return (JSON.parse(schema.operations[0].editorState.body) as { query: string }).query
  }

  // ISS-0105: a nested field with a required argument (non-null, no default) is left out.
  it('leaves out a nested object field with a required argument', () => {
    const sdl = `
      type Post { id: ID! }
      type User { id: ID! posts(first: Int!): [Post!]! }
      type Query { me: User }
    `
    expect(validationErrors(sdl)).toEqual([])
    const query = firstQuery(sdl)
    expect(query).not.toMatch(/\bposts\b/)
    expect(query).toMatch(/\bid\b/)
  })

  it('leaves out nested scalar and enum fields with a required argument', () => {
    const sdl = `
      enum Size { S M }
      type User {
        id: ID!
        avatar(size: Int!): String
        badge(size: Size!): Size
      }
      type Query { me: User }
    `
    expect(validationErrors(sdl)).toEqual([])
    const query = firstQuery(sdl)
    expect(query).not.toMatch(/\bavatar\b/)
    expect(query).not.toMatch(/\bbadge\b/)
  })

  it('keeps nested fields whose arguments are nullable or non-null with a default', () => {
    const sdl = `
      type Post { id: ID! }
      type User {
        id: ID!
        posts(first: Int! = 10): [Post!]!
        avatar(size: Int): String
      }
      type Query { me: User }
    `
    expect(validationErrors(sdl)).toEqual([])
    const query = firstQuery(sdl)
    expect(query).toMatch(/\bposts \{/)
    expect(query).toMatch(/\bavatar\b/)
  })

  it('selects __typename when every field of a nested type needs an argument', () => {
    const sdl = `
      type Repo { name: String }
      type User { repository(name: String!): Repo  login(format: String!): String }
      type Query { me: User }
    `
    expect(validationErrors(sdl)).toEqual([])
    expect(firstQuery(sdl)).toMatch(/me \{\s*__typename\s*\}/)
  })

  it('does not let fields that need an argument use up the ten-field cap', () => {
    const needArgs = Array.from({ length: 10 }, (_, i) => `f${i}(x: Int!): String`).join('\n')
    const sdl = `
      type User { ${needArgs}\n plain: String }
      type Query { me: User }
    `
    expect(validationErrors(sdl)).toEqual([])
    expect(firstQuery(sdl)).toMatch(/\bplain\b/)
  })

  it('applies the same rule to introspection JSON, defaults included', () => {
    const sdl = `
      type Post { id: ID! }
      type User { id: ID! posts(first: Int!): [Post!]! recent(first: Int! = 5): [Post!]! }
      type Query { me: User }
    `
    const json = JSON.stringify({ data: introspectionFromSchema(buildSchema(sdl)) })
    const query = firstQuery(json)
    expect(validate(buildSchema(sdl), parse(query)).map((e) => e.message)).toEqual([])
    expect(query).not.toMatch(/\bposts\b/)
    expect(query).toMatch(/\brecent \{/)
  })
})

describe('importGraphQL — sample variables (ISS-0096)', () => {
  type Body = { query: string; variables: Record<string, unknown> }

  function bodies(sdl: string): Map<string, { text: string; body: Body }> {
    const { schema } = importGraphQL(sdl)
    return new Map(
      schema.operations.map((op) => [
        op.displayName ?? op.name,
        { text: op.editorState.body, body: JSON.parse(op.editorState.body) as Body }
      ])
    )
  }

  /** Every op's variables, coerced against its own variable definitions by graphql-js. */
  function variableErrors(sdl: string): string[] {
    const gql = buildSchema(sdl)
    return [...bodies(sdl).values()].flatMap(({ body }) => {
      const doc = parse(body.query)
      const op = doc.definitions[0]
      if (op.kind !== 'OperationDefinition') return ['not an operation']
      const result = getVariableValues(gql, op.variableDefinitions ?? [], body.variables)
      return (result.errors ?? []).map((e) => e.message)
    })
  }

  /** A filter schema shaped like generated database APIs: recursive `_and/_or/_not`. */
  function filterSdl(tables: number, columns: number, relations: number): string {
    const comparison = Array.from({ length: 17 }, (_, i) => `  op${i}: String`).join('\n')
    const parts = [`input String_comparison_exp {\n${comparison}\n}`]
    const query: string[] = []
    for (let t = 0; t < tables; t++) {
      const fields = [
        `  _and: [t${t}_bool_exp!]`,
        `  _or: [t${t}_bool_exp!]`,
        `  _not: t${t}_bool_exp`
      ]
      for (let c = 0; c < columns; c++) fields.push(`  c${c}: String_comparison_exp`)
      for (let r = 1; r <= relations; r++) fields.push(`  rel${r}: t${(t + r) % tables}_bool_exp`)
      parts.push(`input t${t}_bool_exp {\n${fields.join('\n')}\n}`)
      parts.push(`type T${t} { id: ID! }`)
      query.push(`  t${t}(where: t${t}_bool_exp, limit: Int, offset: Int): [T${t}!]!`)
    }
    parts.push(`type Query {\n${query.join('\n')}\n}`)
    return parts.join('\n\n')
  }

  it('leaves optional recursive filter arguments out, so bodies stay small', () => {
    const all = bodies(filterSdl(20, 15, 5))
    expect(all.size).toBe(20)
    for (const { text, body } of all.values()) {
      expect(body.variables).toEqual({})
      expect(text.length).toBeLessThan(2_000)
    }
  })

  it('samples required arguments and leaves nullable ones out', () => {
    const sdl = `
      type User { id: ID! }
      type Query { user(id: ID!, verbose: Boolean, tags: [String!]!): User }
    `
    expect(bodies(sdl).get('user')?.body.variables).toEqual({ id: '1', tags: ['string'] })
    expect(variableErrors(sdl)).toEqual([])
  })

  it('samples a non-null argument even when it has a default, since its variable is required', () => {
    const sdl = `type Query { page(size: Int! = 10, cursor: String = "a"): String }`
    expect(bodies(sdl).get('page')?.body.variables).toEqual({ size: 0 })
    expect(variableErrors(sdl)).toEqual([])
  })

  it('fills a required input object with its required fields only', () => {
    const sdl = `
      enum Role { ADMIN USER }
      input Address { city: String!, zip: String }
      input NewUser {
        name: String!
        role: Role!
        nickname: String
        active: Boolean! = true
        address: Address!
        tags: [String!]
      }
      type Mutation { createUser(input: NewUser!): ID }
      type Query { ping: String }
    `
    expect(bodies(sdl).get('createUser')?.body.variables).toEqual({
      input: { name: 'string', role: 'ADMIN', address: { city: 'string' } }
    })
    expect(variableErrors(sdl)).toEqual([])
  })

  it('does not expand a required input type again on its own path', () => {
    const sdl = `
      input Tree { label: String!, children: [Tree!]! }
      input A { name: String!, bs: [B!]! }
      input B { as: [A!]! }
      type Query { tree(root: Tree!): String, pair(a: A!): String }
    `
    const all = bodies(sdl)
    expect(all.get('tree')?.body.variables).toEqual({ root: { label: 'string', children: [] } })
    expect(all.get('pair')?.body.variables).toEqual({ a: { name: 'string', bs: [{ as: [] }] } })
    expect(variableErrors(sdl)).toEqual([])
  })

  it('terminates on a non-null input cycle, leaving the recursing field out', () => {
    // Invalid per the spec, but buildSchema accepts it: the importer must still terminate.
    const sdl = `
      input Loop { id: ID!, next: Loop! }
      type Query { loop(l: Loop!): String }
    `
    expect(bodies(sdl).get('loop')?.body.variables).toEqual({ l: { id: '1' } })
  })
})
