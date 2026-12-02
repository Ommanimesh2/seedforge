import type { Faker } from '@faker-js/faker'
import type { ColumnDef } from '../types/schema.js'
import { NormalizedType } from '../types/schema.js'
import type { ColumnStats } from './types.js'
import { absDistinct } from './profile.js'

/** Draws one non-NULL value for row i. NULLs are rolled by the caller from nullFrac. */
export type Sampler = (faker: Faker, i: number) => unknown

type Kind = 'int' | 'float' | 'time' | 'bool' | 'text' | 'json' | 'enum'

const INT = new Set<string>([
  NormalizedType.SMALLINT,
  NormalizedType.INTEGER,
  NormalizedType.BIGINT,
])
const FLOAT = new Set<string>([NormalizedType.REAL, NormalizedType.DOUBLE, NormalizedType.DECIMAL])
const TIME = new Set<string>([
  NormalizedType.DATE,
  NormalizedType.TIMESTAMP,
  NormalizedType.TIMESTAMPTZ,
])
const TEXT = new Set<string>([NormalizedType.TEXT, NormalizedType.VARCHAR, NormalizedType.CHAR])
const JSONT = new Set<string>([NormalizedType.JSON, NormalizedType.JSONB])

export function kindOf(column: ColumnDef): Kind | null {
  if (column.enumValues && column.enumValues.length > 0) return 'enum'
  if (INT.has(column.dataType)) return 'int'
  if (FLOAT.has(column.dataType)) return 'float'
  if (TIME.has(column.dataType)) return 'time'
  if (column.dataType === NormalizedType.BOOLEAN) return 'bool'
  if (TEXT.has(column.dataType)) return 'text'
  if (JSONT.has(column.dataType)) return 'json'
  return null
}

/**
 * Build a sampler that reproduces a column's statistics:
 *   most_common_vals/freqs -> those values at those frequencies
 *   histogram_bounds       -> the rest: a bucket uniformly, then a value inside it
 *   n_distinct             -> few distinct values: draw from a pool of that size
 *   avg_width              -> length of generated text (lognormal around the mean)
 *   correlation            -> |c| > 0.5: values follow row order (inverse CDF at i/n),
 *                             which approximates the physical order of the source table
 * Returns null when the statistics cannot drive this column type (Seedforge's
 * normal mapping is used instead).
 */
export function buildSampler(
  stats: ColumnStats,
  column: ColumnDef,
  rowCount: number,
): Sampler | null {
  const kind = kindOf(column)
  if (kind === null) return null
  const nonNull = Math.max(1e-9, 1 - (stats.nullFrac ?? 0))
  let mcv = stats.mcv ?? []
  let mcf = stats.mcf ?? []
  if (mcv.length !== mcf.length) {
    mcv = []
    mcf = []
  }
  const hist = stats.hist ?? []
  const distinct = absDistinct(stats.nDistinct, rowCount)

  if (kind === 'enum') {
    const allowed = new Set(column.enumValues!)
    const pairs = mcv.map((v, k) => [v, mcf[k]] as const).filter(([v]) => allowed.has(v))
    if (pairs.length === 0) return null
    return weighted(
      pairs.map(([v]) => v),
      pairs.map(([, f]) => f),
    )
  }
  if (kind === 'bool') {
    if (mcv.length === 0) return null
    const vals = mcv.map((v) => v === 't' || v === 'true')
    return weighted(vals, mcf)
  }
  if (kind === 'int' || kind === 'float' || kind === 'time') {
    return numericSampler(
      kind,
      column,
      mcv,
      mcf,
      hist,
      nonNull,
      distinct,
      rowCount,
      stats.correlation ?? 0,
    )
  }
  return textSampler(kind, column, mcv, mcf, hist, nonNull, distinct, rowCount, stats.avgWidth ?? 8)
}

function weighted<T>(values: T[], weights: number[]): Sampler {
  const total = weights.reduce((a, b) => a + b, 0)
  const cum: number[] = []
  let acc = 0
  for (const w of weights) cum.push((acc += w / total))
  return (faker) => values[search(cum, faker.number.float({ min: 0, max: 1 }))]
}

/** First index k with cum[k] >= u. */
function search(cum: number[], u: number): number {
  let lo = 0
  let hi = cum.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (cum[mid] >= u) hi = mid
    else lo = mid + 1
  }
  return lo
}

/** Postgres text forms of numbers, dates and timestamps -> number (ms for time). */
export function parseNumeric(v: string, kind: 'int' | 'float' | 'time'): number {
  if (kind !== 'time') return Number(v)
  let t = v.trim()
  if (/^\d{4}-\d\d-\d\d$/.test(t)) return Date.parse(`${t}T00:00:00Z`)
  t = t.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')
  if (!/[zZ]|[+-]\d\d:\d\d$/.test(t)) t += 'Z' // timestamp without time zone: read as UTC
  return Date.parse(t)
}

function numericSampler(
  kind: 'int' | 'float' | 'time',
  column: ColumnDef,
  mcvText: string[],
  mcf: number[],
  histText: string[],
  nonNull: number,
  distinct: number,
  rowCount: number,
  correlation: number,
): Sampler | null {
  let mcv = mcvText.map((v) => parseNumeric(v, kind))
  let freqs = mcf
  if (mcv.some((x) => !Number.isFinite(x))) {
    mcv = []
    freqs = []
  }
  const hist = histText.map((v) => parseNumeric(v, kind))
  const histOk = hist.length >= 2 && hist.every(Number.isFinite)
  if (mcv.length === 0 && !histOk) return null
  const mcvShare = Math.min(1, freqs.reduce((a, b) => a + b, 0) / nonNull)
  const restShare = histOk ? 1 - mcvShare : 0
  const scale = column.numericScale ?? 2

  const finish = (x: number): unknown => {
    if (kind === 'int') return Math.round(x)
    if (kind === 'time') return new Date(Math.round(x))
    if (column.dataType === NormalizedType.DECIMAL) return Number(x.toFixed(scale))
    return x
  }

  // inverse CDF over the mixture of point masses (MCVs) and histogram buckets
  type Seg = { at: number; to: number; mass: number }
  const segs: Seg[] = []
  const mcvTotal = freqs.reduce((a, b) => a + b, 0) || 1
  mcv.forEach((v, k) =>
    segs.push({ at: v, to: v, mass: (freqs[k] / mcvTotal) * (histOk ? mcvShare : 1) }),
  )
  if (histOk) {
    const nb = hist.length - 1
    for (let b = 0; b < nb; b++) segs.push({ at: hist[b], to: hist[b + 1], mass: restShare / nb })
  }
  segs.sort((a, b) => a.at - b.at)
  const cum: number[] = []
  let acc = 0
  for (const s of segs) cum.push((acc += s.mass))
  const inverse = (q: number): number => {
    const u = Math.min(acc, Math.max(0, q * acc))
    const k = search(cum, u)
    const s = segs[k]
    if (s.to === s.at) return s.at
    const start = cum[k] - s.mass
    return s.at + ((u - start) / s.mass) * (s.to - s.at)
  }

  const fromHist = (faker: Faker): number => {
    const b = faker.number.int({ min: 0, max: hist.length - 2 })
    return hist[b] + faker.number.float({ min: 0, max: 1 }) * (hist[b + 1] - hist[b])
  }
  const pickMcv = mcv.length > 0 ? weighted(mcv, freqs) : null

  if (Math.abs(correlation) > 0.5 && rowCount > 1) {
    return (faker, i) => {
      let q = (i + faker.number.float({ min: 0, max: 1 })) / rowCount
      if (correlation < 0) q = 1 - q
      return finish(inverse(Math.min(1, q)))
    }
  }

  const dRest = Math.max(1, distinct - mcv.length)
  const usePool = histOk && dRest < rowCount * 0.5
  let pool: number[] | null = null
  return (faker) => {
    if (pickMcv && (!histOk || faker.number.float({ min: 0, max: 1 }) < mcvShare)) {
      return finish(pickMcv(faker, 0) as number)
    }
    if (usePool) {
      if (pool === null) {
        pool = []
        const size = Math.min(dRest, 1_000_000)
        for (let k = 0; k < size; k++) pool.push(fromHist(faker))
      }
      return finish(pool[faker.number.int({ min: 0, max: pool.length - 1 })])
    }
    return finish(fromHist(faker))
  }
}

const corpora = new WeakMap<Faker, string>()
function corpus(faker: Faker): string {
  let c = corpora.get(faker)
  if (!c) {
    c = faker.lorem.words(40_000)
    corpora.set(faker, c)
  }
  return c
}

function lognormalLength(faker: Faker, mean: number): number {
  const sigma = 0.8
  const mu = Math.log(Math.max(1, mean)) - (sigma * sigma) / 2
  const u1 = Math.max(1e-12, faker.number.float({ min: 0, max: 1 }))
  const u2 = faker.number.float({ min: 0, max: 1 })
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
  return Math.max(1, Math.round(Math.exp(mu + sigma * z)))
}

function textSampler(
  kind: 'text' | 'json',
  column: ColumnDef,
  mcv: string[],
  mcf: number[],
  hist: string[],
  nonNull: number,
  distinct: number,
  rowCount: number,
  avgWidth: number,
): Sampler {
  const mcvShare = Math.min(1, mcf.reduce((a, b) => a + b, 0) / nonNull)
  const pickMcv = mcv.length > 0 ? weighted(mcv, mcf) : null
  const dRest = Math.max(1, distinct - mcv.length)
  // JSON: whole values only (made-up text would not parse); text: histogram values
  // stand in for the rest only when they cover all of its distinct values
  const useHist = hist.length >= 2 && (kind === 'json' || dRest <= hist.length)
  const maxLen = column.maxLength ?? 60_000
  // text width: avg_width counts the 1-4 byte length header
  const width = Math.max(1, avgWidth - 1)

  const makeText = (faker: Faker): string => {
    const c = corpus(faker)
    const len = Math.min(maxLen, lognormalLength(faker, width), c.length - 1)
    const start = faker.number.int({ min: 0, max: c.length - len - 1 })
    return c.slice(start, start + len).trim() || c.slice(0, len)
  }
  const usePool = !useHist && dRest < rowCount * 0.5
  let pool: string[] | null = null
  const rest = (faker: Faker): string => {
    if (useHist) return hist[faker.number.int({ min: 0, max: hist.length - 1 })]
    if (kind === 'json') return '{}'
    if (usePool) {
      if (pool === null) {
        pool = []
        const size = Math.min(dRest, 200_000)
        for (let k = 0; k < size; k++) pool.push(makeText(faker))
      }
      return pool[faker.number.int({ min: 0, max: pool.length - 1 })]
    }
    return makeText(faker)
  }
  const finish = (s: string): unknown => {
    if (kind === 'json') {
      try {
        return JSON.parse(s)
      } catch {
        return {}
      }
    }
    return s.length > maxLen ? s.slice(0, maxLen) : s
  }
  return (faker) => {
    if (pickMcv && (mcvShare >= 1 || faker.number.float({ min: 0, max: 1 }) < mcvShare)) {
      return finish(pickMcv(faker, 0) as string)
    }
    return finish(rest(faker))
  }
}

/**
 * Unique integer keys shaped like the source: row i gets the value at quantile
 * (i + 0.5) / n of the key's histogram, forced strictly increasing. Foreign keys
 * drawn from child statistics then land on real-looking ids (a key column numbered
 * 1..n would make every child value above n snap to the last parent).
 * Returns null when the histogram's range is too narrow for n distinct values.
 */
export function buildKeySampler(
  stats: ColumnStats,
  rowCount: number,
  floor: number,
): ((i: number) => number) | null {
  const hist = (stats.hist ?? []).map(Number)
  if (hist.length < 2 || !hist.every(Number.isFinite)) return null
  const lo = Math.max(hist[0], floor + 1)
  const hi = hist[hist.length - 1]
  if (hi - lo + 1 < rowCount) return null
  const nb = hist.length - 1
  let prev = floor
  let lastI = -1
  return (i: number) => {
    if (i <= lastI) prev = floor // a new pass (e.g. regenerated table): start again
    lastI = i
    const q = ((i + 0.5) / rowCount) * nb
    const b = Math.min(nb - 1, Math.floor(q))
    const v = Math.floor(hist[b] + (q - b) * (hist[b + 1] - hist[b]))
    // stay strictly increasing and leave room for the rows still to come
    const next = Math.min(Math.max(v, prev + 1, lo), hi - (rowCount - 1 - i))
    prev = Math.max(next, prev + 1)
    return prev
  }
}

/**
 * For a single-column numeric foreign key: draw a target from the child column's
 * own statistics, then snap to the nearest existing parent key. The skew of the
 * child column (e.g. a few users owning most posts) survives; every value is valid.
 */
export function snapToParent(sorted: Float64Array, target: number): number {
  let lo = 0
  let hi = sorted.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid] < target) lo = mid + 1
    else hi = mid
  }
  if (lo > 0 && Math.abs(sorted[lo - 1] - target) <= Math.abs(sorted[lo] - target)) return lo - 1
  return lo
}
