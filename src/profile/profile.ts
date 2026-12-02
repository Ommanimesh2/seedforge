import { readFileSync } from 'node:fs'
import type pg from 'pg'
import type { ColumnStats, Profile, TableProfile } from './types.js'

/**
 * Read a profile file. Accepts Seedforge's own format and the raw snake_case
 * shape a plain pg_stats query produces (reltuples, null_frac, n_distinct, ...).
 */
export function loadProfile(path: string): Profile {
  return normalizeProfile(JSON.parse(readFileSync(path, 'utf8')))
}

export function normalizeProfile(raw: unknown): Profile {
  const r = raw as { tables?: Record<string, Record<string, unknown>> } & Record<string, unknown>
  if (!r || typeof r !== 'object' || !r.tables || typeof r.tables !== 'object') {
    throw new Error('Not a statistics profile: expected an object with a "tables" key')
  }
  const tables: Record<string, TableProfile> = {}
  for (const [name, t] of Object.entries(r.tables)) {
    const rowCount = Number(t.rowCount ?? t.reltuples ?? 0)
    const columns: Record<string, ColumnStats> = {}
    for (const [col, s] of Object.entries(
      (t.columns ?? {}) as Record<string, Record<string, unknown>>,
    )) {
      columns[col] = {
        nullFrac: num(s.nullFrac ?? s.null_frac),
        nDistinct: num(s.nDistinct ?? s.n_distinct),
        avgWidth: num(s.avgWidth ?? s.avg_width),
        correlation: num(s.correlation),
        mcv: strs(s.mcv),
        mcf: nums(s.mcf),
        hist: strs(s.hist),
      }
    }
    tables[name] = { rowCount: Math.max(0, Math.round(rowCount)), columns }
  }
  return {
    version: 1,
    ...(typeof r.source === 'string' && { source: r.source }),
    ...(r.sanitized === true && { sanitized: true }),
    tables,
  }
}

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
function nums(v: unknown): number[] | null {
  return Array.isArray(v) ? v.map(Number) : null
}
function strs(v: unknown): string[] | null {
  return Array.isArray(v) ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))) : null
}

/** The profile entry for a table, by qualified name or bare name. */
export function profileFor(
  profile: Profile | undefined,
  qualifiedName: string,
): TableProfile | undefined {
  if (!profile) return undefined
  const exact = profile.tables[qualifiedName]
  if (exact) return exact
  const dot = qualifiedName.lastIndexOf('.')
  return dot >= 0 ? profile.tables[qualifiedName.slice(dot + 1)] : undefined
}

interface StatsRow {
  table_name: string
  partitioned: boolean
  row_count: string | null
  column_name: string
  type_category: string
  null_frac: number | null
  n_distinct: number | null
  avg_width: number | null
  correlation: number | null
  mcv: string[] | null
  mcf: number[] | null
  hist: string[] | null
}

export interface ExtractOptions {
  /**
   * Strip values that can identify people before the profile leaves the database:
   * for string and JSON columns, histograms are dropped and most-common values
   * are kept only for low-cardinality (enum-like) columns. Lengths, NULL rates and
   * distinct counts stay. Numeric and date statistics are kept.
   */
  sanitize?: boolean
  /** Most-common values are kept on sanitised text columns with at most this many distinct values (default 50) */
  maxEnumDistinct?: number
}

/**
 * Take a statistics profile from a live Postgres database. Reads only catalog
 * statistics (pg_class, pg_stats); run ANALYZE first so they are current.
 * Partitioned tables use their inherited statistics and the sum of their
 * partitions' row counts; partitions themselves are not listed.
 */
export async function extractProfile(
  client: pg.Client,
  schema: string,
  options: ExtractOptions = {},
): Promise<Profile> {
  const res = await client.query<StatsRow>(
    `SELECT c.relname AS table_name,
            c.relkind = 'p' AS partitioned,
            CASE WHEN c.relkind = 'p'
                 THEN (SELECT sum(GREATEST(p.reltuples, 0))::bigint FROM pg_inherits i JOIN pg_class p ON p.oid = i.inhrelid WHERE i.inhparent = c.oid)
                 ELSE GREATEST(c.reltuples, 0)::bigint END AS row_count,
            a.attname AS column_name,
            t.typcategory AS type_category,
            s.null_frac, s.n_distinct, s.avg_width, s.correlation,
            (s.most_common_vals::text)::text[] AS mcv,
            s.most_common_freqs::float8[] AS mcf,
            (s.histogram_bounds::text)::text[] AS hist
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
     JOIN pg_type t ON t.oid = a.atttypid
     LEFT JOIN pg_stats s ON s.schemaname = n.nspname AND s.tablename = c.relname AND s.attname = a.attname
                         AND s.inherited = (c.relkind = 'p')
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') AND NOT c.relispartition
     ORDER BY c.relname, a.attnum`,
    [schema],
  )
  const ver = await client.query<{ server_version: string }>('SHOW server_version')
  const maxEnum = options.maxEnumDistinct ?? 50
  const tables: Record<string, TableProfile> = {}
  for (const r of res.rows) {
    const t = (tables[r.table_name] ??= { rowCount: Number(r.row_count ?? 0), columns: {} })
    const stats: ColumnStats = {
      nullFrac: r.null_frac,
      nDistinct: r.n_distinct,
      avgWidth: r.avg_width,
      correlation: r.correlation,
      mcv: r.mcv,
      mcf: r.mcf,
      hist: r.hist,
    }
    // typcategory S = string types; U = user-defined (json/jsonb are 'U')
    const textual = r.type_category === 'S' || r.type_category === 'U'
    if (options.sanitize && textual) {
      const distinct = absDistinct(r.n_distinct, t.rowCount)
      stats.hist = null
      if (distinct > maxEnum) {
        stats.mcv = null
        stats.mcf = null
      }
    }
    t.columns[r.column_name] = stats
  }
  return {
    version: 1,
    source: `PostgreSQL ${ver.rows[0]?.server_version ?? ''}`.trim(),
    ...(options.sanitize && { sanitized: true }),
    tables,
  }
}

/** pg_stats n_distinct as an absolute count. */
export function absDistinct(nDistinct: number | null | undefined, rowCount: number): number {
  const nd = nDistinct ?? 0
  return nd < 0 ? Math.round(-nd * rowCount) : Math.round(nd)
}
