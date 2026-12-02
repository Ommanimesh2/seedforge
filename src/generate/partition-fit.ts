import type { Faker } from '@faker-js/faker'
import type { PartitioningDef } from '../types/schema.js'

/**
 * Keep a partitioned table's partition key inside its partitions.
 *
 * Without this, a RANGE-partitioned table rejects most generated rows
 * ("no partition of relation ... found for row"): default timestamps cover the
 * last two years, default integers 1..100000, and neither knows the bounds.
 * Values that already fall inside a partition are kept; others are replaced by
 * a value drawn uniformly inside a randomly chosen partition, keeping the
 * value's JS type (Date, ISO string, number, bigint).
 */
export function fitPartitionKey(
  row: Record<string, unknown>,
  part: PartitioningDef,
  faker: Faker,
): void {
  if (part.hasDefault) return
  const value = row[part.column]
  if (part.strategy === 'list') {
    if (!part.values || part.values.length === 0) return
    if (value !== null && value !== undefined && part.values.includes(String(value))) return
    const pick = part.values[faker.number.int({ min: 0, max: part.values.length - 1 })]
    row[part.column] = typeof value === 'number' ? Number(pick) : pick
    return
  }
  const ranges = part.ranges ?? []
  if (ranges.length === 0) return
  const kind = keyKind(value, ranges)
  if (kind === null) return
  const v = value === null || value === undefined ? null : toNumber(value, kind)
  if (v !== null && ranges.some((r) => inRange(v, r, kind))) return
  const r = ranges[faker.number.int({ min: 0, max: ranges.length - 1 })]
  const lo = r.from !== null ? toNumber(r.from, kind) : null
  const hi = r.to !== null ? toNumber(r.to, kind) : null
  const span = kind === 'time' ? 365 * 86_400_000 : 1000
  const a = lo ?? (hi !== null ? hi - span : 0)
  const b = hi ?? a + span
  let picked = Math.floor(a + faker.number.float({ min: 0, max: 1 }) * (b - a))
  if (picked >= b) picked = b - 1
  row[part.column] = fromNumber(picked, kind, value)
}

type KeyKind = 'time' | 'int'

function keyKind(
  value: unknown,
  ranges: { from: string | null; to: string | null }[],
): KeyKind | null {
  if (value instanceof Date) return 'time'
  if (typeof value === 'number' || typeof value === 'bigint') return 'int'
  const sample = ranges.find((r) => r.from !== null)?.from ?? ranges.find((r) => r.to !== null)?.to
  if (sample === undefined || sample === null) return null
  if (/^-?\d+$/.test(sample)) return 'int'
  return Number.isNaN(parseTime(sample)) ? null : 'time'
}

/** Postgres renders timestamptz bounds as '2024-04-08 00:00:00+00'; make that ISO-8601. */
export function parseTime(s: string): number {
  let t = s.trim().replace(' ', 'T')
  t = t.replace(/([+-]\d\d)$/, '$1:00')
  return Date.parse(t)
}

function toNumber(v: unknown, kind: KeyKind): number {
  if (kind === 'time') {
    if (v instanceof Date) return v.getTime()
    return parseTime(String(v))
  }
  return Number(v)
}

function fromNumber(n: number, kind: KeyKind, original: unknown): unknown {
  if (kind === 'time') {
    const d = new Date(n)
    return typeof original === 'string' ? d.toISOString() : d
  }
  return typeof original === 'bigint' ? BigInt(n) : n
}

function inRange(v: number, r: { from: string | null; to: string | null }, kind: KeyKind): boolean {
  const lo = r.from !== null ? toNumber(r.from, kind) : -Infinity
  const hi = r.to !== null ? toNumber(r.to, kind) : Infinity
  return v >= lo && v < hi
}

/**
 * Parse pg_get_expr(relpartbound) output for one partition.
 *   "FOR VALUES FROM ('2024-04-08 00:00:00+00') TO ('2024-04-09 00:00:00+00')"
 *   "FOR VALUES FROM (MINVALUE) TO (100)"
 *   "FOR VALUES IN ('a', 'b')"
 *   "DEFAULT"
 * Only single-column keys are handled; anything else returns null.
 */
export function parsePartitionBound(
  bound: string,
):
  | { kind: 'range'; from: string | null; to: string | null }
  | { kind: 'list'; values: string[] }
  | { kind: 'default' }
  | null {
  const b = bound.trim()
  if (b === 'DEFAULT') return { kind: 'default' }
  const range = /^FOR VALUES FROM \((.*)\) TO \((.*)\)$/.exec(b)
  if (range) {
    const one = (s: string): string | null | undefined => {
      const parts = splitLiterals(s)
      if (parts.length !== 1) return undefined
      return parts[0] === 'MINVALUE' || parts[0] === 'MAXVALUE' ? null : parts[0]
    }
    const from = one(range[1])
    const to = one(range[2])
    if (from === undefined || to === undefined) return null
    return { kind: 'range', from, to }
  }
  const list = /^FOR VALUES IN \((.*)\)$/.exec(b)
  if (list) return { kind: 'list', values: splitLiterals(list[1]).filter((v) => v !== 'NULL') }
  return null
}

/** Split "'a', 'it''s', 5" into ["a", "it's", "5"]. */
function splitLiterals(s: string): string[] {
  const out: string[] = []
  let i = 0
  while (i < s.length) {
    while (s[i] === ' ' || s[i] === ',') i++
    if (i >= s.length) break
    if (s[i] === "'") {
      let j = i + 1
      let v = ''
      while (j < s.length) {
        if (s[j] === "'" && s[j + 1] === "'") {
          v += "'"
          j += 2
        } else if (s[j] === "'") {
          break
        } else {
          v += s[j++]
        }
      }
      out.push(v)
      i = j + 1
    } else {
      let j = i
      while (j < s.length && s[j] !== ',') j++
      out.push(s.slice(i, j).trim())
      i = j
    }
  }
  return out
}
