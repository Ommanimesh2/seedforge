import type { Faker } from '@faker-js/faker'
import type { JsonNode, JsonShape, JsonType, StringFormat } from './types.js'
import { makeText } from './text.js'

/**
 * JSON structure statistics. pg_stats keeps only whole json/jsonb values (and
 * none over 1 kB), so data built from it repeats a few documents. What matters
 * for jsonb behaviour (GIN index size and build time, TOAST, containment
 * selectivity) is the paths, how many values each document has, and how many
 * distinct values each path takes. This summarises those from a sample of
 * documents, and builds documents back from the summary.
 *
 * Positions: the root, each object member (by key), and the items of each array
 * (all items share one position). Objects keyed by data instead of schema (many
 * distinct keys, most of them rare) are recorded as maps without their keys.
 */

const SEP = '\u0001'
const MAX_DEPTH = 12
/** More distinct keys than this at one position: a map, whatever their frequency */
const MAP_KEYS = 100
/** Distinct values remembered per position (beyond this, new values are not counted) */
const MAX_TRACKED = 100_000
/** Values longer than this are counted by hash and never stored as common values */
const MAX_STORED_LEN = 64

export interface SummarizeOptions {
  /** Non-NULL rows in the whole table, to scale distinct counts from the sample */
  totalDocs: number
  /** Keep common string values only at positions with at most this many distinct values */
  sanitize?: boolean
  maxEnumDistinct?: number
}

interface Acc {
  n: number
  types: Partial<Record<JsonType, number>>
  keys?: Map<string, Acc>
  mapCount?: number
  mapKeyLen?: number
  mapKeys?: Map<string, number>
  mapValue?: Acc
  lenSum?: number
  lenMax?: number
  items?: Acc
  strLen?: number
  strVals?: Map<string, number>
  formats?: Partial<Record<StringFormat | 'none', number>>
  min?: number
  max?: number
  numVals?: Map<number, number>
  trues?: number
}

const FORMATS: [StringFormat, RegExp][] = [
  ['date-time', /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)?$/],
  ['date', /^\d{4}-\d\d-\d\d$/],
  ['uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i],
  ['uri', /^https?:\/\/\S+$/],
  ['email', /^[^@\s]+@[^@\s]+\.[^@\s]+$/],
  ['hex', /^[0-9a-f]{7,}$/],
]

function typeOf(v: unknown): JsonType {
  if (v === null || v === undefined) return 'null'
  if (Array.isArray(v)) return 'array'
  switch (typeof v) {
    case 'string':
      return 'string'
    case 'boolean':
      return 'boolean'
    case 'number':
      return Number.isInteger(v) ? 'integer' : 'number'
    default:
      return 'object'
  }
}

/** 32-bit FNV-1a, to count long strings without keeping them. */
function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `\u0000${(h >>> 0).toString(36)}:${s.length}`
}

function bump<K>(m: Map<K, number>, k: K): void {
  const c = m.get(k)
  if (c !== undefined) m.set(k, c + 1)
  else if (m.size < MAX_TRACKED) m.set(k, 1)
}

function newAcc(): Acc {
  return { n: 0, types: {} }
}

/**
 * Distinct values in the whole table from a sample, with the Haas-Stokes
 * estimator ANALYZE uses: n*d / (n - f1 + f1*n/N), where n values were sampled
 * out of N, d of them distinct, f1 of those seen once.
 */
export function estimateDistinct(counts: Map<unknown, number>, n: number, N: number): number {
  const d = counts.size
  if (n === 0 || d === 0) return 0
  let f1 = 0
  for (const c of counts.values()) if (c === 1) f1++
  if (f1 === d) return Math.max(d, Math.round(N)) // every value seen once: unique
  const est = (n * d) / (n - f1 + (f1 * n) / Math.max(n, N))
  return Math.round(Math.min(Math.max(N, d), Math.max(d, est)))
}

/** Summarise the structure of a sample of documents. */
export function summarizeJson(docs: unknown[], options: SummarizeOptions): JsonShape {
  // pass 1: which object positions are maps (keyed by data)
  const keyStats = new Map<string, { objects: number; keys: Map<string, number> }>()
  const isMapOnline = (path: string) => (keyStats.get(path)?.keys.size ?? 0) > MAP_KEYS
  const scan = (v: unknown, path: string, depth: number): void => {
    if (depth > MAX_DEPTH || v === null || typeof v !== 'object') return
    if (Array.isArray(v)) {
      for (const x of v) scan(x, path + SEP + '[]', depth + 1)
      return
    }
    let ks = keyStats.get(path)
    if (!ks) keyStats.set(path, (ks = { objects: 0, keys: new Map() }))
    ks.objects++
    for (const k of Object.keys(v)) if (ks.keys.size <= MAP_KEYS || ks.keys.has(k)) bump(ks.keys, k)
    const asMap = isMapOnline(path)
    for (const [k, x] of Object.entries(v)) scan(x, path + SEP + (asMap ? '*' : k), depth + 1)
  }
  for (const d of docs) scan(d, '', 0)
  const maps = new Set<string>()
  for (const [path, ks] of keyStats) {
    const rare = [...ks.keys.values()].filter((c) => c <= Math.max(1, 0.02 * ks.objects)).length
    if (ks.keys.size > MAP_KEYS || (ks.keys.size > 20 && rare >= ks.keys.size / 2)) maps.add(path)
  }

  // pass 2: statistics per position
  const walk = (v: unknown, acc: Acc, path: string, depth: number): void => {
    const t = typeOf(v)
    acc.n++
    acc.types[t] = (acc.types[t] ?? 0) + 1
    if (t === 'object') {
      if (depth >= MAX_DEPTH) return
      const entries = Object.entries(v as Record<string, unknown>)
      if (maps.has(path)) {
        acc.mapCount = (acc.mapCount ?? 0) + entries.length
        acc.mapKeys ??= new Map()
        acc.mapValue ??= newAcc()
        for (const [k, x] of entries) {
          acc.mapKeyLen = (acc.mapKeyLen ?? 0) + k.length
          bump(acc.mapKeys, k.length <= MAX_STORED_LEN ? k : hash(k))
          walk(x, acc.mapValue, path + SEP + '*', depth + 1)
        }
      } else {
        acc.keys ??= new Map()
        for (const [k, x] of entries) {
          let child = acc.keys.get(k)
          if (!child) acc.keys.set(k, (child = newAcc()))
          walk(x, child, path + SEP + k, depth + 1)
        }
      }
    } else if (t === 'array') {
      const a = v as unknown[]
      acc.lenSum = (acc.lenSum ?? 0) + a.length
      acc.lenMax = Math.max(acc.lenMax ?? 0, a.length)
      if (depth >= MAX_DEPTH) return
      acc.items ??= newAcc()
      for (const x of a) walk(x, acc.items, path + SEP + '[]', depth + 1)
    } else if (t === 'string') {
      const s = v as string
      acc.strLen = (acc.strLen ?? 0) + s.length
      acc.strVals ??= new Map()
      bump(acc.strVals, s.length <= MAX_STORED_LEN ? s : hash(s))
      acc.formats ??= {}
      const f = FORMATS.find(([, re]) => re.test(s))?.[0] ?? 'none'
      acc.formats[f] = (acc.formats[f] ?? 0) + 1
    } else if (t === 'integer' || t === 'number') {
      const x = v as number
      acc.min = Math.min(acc.min ?? x, x)
      acc.max = Math.max(acc.max ?? x, x)
      acc.numVals ??= new Map()
      bump(acc.numVals, x)
    } else if (t === 'boolean') {
      if (v === true) acc.trues = (acc.trues ?? 0) + 1
    }
  }
  const root = newAcc()
  for (const d of docs) walk(d, root, '', 0)

  const scale = docs.length > 0 ? Math.max(1, options.totalDocs / docs.length) : 1
  const maxEnum = options.maxEnumDistinct ?? 50

  const topOf = <K>(
    counts: Map<K, number>,
    n: number,
    distinct: number,
    keepAny: boolean,
  ): [K, number][] | undefined => {
    const all = [...counts.entries()].filter(
      ([k]) => typeof k !== 'string' || !k.startsWith('\u0000'),
    )
    all.sort((a, b) => b[1] - a[1])
    let top: [K, number][]
    if (distinct <= maxEnum)
      top = all // enum-like: every value
    else if (keepAny) top = all.filter(([, c]) => c >= Math.max(3, 0.01 * n)).slice(0, 10)
    else return undefined
    return top.length > 0 ? top.map(([k, c]) => [k, round(c / n)]) : undefined
  }

  const finish = (a: Acc): JsonNode => {
    const node: JsonNode = { n: a.n, types: {} }
    for (const [t, c] of Object.entries(a.types)) node.types[t as JsonType] = round(c / a.n)
    const objects = a.types.object ?? 0
    if (a.keys && a.keys.size > 0) {
      node.keys = {}
      for (const [k, child] of a.keys) node.keys[k] = finish(child)
    }
    if (a.mapKeys && a.mapValue && objects > 0) {
      node.map = {
        size: round((a.mapCount ?? 0) / objects),
        keyLen: round((a.mapKeyLen ?? 0) / Math.max(1, a.mapCount ?? 0)),
        keyDistinct: estimateDistinct(a.mapKeys, a.mapCount ?? 0, (a.mapCount ?? 0) * scale),
        value: finish(a.mapValue),
      }
    }
    const arrays = a.types.array ?? 0
    if (arrays > 0) {
      node.len = { mean: round((a.lenSum ?? 0) / arrays), max: a.lenMax ?? 0 }
      if (a.items && a.items.n > 0) node.items = finish(a.items)
    }
    const strings = a.types.string ?? 0
    if (strings > 0 && a.strVals) {
      const distinct = estimateDistinct(a.strVals, strings, strings * scale)
      const fmt = Object.entries(a.formats ?? {}).find(
        ([f, c]) => f !== 'none' && c >= 0.9 * strings,
      )?.[0] as StringFormat | undefined
      const top = topOf(a.strVals, strings, distinct, !options.sanitize)
      node.str = {
        len: round((a.strLen ?? 0) / strings),
        distinct,
        ...(fmt && { format: fmt }),
        ...(top && { top }),
      }
    }
    const nums = (a.types.integer ?? 0) + (a.types.number ?? 0)
    if (nums > 0 && a.numVals) {
      const distinct = estimateDistinct(a.numVals, nums, nums * scale)
      const top = topOf(a.numVals, nums, distinct, true)
      node.num = { min: a.min ?? 0, max: a.max ?? 0, distinct, ...(top && { top }) }
    }
    const bools = a.types.boolean ?? 0
    if (bools > 0) node.trueShare = round((a.trues ?? 0) / bools)
    return node
  }
  return { sampled: docs.length, root: finish(root) }
}

function round(x: number): number {
  return Math.round(x * 1e4) / 1e4
}

/** Loose check that a value read from a profile file is a JsonShape. */
export function isJsonShape(v: unknown): v is JsonShape {
  const s = v as JsonShape
  return (
    !!s &&
    typeof s === 'object' &&
    typeof s.sampled === 'number' &&
    !!s.root &&
    typeof s.root === 'object' &&
    typeof s.root.types === 'object'
  )
}

// ─── generation ──────────────────────────────────────────────────────────────

type Gen = (faker: Faker) => unknown

const u01 = (faker: Faker) => faker.number.float({ min: 0, max: 1 })

function pickWeighted<T>(items: [T, number][]): (faker: Faker) => T {
  const total = items.reduce((a, [, w]) => a + w, 0)
  const cum: number[] = []
  let acc = 0
  for (const [, w] of items) cum.push((acc += w / total))
  return (faker) => {
    const u = u01(faker)
    let lo = 0
    let hi = cum.length - 1
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (cum[mid] >= u) hi = mid
      else lo = mid + 1
    }
    return items[lo][0]
  }
}

/**
 * Counts (0 allowed) from a geometric distribution capped at `max`, with its
 * ratio chosen so the capped mean is `mean`: E[min(K, max)] = q(1 - q^max)/(1 - q).
 */
function counter(mean: number, max: number): (faker: Faker) => number {
  if (mean <= 0 || max <= 0) return () => 0
  if (mean >= max) return () => max
  const cappedMean = (q: number) => (q * (1 - q ** max)) / (1 - q)
  let lo = 0
  let hi = 1 - 1e-9
  for (let k = 0; k < 60; k++) {
    const mid = (lo + hi) / 2
    if (cappedMean(mid) < mean) lo = mid
    else hi = mid
  }
  const logQ = Math.log(lo)
  return (faker) => {
    const k = Math.floor(Math.log(Math.max(1e-12, u01(faker))) / logQ)
    return Math.min(max, k)
  }
}

function freshString(faker: Faker, len: number, format?: StringFormat): string {
  switch (format) {
    case 'date-time':
      return faker.date.recent({ days: 365 * 3 }).toISOString()
    case 'date':
      return faker.date
        .recent({ days: 365 * 3 })
        .toISOString()
        .slice(0, 10)
    case 'uuid':
      return faker.string.uuid()
    case 'email':
      return faker.internet.email().toLowerCase()
    case 'hex':
      return faker.string.hexadecimal({
        length: Math.max(7, Math.round(len)),
        casing: 'lower',
        prefix: '',
      })
    case 'uri': {
      const path = faker.string.alphanumeric(Math.max(1, Math.round(len) - 20)).toLowerCase()
      return `https://example.com/${path}`
    }
    default:
      return makeText(faker, len)
  }
}

/**
 * A value source with a known number of distinct values: the common values at
 * their shares, the rest either fresh each time or drawn from a fixed pool when
 * values repeat (fewer distinct values than occurrences).
 */
function valueSource<T>(
  top: [T, number][] | undefined,
  distinct: number,
  occurrences: number,
  fresh: (faker: Faker) => T,
): (faker: Faker) => T {
  const topShare = Math.min(
    1,
    (top ?? []).reduce((a, [, s]) => a + s, 0),
  )
  const pickTop = top && top.length > 0 ? pickWeighted(top) : null
  const dRest = Math.max(1, distinct - (top?.length ?? 0))
  const restOcc = occurrences * (1 - topShare)
  const usePool = dRest < restOcc * 0.5
  let pool: T[] | null = null
  return (faker) => {
    if (pickTop && (topShare >= 0.9999 || u01(faker) < topShare)) return pickTop(faker)
    if (!usePool) return fresh(faker)
    if (pool === null) {
      pool = []
      const size = Math.min(dRest, 200_000)
      for (let k = 0; k < size; k++) pool.push(fresh(faker))
    }
    return pool[faker.number.int({ min: 0, max: pool.length - 1 })]
  }
}

/**
 * Build documents with the summarised structure. Positions are filled
 * independently: each member appears at its recorded rate, each value follows
 * its position's type mix, length and distinct count. Dependence between
 * positions (e.g. payload shape varying with an event type) is not kept.
 */
export function buildJsonSampler(
  shape: JsonShape,
  totalDocs: number,
): (faker: Faker, i: number) => unknown {
  const scale = Math.max(1, totalDocs) / Math.max(1, shape.sampled)

  const compile = (node: JsonNode): Gen => {
    const types = Object.entries(node.types).filter(([, s]) => (s ?? 0) > 0) as [JsonType, number][]
    if (types.length === 0) return () => null
    const pickType = pickWeighted(types)
    const occ = (t: JsonType | JsonType[]) =>
      node.n * scale * [t].flat().reduce((a, x) => a + (node.types[x] ?? 0), 0)

    let objectGen: Gen = () => ({})
    if (node.map) {
      const m = node.map
      const keySrc = valueSource(undefined, m.keyDistinct, m.size * occ('object'), (f) =>
        makeText(f, m.keyLen).replace(/\s+/g, '_'),
      )
      const valueGen = compile(m.value)
      const size = counter(m.size, Math.max(1, Math.ceil(m.size * 20)))
      objectGen = (faker) => {
        const o: Record<string, unknown> = {}
        const k = size(faker)
        for (let j = 0; j < k; j++) o[keySrc(faker)] = valueGen(faker)
        return o
      }
    } else if (node.keys) {
      const objects = Math.max(1e-9, node.n * (node.types.object ?? 0))
      const members = Object.entries(node.keys).map(
        ([k, child]) => [k, Math.min(1, child.n / objects), compile(child)] as const,
      )
      objectGen = (faker) => {
        const o: Record<string, unknown> = {}
        for (const [k, p, gen] of members) if (p >= 1 || u01(faker) < p) o[k] = gen(faker)
        return o
      }
    }

    let arrayGen: Gen = () => []
    if (node.len) {
      const length = counter(node.len.mean, node.len.max)
      const items = node.items ? compile(node.items) : () => null
      arrayGen = (faker) => {
        const k = length(faker)
        const a: unknown[] = []
        for (let j = 0; j < k; j++) a.push(items(faker))
        return a
      }
    }

    let stringGen: Gen = () => ''
    if (node.str) {
      const s = node.str
      stringGen = valueSource(s.top, s.distinct, occ('string'), (f) =>
        freshString(f, s.len, s.format),
      )
    }

    let intGen: Gen = () => 0
    let numGen: Gen = () => 0
    if (node.num) {
      const { min, max, distinct, top } = node.num
      // ids and counts span orders of magnitude: draw those on a log scale
      const logScale = min >= 0 && max > 1000 * Math.max(1, min)
      const draw = (f: Faker) =>
        logScale
          ? Math.exp(Math.log(min + 1) + u01(f) * (Math.log(max + 1) - Math.log(min + 1))) - 1
          : min + u01(f) * (max - min)
      const occN = occ(['integer', 'number'])
      if (distinct >= 0.9 * occN) {
        // unique-like integers (ids): random draws in the sampled range would
        // collide; count up from min instead, spreading the table's values over it
        const step = Math.max(1, Math.floor((max - min) / Math.max(1, occN)))
        let next = min
        intGen = () => {
          const v = next
          next += step
          return v
        }
      } else {
        intGen = valueSource(top, distinct, occN, (f) => Math.round(draw(f)))
      }
      numGen = valueSource(top, distinct, occN, (f) => Number(draw(f).toPrecision(8)))
    }
    const trueShare = node.trueShare ?? 0.5

    return (faker) => {
      switch (pickType(faker)) {
        case 'object':
          return objectGen(faker)
        case 'array':
          return arrayGen(faker)
        case 'string':
          return stringGen(faker)
        case 'integer':
          return intGen(faker)
        case 'number':
          return numGen(faker)
        case 'boolean':
          return u01(faker) < trueShare
        default:
          return null
      }
    }
  }

  // compiled lazily per faker-independent shape; generators hold their own pools
  const root = compile(shape.root)
  return (faker) => root(faker)
}
