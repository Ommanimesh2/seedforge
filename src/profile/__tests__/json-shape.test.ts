import { describe, it, expect } from 'vitest'
import { summarizeJson, buildJsonSampler, estimateDistinct, isJsonShape } from '../json-shape.js'
import { normalizeProfile, extractProfile } from '../profile.js'
import { buildSampler } from '../sampler.js'
import { createSeededFaker } from '../../mapping/seeded-faker.js'
import { NormalizedType } from '../../types/schema.js'
import type { ColumnDef } from '../../types/schema.js'
import type pg from 'pg'

/** Event-like documents: fixed keys, an enum, a unique id, a skewed repo id, a list of commits, a data-keyed map. */
function sampleDocs(n: number): unknown[] {
  const docs: unknown[] = []
  for (let i = 0; i < n; i++) {
    const commits = Array.from({ length: i % 4 }, (_, k) => ({
      sha: (i * 7919 + k).toString(16).padStart(40, 'a'),
      message: `fix ${i} part ${k} of the thing that broke`,
    }))
    const labels: Record<string, number> = {}
    labels[`user_${i}`] = i // a new key in every document
    docs.push({
      action: ['opened', 'closed', 'reopened'][i % 3],
      id: 1_000_000 + i,
      repo: i % 10,
      url: `https://api.example.com/repos/${i}`,
      created_at: `2024-04-08T10:${String(i % 60).padStart(2, '0')}:00Z`,
      draft: i % 5 === 0,
      ...(i % 2 === 0 && { body: null }),
      commits,
      labels,
    })
  }
  return docs
}

describe('JSON structure summary', () => {
  const shape = summarizeJson(sampleDocs(1000), { totalDocs: 100_000 })
  const keys = shape.root.keys!

  it('records member presence, types and formats', () => {
    expect(shape.sampled).toBe(1000)
    expect(shape.root.types).toEqual({ object: 1 })
    expect(keys.action.n).toBe(1000)
    expect(keys.body.n).toBe(500)
    expect(keys.body.types).toEqual({ null: 1 })
    expect(keys.url.str?.format).toBe('uri')
    expect(keys.created_at.str?.format).toBe('date-time')
    expect(keys.draft.trueShare).toBeCloseTo(0.2, 2)
  })

  it('keeps enum-like values and estimates distinct counts for the whole table', () => {
    expect(keys.action.str?.top?.map(([v]) => v).sort()).toEqual(['closed', 'opened', 'reopened'])
    expect(keys.repo.num?.distinct).toBe(10)
    // every id seen once: unique across the whole table, not just the sample
    expect(keys.id.num?.distinct).toBe(100_000)
    expect(keys.id.num?.top).toBeUndefined()
  })

  it('records arrays with one position for their items', () => {
    expect(keys.commits.len).toEqual({ mean: 1.5, max: 3 })
    expect(keys.commits.items?.keys?.sha.str?.format).toBe('hex')
    expect(keys.commits.items?.keys?.sha.str?.len).toBe(40)
  })

  it('records objects keyed by data as maps, without their keys', () => {
    expect(keys.labels.keys).toBeUndefined()
    expect(keys.labels.map?.size).toBe(1)
    expect(keys.labels.map?.keyDistinct).toBe(100_000)
    expect(JSON.stringify(shape)).not.toContain('user_1')
  })

  it('sanitised: drops common strings unless enum-like', () => {
    const docs = Array.from({ length: 500 }, (_, i) => ({
      name: i % 100 === 0 ? 'Ada Lovelace' : `person ${i}`,
      kind: i % 2 ? 'a' : 'b',
    }))
    const open = summarizeJson(docs, { totalDocs: 500 })
    const safe = summarizeJson(docs, { totalDocs: 500, sanitize: true })
    expect(open.root.keys!.name.str?.top?.[0][0]).toBe('Ada Lovelace')
    expect(safe.root.keys!.name.str?.top).toBeUndefined()
    expect(JSON.stringify(safe)).not.toContain('Ada')
    expect(safe.root.keys!.kind.str?.top).toHaveLength(2)
  })

  it('estimates distinct values like ANALYZE', () => {
    expect(
      estimateDistinct(
        new Map([
          ['a', 5],
          ['b', 5],
        ]),
        10,
        1000,
      ),
    ).toBe(2)
    expect(
      estimateDistinct(
        new Map([
          ['a', 1],
          ['b', 1],
        ]),
        2,
        1000,
      ),
    ).toBe(1000)
    const mixed = new Map<string, number>([
      ['a', 3],
      ['b', 1],
      ['c', 1],
    ])
    const est = estimateDistinct(mixed, 5, 1000)
    expect(est).toBeGreaterThan(3)
    expect(est).toBeLessThanOrEqual(1000)
  })
})

describe('JSON documents from a structure summary', () => {
  const shape = summarizeJson(sampleDocs(2000), { totalDocs: 20_000 })
  const faker = createSeededFaker(7)
  const gen = buildJsonSampler(shape, 20_000)
  const docs = Array.from({ length: 5000 }, (_, i) => gen(faker, i) as Record<string, unknown>)

  it('reproduces presence, enums and types', () => {
    const withBody = docs.filter((d) => 'body' in d).length / docs.length
    expect(withBody).toBeGreaterThan(0.45)
    expect(withBody).toBeLessThan(0.55)
    expect(new Set(docs.map((d) => d.action))).toEqual(new Set(['opened', 'closed', 'reopened']))
    expect(docs.every((d) => typeof d.id === 'number' && Number.isInteger(d.id))).toBe(true)
    expect(docs.every((d) => String(d.url).startsWith('https://'))).toBe(true)
    expect(docs.every((d) => !Number.isNaN(Date.parse(String(d.created_at))))).toBe(true)
  })

  it('reproduces distinct counts: unique stays unique, low cardinality repeats', () => {
    expect(new Set(docs.map((d) => d.id)).size).toBeGreaterThan(4900)
    expect(new Set(docs.map((d) => d.repo)).size).toBeLessThanOrEqual(10)
    // documents differ from each other, unlike sampling whole pg_stats values
    expect(new Set(docs.map((d) => JSON.stringify(d))).size).toBe(docs.length)
  })

  it('reproduces array lengths and map sizes on average', () => {
    const lens = docs.map((d) => (d.commits as unknown[]).length)
    const mean = lens.reduce((a, b) => a + b, 0) / lens.length
    expect(mean).toBeGreaterThan(1.2)
    expect(mean).toBeLessThan(1.8)
    expect(Math.max(...lens)).toBeLessThanOrEqual(3)
    const sizes = docs.map((d) => Object.keys(d.labels as object).length)
    expect(sizes.reduce((a, b) => a + b, 0) / sizes.length).toBeGreaterThan(0.7)
  })

  it('is used by the column sampler when a profile has it', () => {
    const column: ColumnDef = {
      name: 'payload',
      dataType: NormalizedType.JSONB,
      nativeType: 'jsonb',
      isNullable: true,
      hasDefault: false,
      defaultValue: null,
      isAutoIncrement: false,
      isGenerated: false,
      maxLength: null,
      numericPrecision: null,
      numericScale: null,
      enumValues: null,
      comment: null,
    }
    const s = buildSampler({ nullFrac: 0, mcv: ['{}'], mcf: [0.9], json: shape }, column, 1000)
    const v = s!(createSeededFaker(1), 0) as Record<string, unknown>
    expect(v).toHaveProperty('action')
  })
})

describe('JSON structure in profiles', () => {
  it('survives a profile file round trip and ignores malformed shapes', () => {
    const shape = summarizeJson([{ a: 1 }], { totalDocs: 1 })
    const p = normalizeProfile({
      tables: { t: { rowCount: 1, columns: { j: { json: shape }, k: { json: { nope: 1 } } } } },
    })
    expect(isJsonShape(p.tables.t.columns.j.json)).toBe(true)
    expect(p.tables.t.columns.k.json).toBeUndefined()
  })

  function client(handler: (sql: string) => { rows: unknown[] }): pg.Client & { sqls: string[] } {
    const sqls: string[] = []
    return {
      sqls,
      query: async (sql: string) => {
        sqls.push(sql)
        return handler(sql)
      },
    } as unknown as pg.Client & { sqls: string[] }
  }
  const statsRow = {
    table_name: 'events',
    partitioned: false,
    row_count: '1000000',
    column_name: 'payload',
    type_category: 'U',
    type_name: 'jsonb',
    null_frac: 0,
    n_distinct: -1,
    avg_width: 900,
    correlation: null,
    mcv: null,
    mcf: null,
    hist: null,
  }

  it('samples json columns read-only, by block on large tables', async () => {
    const c = client((sql) => {
      if (sql.startsWith('SHOW')) return { rows: [{ server_version: '16.4' }] }
      if (sql.includes('pg_stats')) return { rows: [statsRow] }
      if (sql.includes('TABLESAMPLE'))
        return { rows: [{ v: '{"a": 1}' }, { v: '{"a": 2, "b": "x"}' }] }
      return { rows: [] }
    })
    const p = await extractProfile(c, 'public', { jsonSample: 100 })
    const shape = p.tables.events.columns.payload.json!
    expect(shape.sampled).toBe(2)
    expect(shape.root.keys?.b.n).toBe(1)
    expect(c.sqls).toContain('BEGIN READ ONLY')
    expect(c.sqls.some((s) => s.startsWith('SET LOCAL statement_timeout'))).toBe(true)
    expect(c.sqls.find((s) => s.includes('TABLESAMPLE'))).toContain('"public"."events"')
  })

  it('warns and keeps going when a sample fails; skips sampling when asked', async () => {
    const warnings: string[] = []
    const c = client((sql) => {
      if (sql.startsWith('SHOW')) return { rows: [{ server_version: '16.4' }] }
      if (sql.includes('pg_stats')) return { rows: [statsRow] }
      if (sql.includes('SELECT "payload"')) throw new Error('permission denied')
      return { rows: [] }
    })
    const p = await extractProfile(c, 'public', { onWarning: (m) => warnings.push(m) })
    expect(p.tables.events.columns.payload.json).toBeUndefined()
    expect(warnings[0]).toMatch(/events.payload.*permission denied/)
    expect(c.sqls).toContain('ROLLBACK')

    const c2 = client((sql) =>
      sql.includes('pg_stats') ? { rows: [statsRow] } : { rows: [{ server_version: '16' }] },
    )
    await extractProfile(c2, 'public', { jsonSample: 0 })
    expect(c2.sqls.some((s) => s.includes('SELECT "payload"'))).toBe(false)
  })
})
