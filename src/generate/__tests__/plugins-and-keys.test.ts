import { describe, it, expect, afterAll } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateTableRows } from '../generate-table.js'
import { ReferencePoolManager } from '../reference-pool.js'
import { UniqueTracker } from '../unique-tracker.js'
import { createGenerationConfig } from '../config.js'
import { buildGenerationOverrides } from '../overrides.js'
import { mapTable } from '../../mapping/mapper.js'
import { createSeededFaker } from '../../mapping/seeded-faker.js'
import { loadSinglePlugin } from '../../plugins/loader.js'
import type { TableDef, ColumnDef } from '../../types/schema.js'
import { NormalizedType } from '../../types/schema.js'
import type { ExistingData } from '../types.js'
import type { GeneratorPlugin } from '../../plugins/types.js'
import type { TableConfig } from '../../config/types.js'

function col(name: string, o: Partial<ColumnDef> = {}): ColumnDef {
  return {
    name,
    dataType: NormalizedType.TEXT,
    nativeType: 'text',
    isNullable: false,
    hasDefault: false,
    defaultValue: null,
    isAutoIncrement: false,
    isGenerated: false,
    maxLength: null,
    numericPrecision: null,
    numericScale: null,
    enumValues: null,
    comment: null,
    ...o,
  }
}

const INT = { dataType: NormalizedType.INTEGER, nativeType: 'integer' }

function table(columns: ColumnDef[], pk = 'id'): TableDef {
  return {
    name: 'things',
    schema: 'public',
    columns: new Map(columns.map((c) => [c.name, c])),
    primaryKey: { columns: [pk], name: 'things_pkey' },
    foreignKeys: [],
    uniqueConstraints: [],
    checkConstraints: [],
    indexes: [],
    comment: null,
  }
}

function existing(o: Partial<ExistingData> = {}): ExistingData {
  return {
    rowCount: 0,
    existingPKs: [],
    existingUniqueValues: new Map(),
    sequenceValues: new Map(),
    ...o,
  }
}

function gen(
  t: TableDef,
  n: number,
  opts: {
    plugins?: GeneratorPlugin[]
    tables?: Record<string, TableConfig>
    existing?: ExistingData
  } = {},
) {
  const config = createGenerationConfig({
    globalRowCount: n,
    seed: 5,
    ...buildGenerationOverrides(opts.tables ?? {}, 'public'),
    ...(opts.plugins && { generatorPlugins: opts.plugins }),
  })
  return generateTableRows({
    table: t,
    mappingResult: mapTable(t),
    config,
    faker: createSeededFaker(5),
    referencePool: new ReferencePoolManager(),
    uniqueTracker: new UniqueTracker(),
    existingData: opts.existing ?? existing(),
    deferredFKColumns: new Set(),
  }).rows
}

function plugin(name: string, priority: number, names: string[], value: unknown): GeneratorPlugin {
  return { name, version: '1.0.0', priority, columnPatterns: [{ names }], generate: () => value }
}

// Regression: --plugin generator plugins were loaded and validated, then never
// consulted during generation.
describe('generator plugins reach generation', () => {
  const t = () =>
    table([
      col('id', INT),
      col('email'),
      col('widget', INT),
      col('kind', { enumValues: ['a', 'b'] }),
    ])

  it('priority > 0 replaces a built-in heuristic mapping', () => {
    const rows = gen(t(), 20, { plugins: [plugin('p', 10, ['email'], 'from-plugin')] })
    expect(rows.every((r) => r.email === 'from-plugin')).toBe(true)
  })

  it('priority <= 0 does not replace a built-in mapping', () => {
    const rows = gen(t(), 20, { plugins: [plugin('p', 0, ['email'], 'from-plugin')] })
    expect(rows.some((r) => r.email === 'from-plugin')).toBe(false)
  })

  it('priority <= 0 fills a column the built-ins left to the type fallback', () => {
    const rows = gen(t(), 20, { plugins: [plugin('p', 0, ['widget'], 4242)] })
    expect(rows.every((r) => r.widget === 4242)).toBe(true)
  })

  it('never replaces enum / CHECK values (the database would reject them)', () => {
    const rows = gen(t(), 50, { plugins: [plugin('p', 100, ['kind'], 'zzz')] })
    expect(rows.every((r) => r.kind === 'a' || r.kind === 'b')).toBe(true)
  })

  it('an explicit config override beats a plugin', () => {
    const rows = gen(t(), 20, {
      plugins: [plugin('p', 100, ['email'], 'from-plugin')],
      tables: { things: { columns: { email: { values: ['from-config'] } } } },
    })
    expect(rows.every((r) => r.email === 'from-config')).toBe(true)
  })

  it('the higher-priority plugin wins when several match', () => {
    const plugins = [plugin('hi', 50, ['email'], 'hi'), plugin('lo', 5, ['email'], 'lo')]
    const rows = gen(t(), 5, { plugins })
    expect(rows.every((r) => r.email === 'hi')).toBe(true)
  })
})

describe('plugin loader accepts the README shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sf-plugin-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('a bare generator plugin as the default export', async () => {
    const f = join(dir, 'bare-gen.mjs')
    writeFileSync(
      f,
      `export default { name: 'g', version: '1.0.0', priority: 1, columnPatterns: [{ names: ['x'] }], generate: () => 1 }`,
    )
    const loaded = await loadSinglePlugin(f, dir)
    expect(loaded.type).toBe('generator')
    expect(loaded.plugin.name).toBe('g')
  })

  it('a bare parser plugin as the default export (README example)', async () => {
    const f = join(dir, 'bare-parser.mjs')
    writeFileSync(
      f,
      `export default { name: 'p', version: '1.0.0', filePatterns: ['*.x'], detect: async () => false, parse: async () => ({}) }`,
    )
    const loaded = await loadSinglePlugin(f, dir)
    expect(loaded.type).toBe('parser')
  })
})

// Regression: a plain INTEGER primary key (no serial/identity) drew ids from the
// type fallback 1..100000, so any table past ~100k rows failed with
// "Unique value exhaustion for <table>.id".
describe('unique integer keys without a real generator get sequential ids', () => {
  it('generates more rows than the old 100k fallback range', () => {
    const rows = gen(table([col('id', INT), col('label')]), 150_000)
    const ids = rows.map((r) => r.id as number)
    expect(new Set(ids).size).toBe(150_000)
    expect(ids.reduce((a, b) => Math.min(a, b))).toBe(1)
    expect(ids.reduce((a, b) => Math.max(a, b))).toBe(150_000)
  })

  it('continues after the existing MAX in augment mode', () => {
    const rows = gen(table([col('id', INT)]), 3, {
      existing: existing({ rowCount: 5, maxIntValues: new Map([['id', 900]]) }),
    })
    expect(rows.map((r) => r.id)).toEqual([901, 902, 903])
  })

  it('falls back to the sampled PKs when no MAX is known', () => {
    const rows = gen(table([col('id', INT)]), 2, {
      existing: existing({ existingPKs: [[7], [42], [3]] }),
    })
    expect(rows.map((r) => r.id)).toEqual([43, 44])
  })

  it('leaves a key with a configured generator alone', () => {
    const rows = gen(table([col('id', INT)]), 20, {
      tables: { things: { columns: { id: { generator: 'faker.number.int' } } } },
    })
    expect(rows.some((r) => (r.id as number) > 1000)).toBe(true)
  })
})

// Regression: ReferencePoolManager.addGenerated did `values.push(...newPKs)`;
// with 1M+ generated keys V8 throws "Maximum call stack size exceeded".
describe('reference pool handles very large key sets', () => {
  it('adds 1.2M generated keys to an existing pool', async () => {
    const { ReferencePoolManager: Pool } = await import('../reference-pool.js')
    const pool = new Pool()
    pool.initFromExisting('public.users', ['id'], [[0]])
    const keys = Array.from({ length: 1_200_000 }, (_, i) => [i + 1])
    expect(() => pool.addGenerated('public.users', keys)).not.toThrow()
    expect(pool.addGenerated('public.users', keys)).toBeUndefined()
  })
})
