import { describe, it, expect } from 'vitest'
import { generateTableRows } from '../generate-table.js'
import { ReferencePoolManager } from '../reference-pool.js'
import { UniqueTracker } from '../unique-tracker.js'
import { createGenerationConfig, getRowCount, lookupByTable } from '../config.js'
import { buildGenerationOverrides } from '../overrides.js'
import { mapTable } from '../../mapping/mapper.js'
import { createSeededFaker } from '../../mapping/seeded-faker.js'
import type { TableDef, ColumnDef } from '../../types/schema.js'
import { NormalizedType } from '../../types/schema.js'
import type { TableConfig } from '../../config/types.js'

// Regression: .seedforge.yml `tables.<t>.count` and `tables.<t>.columns.<c>`
// (values/weights, generator, nullable, unique) were validated but never reached
// the generator. Only `relationships` was wired.

function col(name: string, o: Partial<ColumnDef> = {}): ColumnDef {
  return {
    name,
    dataType: NormalizedType.TEXT,
    nativeType: 'text',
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
    ...o,
  }
}

function accounts(): TableDef {
  return {
    name: 'accounts',
    schema: 'public',
    columns: new Map([
      [
        'id',
        col('id', { dataType: NormalizedType.INTEGER, nativeType: 'integer', isNullable: false }),
      ],
      ['status', col('status')],
      ['note', col('note')],
      ['code', col('code')],
      [
        'created_at',
        col('created_at', { dataType: NormalizedType.TIMESTAMPTZ, nativeType: 'timestamptz' }),
      ],
    ]),
    primaryKey: { columns: ['id'], name: 'accounts_pkey' },
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    indexes: [],
    comment: null,
  }
}

function run(tables: Record<string, TableConfig>, globalRowCount = 10) {
  const table = accounts()
  const overrides = buildGenerationOverrides(tables, 'public')
  const config = createGenerationConfig({ globalRowCount, seed: 7, ...overrides })
  return generateTableRows({
    table,
    mappingResult: mapTable(table),
    config,
    faker: createSeededFaker(7),
    referencePool: new ReferencePoolManager(),
    uniqueTracker: new UniqueTracker(),
    existingData: {
      rowCount: 0,
      existingPKs: [],
      existingUniqueValues: new Map(),
      sequenceValues: new Map(),
    },
    deferredFKColumns: new Set(),
  }).rows
}

describe('config overrides reach generation', () => {
  it('per-table count overrides the global count (bare table name)', () => {
    expect(run({ accounts: { count: 37 } }, 1000)).toHaveLength(37)
  })

  it('per-table count works with a qualified table name too', () => {
    expect(run({ 'public.accounts': { count: 12 } }, 1000)).toHaveLength(12)
  })

  it('values + weights are used, with no default NULLs', () => {
    const rows = run({
      accounts: { count: 2000, columns: { status: { values: ['x', 'y'], weights: [0.9, 0.1] } } },
    })
    const xs = rows.filter((r) => r.status === 'x').length
    expect(rows.every((r) => r.status === 'x' || r.status === 'y')).toBe(true)
    expect(xs / rows.length).toBeGreaterThan(0.85)
    expect(xs / rows.length).toBeLessThan(0.95)
  })

  it('values with an explicit nullable keeps that NULL rate', () => {
    const rows = run({
      accounts: { count: 2000, columns: { status: { values: ['x'], nullable: 0.5 } } },
    })
    const nulls = rows.filter((r) => r.status === null).length / rows.length
    expect(nulls).toBeGreaterThan(0.45)
    expect(nulls).toBeLessThan(0.55)
  })

  it('per-column nullable replaces the global 10% rate', () => {
    const many = run({ accounts: { count: 2000, columns: { note: { nullable: 0.8 } } } })
    const none = run({ accounts: { count: 2000, columns: { note: { nullable: 0 } } } })
    const rate = many.filter((r) => r.note === null).length / many.length
    expect(rate).toBeGreaterThan(0.75)
    expect(rate).toBeLessThan(0.85)
    expect(none.some((r) => r.note === null)).toBe(false)
  })

  it('generator override replaces the heuristic mapping, including timestamp pairs', () => {
    const rows = run({
      accounts: { count: 50, columns: { created_at: { generator: 'faker.lorem.word' } } },
    })
    expect(rows.every((r) => typeof r.created_at === 'string')).toBe(true)
  })

  it('unique: true makes a column unique', () => {
    const rows = run({
      accounts: {
        count: 200,
        columns: { code: { generator: 'faker.string.alphanumeric', unique: true } },
      },
    })
    expect(new Set(rows.map((r) => r.code)).size).toBe(200)
  })

  it('tables without config keep the defaults', () => {
    const cfg = createGenerationConfig({
      globalRowCount: 9,
      ...buildGenerationOverrides({ other: { count: 3 } }, 'public'),
    })
    expect(getRowCount(cfg, 'public.accounts')).toBe(9)
    expect(getRowCount(cfg, 'public.other')).toBe(3)
  })
})

describe('lookupByTable', () => {
  it('prefers the qualified key, falls back to the bare name', () => {
    const m = new Map([
      ['users', 1],
      ['audit.users', 2],
    ])
    expect(lookupByTable(m, 'audit.users')).toBe(2)
    expect(lookupByTable(m, 'public.users')).toBe(1)
    expect(lookupByTable(m, 'main.users')).toBe(1)
    expect(lookupByTable(m, 'public.orders')).toBeUndefined()
    expect(lookupByTable(undefined, 'public.users')).toBeUndefined()
  })
})
