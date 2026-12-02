import { Faker, en } from '@faker-js/faker'
import type { ColumnDef } from '../types/schema.js'
import { NormalizedType } from '../types/schema.js'
import type { GeneratorFn } from './types.js'

/**
 * Name-based rules (exact name, suffix, prefix, pattern) pick a generator from
 * the column's name alone. A name can promise a type the column doesn't have:
 * `bounty_amount INTEGER` matches the `_amount` rule, which yields "2641.52",
 * and COPY rejects the whole batch.
 *
 * `adaptToColumnType` samples the candidate generator once and decides:
 *   - compatible        -> the generator unchanged
 *   - safely coercible  -> a wrapped generator (e.g. round + clamp for integers)
 *   - incompatible      -> null, so the mapper moves on to the next rule
 *
 * Sampling uses a private Faker instance so the caller's seeded stream is not
 * advanced: output for a given --seed stays identical for compatible columns.
 */

const probe = new Faker({ locale: [en] })
probe.seed(1)

const SAMPLES = 5

const INT_RANGE: Partial<Record<NormalizedType, [number, number]>> = {
  [NormalizedType.SMALLINT]: [-32768, 32767],
  [NormalizedType.INTEGER]: [-2147483648, 2147483647],
  [NormalizedType.BIGINT]: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
}

const FLOAT_TYPES = new Set<NormalizedType>([
  NormalizedType.REAL,
  NormalizedType.DOUBLE,
  NormalizedType.DECIMAL,
])

const DATE_TYPES = new Set<NormalizedType>([
  NormalizedType.DATE,
  NormalizedType.TIMESTAMP,
  NormalizedType.TIMESTAMPTZ,
])

function asNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'bigint') return Number(v)
  if (typeof v === 'string' && v.trim() !== '' && /^[-+]?\d+(\.\d+)?$/.test(v.trim())) {
    return Number(v)
  }
  return null
}

function isDateLike(v: unknown): boolean {
  if (v instanceof Date) return !Number.isNaN(v.getTime())
  if (typeof v === 'string') return /^\d{4}-\d{2}-\d{2}/.test(v) && !Number.isNaN(Date.parse(v))
  return false
}

function sample(generator: GeneratorFn): unknown[] {
  const out: unknown[] = []
  for (let i = 0; i < SAMPLES; i++) {
    try {
      out.push(generator(probe, i))
    } catch {
      out.push(undefined)
    }
  }
  return out
}

export function adaptToColumnType(generator: GeneratorFn, column: ColumnDef): GeneratorFn | null {
  const type = column.dataType

  const intRange = INT_RANGE[type]
  if (intRange) {
    const values = sample(generator)
    const nums = values.map(asNumber)
    if (nums.some((n) => n === null)) return null
    if (nums.every((n) => Number.isInteger(n) && n! >= intRange[0] && n! <= intRange[1])) {
      return generator
    }
    const [lo, hi] = intRange
    return (faker, rowIndex) => {
      const n = asNumber(generator(faker, rowIndex))
      if (n === null) return null
      return Math.min(hi, Math.max(lo, Math.round(n)))
    }
  }

  if (FLOAT_TYPES.has(type)) {
    return sample(generator).every((v) => asNumber(v) !== null) ? generator : null
  }

  if (DATE_TYPES.has(type)) {
    return sample(generator).every(isDateLike) ? generator : null
  }

  // Text-like and other types accept whatever the rule produced (unchanged behaviour).
  return generator
}
