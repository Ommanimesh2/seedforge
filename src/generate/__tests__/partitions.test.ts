import { describe, it, expect } from 'vitest'
import { fitPartitionKey, parsePartitionBound } from '../partition-fit.js'
import { generateTableRows } from '../generate-table.js'
import { ReferencePoolManager } from '../reference-pool.js'
import { UniqueTracker } from '../unique-tracker.js'
import { createGenerationConfig } from '../config.js'
import { mapTable } from '../../mapping/mapper.js'
import { createSeededFaker } from '../../mapping/seeded-faker.js'
import type { TableDef, ColumnDef, PartitioningDef } from '../../types/schema.js'
import { NormalizedType } from '../../types/schema.js'

// Regression: Seedforge listed partitions as tables of their own and knew nothing
// about partition bounds, so a RANGE-partitioned table failed with
// 'no partition of relation "events" found for row'.

describe('parsePartitionBound', () => {
  it('parses a timestamptz range', () => {
    expect(
      parsePartitionBound(
        "FOR VALUES FROM ('2024-04-08 00:00:00+00') TO ('2024-04-09 00:00:00+00')",
      ),
    ).toEqual({ kind: 'range', from: '2024-04-08 00:00:00+00', to: '2024-04-09 00:00:00+00' })
  })
  it('maps MINVALUE / MAXVALUE to open ends', () => {
    expect(parsePartitionBound('FOR VALUES FROM (MINVALUE) TO (100)')).toEqual({
      kind: 'range',
      from: null,
      to: '100',
    })
    expect(parsePartitionBound('FOR VALUES FROM (100) TO (MAXVALUE)')).toEqual({
      kind: 'range',
      from: '100',
      to: null,
    })
  })
  it('parses list values with quotes', () => {
    expect(parsePartitionBound("FOR VALUES IN ('eu', 'it''s', NULL)")).toEqual({
      kind: 'list',
      values: ['eu', "it's"],
    })
  })
  it('recognises DEFAULT and rejects multi-column bounds', () => {
    expect(parsePartitionBound('DEFAULT')).toEqual({ kind: 'default' })
    expect(parsePartitionBound("FOR VALUES FROM (1, 'a') TO (2, 'b')")).toBeNull()
  })
})

describe('fitPartitionKey', () => {
  const faker = createSeededFaker(1)
  const days: PartitioningDef = {
    column: 'created_at',
    strategy: 'range',
    ranges: [
      { from: '2024-04-08 00:00:00+00', to: '2024-04-09 00:00:00+00' },
      { from: '2024-04-10 00:00:00+00', to: '2024-04-11 00:00:00+00' },
    ],
    hasDefault: false,
  }
  const inside = (d: Date) =>
    (d >= new Date('2024-04-08T00:00:00Z') && d < new Date('2024-04-09T00:00:00Z')) ||
    (d >= new Date('2024-04-10T00:00:00Z') && d < new Date('2024-04-11T00:00:00Z'))

  it('moves out-of-range dates into a partition, keeping Date type', () => {
    for (let i = 0; i < 200; i++) {
      const row: Record<string, unknown> = { created_at: new Date('2025-06-01T00:00:00Z') }
      fitPartitionKey(row, days, faker)
      expect(row.created_at).toBeInstanceOf(Date)
      expect(inside(row.created_at as Date)).toBe(true)
    }
  })
  it('keeps values already inside a partition', () => {
    const d = new Date('2024-04-10T12:00:00Z')
    const row: Record<string, unknown> = { created_at: d }
    fitPartitionKey(row, days, faker)
    expect(row.created_at).toBe(d)
  })
  it('fills a NULL key (no DEFAULT partition to take it)', () => {
    const row: Record<string, unknown> = { created_at: null }
    fitPartitionKey(row, days, faker)
    expect(inside(new Date(row.created_at as string))).toBe(true)
  })
  it('keeps ISO strings as strings and integers as integers', () => {
    const row: Record<string, unknown> = { created_at: '2030-01-01T00:00:00.000Z' }
    fitPartitionKey(row, days, faker)
    expect(typeof row.created_at).toBe('string')
    const ints: PartitioningDef = {
      column: 'n',
      strategy: 'range',
      ranges: [{ from: '100', to: '200' }],
      hasDefault: false,
    }
    const r2: Record<string, unknown> = { n: 5 }
    fitPartitionKey(r2, ints, faker)
    expect(r2.n).toBeGreaterThanOrEqual(100)
    expect(r2.n).toBeLessThan(200)
    expect(Number.isInteger(r2.n)).toBe(true)
  })
  it('handles LIST partitions and leaves tables with a DEFAULT partition alone', () => {
    const list: PartitioningDef = {
      column: 'region',
      strategy: 'list',
      values: ['eu', 'us'],
      hasDefault: false,
    }
    const row: Record<string, unknown> = { region: 'zz' }
    fitPartitionKey(row, list, faker)
    expect(['eu', 'us']).toContain(row.region)
    const withDefault = { ...days, hasDefault: true }
    const r2: Record<string, unknown> = { created_at: new Date('2030-01-01T00:00:00Z') }
    fitPartitionKey(r2, withDefault, faker)
    expect((r2.created_at as Date).getUTCFullYear()).toBe(2030)
  })
})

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

describe('generation respects partition bounds', () => {
  it('every generated created_at lands in a partition', () => {
    const table: TableDef = {
      name: 'events',
      schema: 'public',
      columns: new Map([
        ['id', col('id', { dataType: NormalizedType.BIGINT, nativeType: 'int8' })],
        [
          'created_at',
          col('created_at', { dataType: NormalizedType.TIMESTAMPTZ, nativeType: 'timestamptz' }),
        ],
      ]),
      primaryKey: { columns: ['id', 'created_at'], name: 'events_pkey' },
      foreignKeys: [],
      uniqueConstraints: [],
      checkConstraints: [],
      indexes: [],
      comment: null,
      partitioning: {
        column: 'created_at',
        strategy: 'range',
        ranges: [{ from: '2024-04-08 00:00:00+00', to: '2024-04-15 00:00:00+00' }],
        hasDefault: false,
      },
    }
    const rows = generateTableRows({
      table,
      mappingResult: mapTable(table),
      config: createGenerationConfig({ globalRowCount: 500, seed: 3 }),
      faker: createSeededFaker(3),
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
    expect(rows).toHaveLength(500)
    for (const r of rows) {
      const d = new Date(r.created_at as string | Date)
      expect(d >= new Date('2024-04-08T00:00:00Z') && d < new Date('2024-04-15T00:00:00Z')).toBe(
        true,
      )
    }
  })
})
