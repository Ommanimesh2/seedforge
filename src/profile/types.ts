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
  /**
   * json/jsonb only: structure of the documents, summarised from a sample of rows
   * (pg_stats has no structure statistics, only whole values under 1 kB)
   */
  json?: JsonShape | null
}

export type JsonType = 'object' | 'array' | 'string' | 'integer' | 'number' | 'boolean' | 'null'

/** Recognised string formats; generated strings keep the format. */
export type StringFormat = 'date-time' | 'date' | 'uuid' | 'uri' | 'email' | 'hex'

/** One position in the documents (the root, an object member, or the items of an array). */
export interface JsonNode {
  /** Values seen at this position in the sample */
  n: number
  /** Share of those values by type, 0..1 */
  types: Partial<Record<JsonType, number>>
  /** Objects: members by key. A member is present in member.n / (n * types.object) of objects. */
  keys?: Record<string, JsonNode>
  /**
   * Objects keyed by data rather than by schema (many distinct, mostly rare keys):
   * mean member count, mean key length, estimated distinct keys, one merged value position.
   */
  map?: { size: number; keyLen: number; keyDistinct: number; value: JsonNode }
  /** Arrays: mean and largest length; items share one position */
  len?: { mean: number; max: number }
  items?: JsonNode
  /** Strings: mean length, estimated distinct values in the whole table, format, common values */
  str?: { len: number; distinct: number; format?: StringFormat; top?: [string, number][] }
  /** Numbers (integer and number): range, estimated distinct values, common values */
  num?: { min: number; max: number; distinct: number; top?: [number, number][] }
  /** Booleans: share that are true */
  trueShare?: number
}

export interface JsonShape {
  /** Non-NULL documents sampled */
  sampled: number
  root: JsonNode
}

export interface TableProfile {
  rowCount: number
  columns: Record<string, ColumnStats>
}

export interface Profile {
  version: 1
  /** Postgres server version the profile was taken from, if known */
  source?: string
  /** True when text values were stripped by `--sanitize` (JSON string values too) */
  sanitized?: boolean
  /** Key: table name, bare ("users") or qualified ("public.users") */
  tables: Record<string, TableProfile>
}
