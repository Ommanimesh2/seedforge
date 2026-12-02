/**
 * A statistics profile: what Postgres' planner knows about each column
 * (pg_class.reltuples and pg_stats), saved as JSON. Seedforge can generate data
 * shaped like the source database from this alone, without reading any rows.
 */
export interface ColumnStats {
  /** Share of NULLs, 0..1 */
  nullFrac?: number | null
  /** > 0: number of distinct values; < 0: minus the distinct share of rows (pg_stats convention) */
  nDistinct?: number | null
  /** Average stored width in bytes */
  avgWidth?: number | null
  /** Correlation between value order and physical row order, -1..1 */
  correlation?: number | null
  /** Most common values (as text) and their frequencies (share of all rows) */
  mcv?: string[] | null
  mcf?: number[] | null
  /** Equal-depth histogram bounds of the remaining values (as text) */
  hist?: string[] | null
}

export interface TableProfile {
  rowCount: number
  columns: Record<string, ColumnStats>
}

export interface Profile {
  version: 1
  /** Postgres server version the profile was taken from, if known */
  source?: string
  /** True when text values were stripped by `--sanitize` */
  sanitized?: boolean
  /** Key: table name, bare ("users") or qualified ("public.users") */
  tables: Record<string, TableProfile>
}
