import type { TableConfig, ColumnOverride } from '../config/types.js'
import type { GenerationConfig } from './types.js'
import { buildCardinalityFromConfig } from './cardinality.js'

/**
 * The per-table parts of a .seedforge.yml that change generation:
 * row counts, column overrides, and FK relationship cardinality.
 */
export type GenerationOverrides = Pick<
  Partial<GenerationConfig>,
  | 'tableRowCounts'
  | 'tableColumnOverrides'
  | 'tableCardinalityConfigs'
  | 'generatorPlugins'
  | 'profile'
>

/**
 * Build GenerationOverrides from the merged config's `tables` section.
 *
 * Row counts and column overrides are keyed by the table name as written in the
 * config; lookups fall back from "schema.table" to "table" (see lookupByTable),
 * so bare names work on every database.
 */
export function buildGenerationOverrides(
  tables: Record<string, TableConfig>,
  schemaName: string,
): GenerationOverrides {
  const tableRowCounts = new Map<string, number>()
  const tableColumnOverrides = new Map<string, Map<string, ColumnOverride>>()

  for (const [tableName, tc] of Object.entries(tables)) {
    if (tc.count !== undefined) {
      tableRowCounts.set(tableName, tc.count)
    }
    if (tc.columns && Object.keys(tc.columns).length > 0) {
      tableColumnOverrides.set(tableName, new Map(Object.entries(tc.columns)))
    }
  }

  const cardinality = buildCardinalityFromConfig(tables, schemaName)

  return {
    ...(tableRowCounts.size > 0 && { tableRowCounts }),
    ...(tableColumnOverrides.size > 0 && { tableColumnOverrides }),
    ...(cardinality.size > 0 && { tableCardinalityConfigs: cardinality }),
  }
}
