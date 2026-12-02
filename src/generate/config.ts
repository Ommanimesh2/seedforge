import type { GenerationConfig } from './types.js'

/**
 * Creates a GenerationConfig with defaults, merging any provided overrides.
 */
export function createGenerationConfig(overrides?: Partial<GenerationConfig>): GenerationConfig {
  const config: GenerationConfig = {
    globalRowCount: 50,
    tableRowCounts: new Map<string, number>(),
    nullableRate: 0.1,
    seed: undefined,
  }

  if (overrides) {
    if (overrides.globalRowCount !== undefined) {
      config.globalRowCount = overrides.globalRowCount
    }
    if (overrides.tableRowCounts !== undefined) {
      // Merge: copy overrides into the new map
      for (const [key, value] of overrides.tableRowCounts) {
        config.tableRowCounts.set(key, value)
      }
    }
    if (overrides.nullableRate !== undefined) {
      config.nullableRate = overrides.nullableRate
    }
    if (overrides.seed !== undefined) {
      config.seed = overrides.seed
    }
    if (overrides.tableCardinalityConfigs !== undefined) {
      config.tableCardinalityConfigs = new Map(overrides.tableCardinalityConfigs)
    }
    if (overrides.aiTextPool !== undefined) {
      config.aiTextPool = overrides.aiTextPool
    }
    if (overrides.tableColumnOverrides !== undefined) {
      config.tableColumnOverrides = new Map(overrides.tableColumnOverrides)
    }
    if (overrides.generatorPlugins !== undefined) {
      config.generatorPlugins = [...overrides.generatorPlugins]
    }
    if (overrides.profile !== undefined) {
      config.profile = overrides.profile
    }
  }

  return config
}

/**
 * Returns the row count for a given table, using per-table override if present,
 * otherwise the global default.
 */
export function getRowCount(config: GenerationConfig, tableName: string): number {
  const perTable = lookupByTable(config.tableRowCounts, tableName)
  const count = perTable !== undefined ? perTable : config.globalRowCount

  if (!Number.isInteger(count) || count < 0) {
    return 1
  }

  // Allow 0: generates no rows but still queries existing data for reference pools
  return count
}

/**
 * Look up a per-table setting by qualified name ("public.users"), falling back
 * to the bare table name ("users"). Config files usually use bare names, and
 * the schema a table lives in differs by database (public, main, the MySQL db).
 */
export function lookupByTable<V>(
  map: Map<string, V> | undefined,
  qualifiedName: string,
): V | undefined {
  if (!map) return undefined
  const exact = map.get(qualifiedName)
  if (exact !== undefined) return exact
  const dot = qualifiedName.lastIndexOf('.')
  return dot >= 0 ? map.get(qualifiedName.slice(dot + 1)) : undefined
}
