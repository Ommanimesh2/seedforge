import type pg from 'pg'
import type { PartitioningDef } from '../../types/index.js'
import { parsePartitionBound } from '../../generate/partition-fit.js'

interface PartitionRow {
  table_name: string
  strategy: string
  key_column: string | null
  bound: string | null
}

/**
 * Partition keys and bounds of the partitioned tables in a schema.
 * Only single-column RANGE and LIST keys are returned (HASH accepts any value).
 */
export async function queryPartitioning(
  client: pg.Client,
  schema: string,
): Promise<Map<string, PartitioningDef>> {
  const result = await client.query<PartitionRow>(
    `SELECT p.relname AS table_name,
            pt.partstrat AS strategy,
            a.attname AS key_column,
            pg_get_expr(c.relpartbound, c.oid) AS bound
     FROM pg_partitioned_table pt
     JOIN pg_class p ON p.oid = pt.partrelid
     JOIN pg_namespace n ON n.oid = p.relnamespace
     LEFT JOIN pg_attribute a ON a.attrelid = p.oid AND a.attnum = pt.partattrs[0]
     LEFT JOIN pg_inherits i ON i.inhparent = p.oid
     LEFT JOIN pg_class c ON c.oid = i.inhrelid
     WHERE n.nspname = $1 AND pt.partnatts = 1 AND pt.partstrat IN ('r', 'l')
     ORDER BY p.relname`,
    [schema],
  )
  const out = new Map<string, PartitioningDef>()
  const unusable = new Set<string>()
  for (const row of result.rows) {
    if (!row.key_column) continue // expression key: not handled
    let def = out.get(row.table_name)
    if (!def) {
      def = {
        column: row.key_column,
        strategy: row.strategy === 'r' ? 'range' : 'list',
        ranges: [],
        values: [],
        hasDefault: false,
      }
      out.set(row.table_name, def)
    }
    if (row.bound === null) continue // partitioned table with no partitions yet
    const parsed = parsePartitionBound(row.bound)
    if (parsed === null) {
      unusable.add(row.table_name)
    } else if (parsed.kind === 'default') {
      def.hasDefault = true
    } else if (parsed.kind === 'range') {
      def.ranges!.push({ from: parsed.from, to: parsed.to })
    } else {
      def.values!.push(...parsed.values)
    }
  }
  for (const t of unusable) out.delete(t)
  return out
}
