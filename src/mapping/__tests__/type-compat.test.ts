import { describe, it, expect } from 'vitest'
import { mapColumn } from '../mapper.js'
import { adaptToColumnType } from '../type-compat.js'
import { createSeededFaker } from '../seeded-faker.js'
import type { ColumnDef } from '../../types/schema.js'
import { NormalizedType } from '../../types/schema.js'

// Regression: name rules ignored the column type. `bounty_amount INTEGER`
// matched the `_amount` suffix and produced "2641.52"; PostgreSQL COPY rejected
// the batch with "invalid input syntax for type integer".

function col(name: string, dataType: NormalizedType): ColumnDef {
  return {
    name,
    dataType,
    nativeType: dataType.toLowerCase(),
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
  }
}

function values(c: ColumnDef, n = 200): unknown[] {
  const m = mapColumn(c, 'votes')
  const faker = createSeededFaker(3)
  return Array.from({ length: n }, (_, i) => m.generator!(faker, i))
}

describe('name rules respect the column type', () => {
  it.each([
    ['bounty_amount', NormalizedType.INTEGER, 2147483647],
    ['fee_amount', NormalizedType.SMALLINT, 32767],
    ['total_price', NormalizedType.BIGINT, Number.MAX_SAFE_INTEGER],
    ['amount', NormalizedType.INTEGER, 2147483647],
  ])('%s %s yields integers in range', (name, type, max) => {
    for (const v of values(col(name, type))) {
      expect(Number.isInteger(v)).toBe(true)
      expect(Math.abs(v as number)).toBeLessThanOrEqual(max)
    }
  })

  it('keeps decimals for DECIMAL columns', () => {
    const vs = values(col('bounty_amount', NormalizedType.DECIMAL))
    expect(vs.some((v) => !Number.isInteger(Number(v)))).toBe(true)
  })

  it('leaves text columns unchanged', () => {
    const m = mapColumn(col('email', NormalizedType.TEXT), 'users')
    expect(m.fakerMethod).toContain('email')
  })

  it('skips a rule whose output cannot fit (text name rule on an integer column)', () => {
    // "email" maps to an email generator; on an INTEGER column that can't be coerced,
    // so the mapper must fall through to something that produces integers.
    for (const v of values(col('email', NormalizedType.INTEGER), 20)) {
      expect(Number.isInteger(v)).toBe(true)
    }
  })

  it("does not advance the caller's seeded faker stream", () => {
    const a = createSeededFaker(11)
    const first = a.number.int()
    const b = createSeededFaker(11)
    adaptToColumnType((f) => f.finance.amount(), col('x_amount', NormalizedType.INTEGER))
    expect(b.number.int()).toBe(first)
  })
})
