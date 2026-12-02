import { describe, it, expect } from 'vitest'
import { normalizeProfile, profileFor, absDistinct, extractProfile } from '../profile.js'
import { buildSampler, buildKeySampler, snapToParent, parseNumeric } from '../sampler.js'
import { generateTableRows } from '../../generate/generate-table.js'
import { ReferencePoolManager } from '../../generate/reference-pool.js'
import { UniqueTracker } from '../../generate/unique-tracker.js'
import { createGenerationConfig } from '../../generate/config.js'
import { mapTable } from '../../mapping/mapper.js'
import { createSeededFaker } from '../../mapping/seeded-faker.js'
import type { ColumnDef, TableDef } from '../../types/schema.js'
import { NormalizedType } from '../../types/schema.js'
import type pg from 'pg'

function col(name: string, o: Partial<ColumnDef> = {}): ColumnDef {
  return {
    name,
    dataType: NormalizedType.TEXT,
    nativeType: 'text',
    isNullable: false,
    hasDefault: false,
    defaultValue: null,
    isAutoIncrement: false,
    isGenerated: false,
    maxLength: null,
    numericPrecision: null,
    numericScale: null,
    enumValues: null,
    comment: null,
    ...o,
  }
}
const INT = { dataType: NormalizedType.INTEGER, nativeType: 'int4' }
const TS = { dataType: NormalizedType.TIMESTAMP, nativeType: 'timestamp' }

describe('profile files', () => {
  it('reads the raw pg_stats shape (snake_case, reltuples)', () => {
    const p = normalizeProfile({
      tables: {
        users: {
          reltuples: 1000.4,
          columns: {
            age: { null_frac: 0.1, n_distinct: -0.5, avg_width: 4, mcv: [1], mcf: [0.2] },
          },
        },
      },
    })
    expect(p.tables.users.rowCount).toBe(1000)
    expect(p.tables.users.columns.age).toMatchObject({
      nullFrac: 0.1,
      nDistinct: -0.5,
      avgWidth: 4,
      mcv: ['1'],
      mcf: [0.2],
    })
  })
  it('rejects files that are not profiles', () => {
    expect(() => normalizeProfile({ nope: 1 })).toThrow(/statistics profile/)
  })
  it('finds tables by qualified or bare name', () => {
    const p = normalizeProfile({ tables: { users: { rowCount: 1, columns: {} } } })
    expect(profileFor(p, 'public.users')).toBeDefined()
    expect(profileFor(p, 'public.posts')).toBeUndefined()
  })
  it('converts negative n_distinct to a count', () => {
    expect(absDistinct(-0.25, 1000)).toBe(250)
    expect(absDistinct(42, 1000)).toBe(42)
  })
})

describe('samplers', () => {
  const faker = createSeededFaker(11)

  it('reproduces most-common-value frequencies', () => {
    const s = buildSampler({ mcv: ['1', '2'], mcf: [0.6, 0.4], hist: null }, col('t', INT), 10_000)!
    const vals = Array.from({ length: 10_000 }, (_, i) => s(faker, i))
    const ones = vals.filter((v) => v === 1).length / vals.length
    expect(ones).toBeGreaterThan(0.56)
    expect(ones).toBeLessThan(0.64)
    expect(vals.every((v) => v === 1 || v === 2)).toBe(true)
  })

  it('keeps values inside the histogram range, MCVs at their share', () => {
    const s = buildSampler(
      { mcv: ['500'], mcf: [0.3], hist: ['0', '10', '20', '100'], nDistinct: -1 },
      col('n', INT),
      5000,
    )!
    const vals = Array.from({ length: 5000 }, (_, i) => s(faker, i) as number)
    const mcvShare = vals.filter((v) => v === 500).length / vals.length
    expect(mcvShare).toBeGreaterThan(0.26)
    expect(mcvShare).toBeLessThan(0.34)
    expect(vals.filter((v) => v !== 500).every((v) => v >= 0 && v <= 100)).toBe(true)
    // equal-depth buckets: about a third of the rest falls in 0..10
    const low =
      vals.filter((v) => v !== 500 && v <= 10).length / vals.filter((v) => v !== 500).length
    expect(low).toBeGreaterThan(0.28)
    expect(low).toBeLessThan(0.39)
  })

  it('draws from a pool of n_distinct values when there are few', () => {
    const s = buildSampler({ hist: ['0', '1000000'], nDistinct: 20 }, col('n', INT), 10_000)!
    const vals = new Set(Array.from({ length: 10_000 }, (_, i) => s(faker, i)))
    expect(vals.size).toBeLessThanOrEqual(20)
  })

  it('follows row order for correlated columns', () => {
    const s = buildSampler(
      {
        hist: ['2020-01-01 00:00:00', '2021-01-01 00:00:00', '2024-01-01 00:00:00'],
        correlation: 0.99,
      },
      col('created', TS),
      1000,
    )!
    const v = Array.from({ length: 1000 }, (_, i) => (s(faker, i) as Date).getTime())
    for (let i = 1; i < v.length; i++) expect(v[i]).toBeGreaterThanOrEqual(v[i - 1])
    expect(new Date(v[0]).getUTCFullYear()).toBe(2020)
    expect(new Date(v[999]).getUTCFullYear()).toBe(2023)
  })

  it('generates text of the recorded average length', () => {
    const s = buildSampler({ avgWidth: 81, nDistinct: -1 }, col('body'), 3000)!
    const lens = Array.from({ length: 3000 }, (_, i) => (s(faker, i) as string).length)
    const avg = lens.reduce((a, b) => a + b, 0) / lens.length
    expect(avg).toBeGreaterThan(65)
    expect(avg).toBeLessThan(95)
  })

  it('uses only allowed enum values from the MCV list', () => {
    const s = buildSampler(
      { mcv: ['a', 'zz'], mcf: [0.5, 0.5] },
      col('k', { enumValues: ['a', 'b'] }),
      100,
    )!
    expect(Array.from({ length: 50 }, (_, i) => s(faker, i)).every((v) => v === 'a')).toBe(true)
  })

  it('returns parsed JSON for json columns', () => {
    const s = buildSampler(
      { mcv: ['{"a": 1}'], mcf: [1] },
      col('j', { dataType: NormalizedType.JSONB, nativeType: 'jsonb' }),
      10,
    )!
    expect(s(faker, 0)).toEqual({ a: 1 })
  })

  it('parses Postgres timestamp and date text', () => {
    expect(parseNumeric('2024-04-08 00:00:00+00', 'time')).toBe(Date.UTC(2024, 3, 8))
    expect(parseNumeric('2024-04-08', 'time')).toBe(Date.UTC(2024, 3, 8))
    expect(parseNumeric('2024-04-08 10:00:00', 'time')).toBe(Date.UTC(2024, 3, 8, 10))
  })
})

describe('keys and foreign keys', () => {
  it('spreads unique keys over the source range, strictly increasing', () => {
    const key = buildKeySampler({ hist: ['5', '100000', '1000000'] }, 10_000, 0)!
    const ids = Array.from({ length: 10_000 }, (_, i) => key(i))
    for (let i = 1; i < ids.length; i++) expect(ids[i]).toBeGreaterThan(ids[i - 1])
    expect(ids[0]).toBeGreaterThanOrEqual(5)
    expect(ids[9999]).toBeLessThanOrEqual(1_000_000)
    // half the keys below 100000, as in the histogram
    expect(ids.filter((v) => v <= 100_000).length).toBeGreaterThan(4000)
  })
  it('falls back (null) when the range cannot hold n keys', () => {
    expect(buildKeySampler({ hist: ['1', '100'] }, 1000, 0)).toBeNull()
  })
  it('snaps to the nearest parent key', () => {
    const sorted = Float64Array.from([10, 20, 40])
    expect(snapToParent(sorted, 0)).toBe(0)
    expect(snapToParent(sorted, 26)).toBe(1)
    expect(snapToParent(sorted, 31)).toBe(2)
    expect(snapToParent(sorted, 999)).toBe(2)
  })
})

describe('generation with a profile', () => {
  const users: TableDef = {
    name: 'users',
    schema: 'public',
    columns: new Map([
      ['id', col('id', INT)],
      ['country', col('country', { isNullable: true })],
    ]),
    primaryKey: { columns: ['id'], name: 'users_pkey' },
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    indexes: [],
    comment: null,
  }
  const posts: TableDef = {
    ...users,
    name: 'posts',
    columns: new Map([
      ['id', col('id', INT)],
      ['owner_id', col('owner_id', { ...INT, isNullable: true })],
    ]),
    primaryKey: { columns: ['id'], name: 'posts_pkey' },
    foreignKeys: [
      {
        name: 'posts_owner_fk',
        columns: ['owner_id'],
        referencedTable: 'users',
        referencedSchema: 'public',
        referencedColumns: ['id'],
        onDelete: 'NO_ACTION' as never,
        onUpdate: 'NO_ACTION' as never,
        isDeferrable: false,
        isDeferred: false,
        isVirtual: false,
      },
    ],
  }
  const profile = normalizeProfile({
    tables: {
      users: {
        rowCount: 2000,
        columns: {
          id: { hist: ['1', '50000', '100000'] },
          country: { null_frac: 0.25, mcv: ['IN', 'US'], mcf: [0.5, 0.25], n_distinct: 2 },
        },
      },
      posts: {
        rowCount: 5000,
        // one owner (id near 777) has 40% of posts, 10% are NULL
        columns: {
          id: { hist: ['1', '200000'] },
          owner_id: { null_frac: 0.1, mcv: ['777'], mcf: [0.4], hist: ['1', '100000'] },
        },
      },
    },
  })

  function run(t: TableDef, pool: ReferencePoolManager) {
    const config = createGenerationConfig({
      globalRowCount: 10,
      seed: 9,
      profile,
      tableRowCounts: new Map(Object.entries(profile.tables).map(([k, v]) => [k, v.rowCount])),
    })
    const res = generateTableRows({
      table: t,
      mappingResult: mapTable(t),
      config,
      faker: createSeededFaker(9),
      referencePool: pool,
      uniqueTracker: new UniqueTracker(),
      existingData: {
        rowCount: 0,
        existingPKs: [],
        existingUniqueValues: new Map(),
        sequenceValues: new Map(),
      },
      deferredFKColumns: new Set(),
    })
    pool.addGenerated(`public.${t.name}`, res.generatedPKs)
    return res.rows
  }

  it('honours row counts, NULL rates, value frequencies and FK skew', () => {
    const pool = new ReferencePoolManager()
    const u = run(users, pool)
    expect(u).toHaveLength(2000)
    expect(Math.max(...u.map((r) => r.id as number))).toBeGreaterThan(2000) // not 1..n
    const nulls = u.filter((r) => r.country === null).length / u.length
    expect(nulls).toBeGreaterThan(0.2)
    expect(nulls).toBeLessThan(0.3)
    expect(
      u.filter((r) => r.country !== null).every((r) => r.country === 'IN' || r.country === 'US'),
    ).toBe(true)

    const p = run(posts, pool)
    expect(p).toHaveLength(5000)
    const ids = new Set(u.map((r) => r.id))
    expect(p.every((r) => r.owner_id === null || ids.has(r.owner_id))).toBe(true)
    const counts = new Map<unknown, number>()
    for (const r of p)
      if (r.owner_id !== null) counts.set(r.owner_id, (counts.get(r.owner_id) ?? 0) + 1)
    const top = Math.max(...counts.values())
    expect(top / p.length).toBeGreaterThan(0.3) // the heavy owner survives
    const pn = p.filter((r) => r.owner_id === null).length / p.length
    expect(pn).toBeGreaterThan(0.07)
    expect(pn).toBeLessThan(0.13)
  })
})

describe('extractProfile', () => {
  function fakeClient(rows: unknown[]): pg.Client {
    return {
      query: async (sql: string) =>
        sql.startsWith('SHOW') ? { rows: [{ server_version: '16.4' }] } : { rows },
    } as unknown as pg.Client
  }
  const rows = [
    {
      table_name: 'users',
      partitioned: false,
      row_count: '1000',
      column_name: 'email',
      type_category: 'S',
      null_frac: 0,
      n_distinct: -1,
      avg_width: 20,
      correlation: 0.1,
      mcv: null,
      mcf: null,
      hist: ['a@x', 'z@x'],
    },
    {
      table_name: 'users',
      partitioned: false,
      row_count: '1000',
      column_name: 'status',
      type_category: 'S',
      null_frac: 0,
      n_distinct: 3,
      avg_width: 6,
      correlation: 0.2,
      mcv: ['active', 'gone'],
      mcf: [0.7, 0.2],
      hist: null,
    },
    {
      table_name: 'users',
      partitioned: false,
      row_count: '1000',
      column_name: 'age',
      type_category: 'N',
      null_frac: 0.1,
      n_distinct: 80,
      avg_width: 4,
      correlation: 0,
      mcv: ['30'],
      mcf: [0.05],
      hist: ['18', '90'],
    },
  ]
  it('keeps everything without --sanitize', async () => {
    const p = await extractProfile(fakeClient(rows), 'public')
    expect(p.tables.users.rowCount).toBe(1000)
    expect(p.tables.users.columns.email.hist).toEqual(['a@x', 'z@x'])
    expect(p.source).toBe('PostgreSQL 16.4')
  })
  it('--sanitize drops text histograms and high-cardinality text MCVs, keeps enum-like ones and numbers', async () => {
    const p = await extractProfile(fakeClient(rows), 'public', { sanitize: true })
    expect(p.sanitized).toBe(true)
    expect(p.tables.users.columns.email.hist).toBeNull()
    expect(p.tables.users.columns.email.avgWidth).toBe(20)
    expect(p.tables.users.columns.status.mcv).toEqual(['active', 'gone'])
    expect(p.tables.users.columns.age.hist).toEqual(['18', '90'])
  })
})
