#!/usr/bin/env node

import { createRequire } from 'node:module'
import { Command } from 'commander'
import { SeedForgeError, ConfigError, PluginError, redactConnectionString } from './errors/index.js'
import { connect, disconnect, introspect } from './introspect/index.js'
import { detectDatabaseType, DatabaseType, createAdapter } from './introspect/adapter.js'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { parseDrizzleFile } from './parsers/drizzle/index.js'
import { parsePrismaFile } from './parsers/prisma/index.js'
import { parseJpaDirectory } from './parsers/jpa/index.js'
import { parseTypeORMDirectory } from './parsers/typeorm/index.js'
import { loadAndMergeConfig } from './config/loader.js'
import { PluginRegistry, loadSinglePlugin } from './plugins/index.js'
import type { CliOverrides } from './config/types.js'
import { buildInsertPlan } from './graph/index.js'
import { generate } from './generate/index.js'
import { buildGenerationOverrides } from './generate/overrides.js'
import { lookupByTable } from './generate/config.js'
import { executeOutput, resolveOutputMode, OutputMode, ProgressReporter } from './output/index.js'
import type { DatabaseSchema } from './types/schema.js'
import type { Client } from 'pg'
import { filterSchema } from './schema/filter.js'
import { inspectSchema, formatInspectReport } from './schema/inspect.js'
import { discoverSources, formatDiscoverySuggestion } from './discover/index.js'
import { loadProfile, extractProfile } from './profile/profile.js'
import { writeFileSync } from 'node:fs'

const require = createRequire(import.meta.url)
const pkg = require('../package.json') as { version: string }

export interface CliOptions {
  db?: string
  profile?: string
  extractProfile?: string
  sanitize?: boolean
  jsonSample?: number
  drizzle?: string
  prisma?: string
  jpa?: string
  typeorm?: string
  plugin?: string[]
  config?: string
  count: number
  seed?: number
  dryRun: boolean
  output?: string
  schema: string
  exclude: string[]
  only?: string[]
  strictOnly: boolean
  /** False if user passed --no-auto. Defaults to true. */
  auto?: boolean
  inspect: boolean
  verbose: boolean
  quiet: boolean
  debug: boolean
  json: boolean
  yes: boolean
  fast: boolean
  ai: boolean
  aiProvider?: string
  aiModel?: string
  aiColumns?: string[]
}

// ─── Shared helpers ──────────────────────────────────────────────────

function logSchemaStats(schema: DatabaseSchema, label: string, options: CliOptions): void {
  if (options.quiet) return

  const tableCount = schema.tables.size
  const enumCount = schema.enums.size
  const fkCount = Array.from(schema.tables.values()).reduce(
    (sum, t) => sum + t.foreignKeys.length,
    0,
  )
  console.log(`${label} ${tableCount} tables, ${enumCount} enums, ${fkCount} foreign keys`)

  if (options.verbose) {
    for (const [name, table] of schema.tables) {
      console.log(`  ${name}: ${table.columns.size} columns, ${table.foreignKeys.length} FKs`)
    }
  }

  if (options.debug) {
    const serializable = {
      ...schema,
      tables: Object.fromEntries(
        Array.from(schema.tables.entries()).map(([k, v]) => [
          k,
          { ...v, columns: Object.fromEntries(v.columns) },
        ]),
      ),
      enums: Object.fromEntries(schema.enums),
    }
    console.log(JSON.stringify(serializable, null, 2))
  }
}

/**
 * Apply --only filtering and --inspect mode to a freshly parsed schema.
 *
 * Returns either a filtered schema to continue generation with, or `null`
 * when --inspect was requested and the caller should stop.
 *
 * Filtering happens before inspection so users can combine --only with
 * --inspect to ask "what subset will seedforge actually generate for
 * these tables?"
 */
function applyFiltersAndInspect(
  schema: DatabaseSchema,
  options: CliOptions,
): DatabaseSchema | null {
  let effectiveSchema = schema
  const excludePatterns = options.exclude ?? []

  if ((options.only && options.only.length > 0) || excludePatterns.length > 0) {
    const filterResult = filterSchema(schema, {
      only: options.only,
      exclude: excludePatterns,
      includeFKAncestors: !options.strictOnly,
    })

    if (filterResult.missing.length > 0) {
      throw new ConfigError(
        'SF5040',
        `--only references tables that do not exist in the schema: ${filterResult.missing.join(', ')}`,
        [
          'Check that the table names match your schema (case-sensitive)',
          'Use --inspect to see the full list of detected tables',
        ],
        { missing: filterResult.missing },
      )
    }

    if (options.strictOnly && filterResult.autoIncluded.length > 0 && options.only) {
      throw new ConfigError(
        'SF5041',
        `--strict-only is set but these tables would need to be generated to satisfy FKs: ${filterResult.autoIncluded.join(', ')}`,
        ['Drop --strict-only to auto-include them', 'Or add them to --only explicitly'],
        { autoIncluded: filterResult.autoIncluded },
      )
    }

    if (!options.quiet && options.only && options.only.length > 0) {
      const parts: string[] = []
      parts.push(`--only kept ${filterResult.selected.length} requested table(s)`)
      if (filterResult.autoIncluded.length > 0) {
        parts.push(
          `+ ${filterResult.autoIncluded.length} FK ancestor(s): ${filterResult.autoIncluded.join(', ')}`,
        )
      }
      if (filterResult.excluded.length > 0) {
        parts.push(`− ${filterResult.excluded.length} excluded`)
      }
      console.log(parts.join(' '))
    }

    effectiveSchema = filterResult.schema
  }

  if (options.inspect) {
    const report = inspectSchema(effectiveSchema)
    if (options.json) {
      const serializable = {
        ...report,
        // insertOrder is already string[], tables is already plain objects
      }
      console.log(JSON.stringify(serializable, null, 2))
    } else {
      console.log(formatInspectReport(report))
    }
    // Soft-deprecation hint: seen on stderr only when the user invoked
    // the legacy --inspect flag instead of `seedforge inspect`. Easy to
    // suppress with --quiet for scripts that already pinned this form.
    if (!options.quiet && wasInvokedAsLegacyInspect()) {
      console.error(
        '\nNote: `seedforge --inspect` is supported but `seedforge inspect` is preferred.',
      )
    }
    return null
  }

  return effectiveSchema
}

/**
 * Common pipeline: build plan → generate → execute → print JSON.
 *
 * Used by all schema source paths (parser, plugin, DB introspection)
 * to eliminate the repeated plan→generate→execute pattern.
 */
async function generateAndOutput(
  schema: DatabaseSchema,
  client: Client | null,
  options: CliOptions,
  effectiveCount: number,
  effectiveSeed: number | undefined,
  generationOverrides?: import('./generate/overrides.js').GenerationOverrides,
  aiConfig?: import('./ai/types.js').AIConfig,
): Promise<void> {
  const plan = buildInsertPlan(schema)

  if (options.verbose && !options.quiet) {
    console.log(`Insert order: ${plan.ordered.join(' -> ')}`)
    if (plan.deferredEdges.length > 0) {
      console.log(`Deferred edges: ${plan.deferredEdges.length}`)
    }
    if (plan.selfRefTables.length > 0) {
      console.log(`Self-referencing tables: ${plan.selfRefTables.join(', ')}`)
    }
  }

  // Pre-generate AI text pool if AI is enabled
  let aiTextPool: Map<string, string[]> | undefined
  if (aiConfig?.enabled) {
    const { generateAITextPool } = await import('./ai/batch.js')
    const tableCounts = new Map<string, number>()
    for (const tableName of plan.ordered) {
      tableCounts.set(
        tableName,
        lookupByTable(generationOverrides?.tableRowCounts, tableName) ?? effectiveCount,
      )
    }
    aiTextPool = await generateAITextPool(schema, aiConfig, tableCounts, undefined, {
      quiet: options.quiet,
      skipConfirmation: options.yes,
    })
  }

  const mode = resolveOutputMode(options)
  const generationClient = mode === OutputMode.DRY_RUN ? null : client

  // --fast + direct + PG: fused streaming pipeline (flat memory).
  if (options.fast && mode === OutputMode.DIRECT && client) {
    const { executeFastPgPipeline } = await import('./output/executors/pg-copy-streaming.js')
    const progress = new ProgressReporter({
      quiet: options.quiet,
      showProgress: !options.quiet,
    })
    const summary = await executeFastPgPipeline(
      schema,
      plan,
      client,
      {
        globalRowCount: effectiveCount,
        seed: effectiveSeed,
        ...generationOverrides,
        aiTextPool,
      },
      progress,
    )
    progress.printSummary(summary)

    if (options.json) {
      const jsonSummary = {
        ...summary,
        rowsPerTable: Object.fromEntries(summary.rowsPerTable),
      }
      console.log(JSON.stringify(jsonSummary, null, 2))
    }
    return
  }

  const generationResult = await generate(schema, plan, generationClient, {
    globalRowCount: effectiveCount,
    seed: effectiveSeed,
    ...generationOverrides,
    aiTextPool,
  })

  if (!options.quiet) {
    const totalRows = Array.from(generationResult.tables.values()).reduce(
      (sum, t) => sum + t.rows.length,
      0,
    )
    console.log(`Generated ${totalRows} rows across ${generationResult.tables.size} tables`)
  }

  const outputOptions = {
    mode,
    client: mode === OutputMode.DIRECT && client ? client : undefined,
    filePath: options.output,
    batchSize: 500,
    showProgress: !options.quiet,
    quiet: options.quiet,
    fast: options.fast,
  }

  const summary = await executeOutput(generationResult, schema, plan, outputOptions, pkg.version)

  if (options.json) {
    const jsonSummary = {
      ...summary,
      rowsPerTable: Object.fromEntries(summary.rowsPerTable),
    }
    console.log(JSON.stringify(jsonSummary, null, 2))
  }
}

/**
 * Handle a parser-based schema source (Prisma, Drizzle, JPA, TypeORM, plugin).
 *
 * If --db is also provided, connects for direct insertion.
 */
async function handleParserPath(
  schema: DatabaseSchema,
  connectionUrl: string | undefined,
  options: CliOptions,
  effectiveSchema: string,
  effectiveCount: number,
  effectiveSeed: number | undefined,
  generationOverrides?: import('./generate/overrides.js').GenerationOverrides,
  aiConfig?: import('./ai/types.js').AIConfig,
): Promise<void> {
  let client: Client | null = null

  if (connectionUrl) {
    client = await connect({
      connectionString: connectionUrl,
      schema: effectiveSchema,
      skipProductionCheck: options.yes,
    })
  }

  try {
    await generateAndOutput(
      schema,
      client,
      options,
      effectiveCount,
      effectiveSeed,
      generationOverrides,
      aiConfig,
    )
  } finally {
    if (client) {
      await disconnect(client)
    }
  }
}

// ─── Program ─────────────────────────────────────────────────────────

export function createProgram(): Command {
  const program = new Command()

  program
    .name('seedforge')
    .description('Generate realistic seed data from your database schema')
    .version(pkg.version)
    .option(
      '--db <url>',
      'database connection string (postgres://, mysql://, sqlite:, or .db/.sqlite path)',
    )
    .option('--drizzle <path>', 'path to Drizzle ORM schema file or directory')
    .option('--prisma <path>', 'path to Prisma schema file (.prisma)')
    .option('--jpa <path>', 'path to JPA entity classes directory')
    .option('--typeorm <path>', 'path to TypeORM entity classes directory')
    .option('--plugin <paths...>', 'paths to plugin modules to load')
    .option('--config <path>', 'path to .seedforge.yml config file')
    .option(
      '--profile <path>',
      'statistics profile (from `seedforge profile`): row counts and per-column distributions to reproduce',
    )
    .option(
      '--extract-profile <path>',
      'write a statistics profile of --db to <path> (prefer `seedforge profile`)',
    )
    .option(
      '--sanitize',
      'with profile extraction: drop text values that could identify people',
      false,
    )
    .option(
      '--json-sample <number>',
      'with profile extraction: json/jsonb documents to sample per column for structure statistics (0: catalog statistics only)',
      (v) => parseInt(v, 10),
      5000,
    )
    .option('--count <number>', 'rows per table', (v) => parseInt(v, 10), 50)
    .option('--seed <number>', 'PRNG seed for deterministic output', (v) => parseInt(v, 10))
    .option('--dry-run', 'preview without executing', false)
    .option('--output <file>', 'SQL file export path')
    .option('--schema <name>', 'database schema to introspect', 'public')
    .option('--exclude <tables...>', 'tables to skip')
    .option(
      '--only <tables...>',
      'generate data ONLY for these tables (FK ancestors are auto-included)',
    )
    .option('--strict-only', 'with --only, error instead of auto-including FK ancestors', false)
    .option(
      '--no-auto',
      'disable auto-discovery of schema sources when no flag is given (require explicit flags)',
    )
    .option(
      '--inspect',
      'describe detected tables, constraints, and generation order — no data is produced (prefer `seedforge inspect`)',
      false,
    )
    .option('--verbose', 'verbose logging', false)
    .option('--quiet', 'suppress non-essential output', false)
    .option('--debug', 'debug logging', false)
    .option('--json', 'machine-readable JSON output', false)
    .option('--yes', 'skip confirmation prompts', false)
    .option('--fast', 'use COPY-based insertion for PostgreSQL (faster for large datasets)', false)
    .option('--ai', 'enable AI-enhanced text generation for text columns', false)
    .option('--ai-provider <provider>', 'AI provider: openai, anthropic, ollama, groq')
    .option('--ai-model <model>', 'AI model name (provider-specific)')
    .option('--ai-columns <columns...>', 'columns for AI text: table.column or column')
    .addHelpText(
      'after',
      `
Examples:
  $ seedforge --db postgres://localhost/mydb
  $ seedforge --db mysql://root:pass@localhost/mydb
  $ seedforge --db sqlite:./dev.db
  $ seedforge --db ./data.sqlite --output seed.sql
  $ seedforge --db postgres://localhost/mydb --count 100 --seed 42
  $ seedforge --db postgres://localhost/mydb --output seed.sql --dry-run
  $ seedforge --drizzle ./src/db/schema.ts --output seed.sql --dry-run
  $ seedforge --prisma ./prisma/schema.prisma --output seed.sql
  $ seedforge --jpa ./src/main/java/com/example/entities/ --output seed.sql --dry-run
  $ seedforge --typeorm ./src/entities/ --output seed.sql --dry-run
  $ seedforge --config .seedforge.yml
  $ seedforge profile --db postgres://prod/mydb --output profile.json --sanitize
  $ seedforge --db postgres://localhost/staging --profile profile.json --fast
`,
    )
    .action(async (options: CliOptions) => {
      // Build CLI overrides: only include values explicitly passed by the user
      const cliOverrides: CliOverrides = {}
      const optionSources = program as unknown as {
        getOptionValueSource(name: string): string | undefined
      }
      if (typeof optionSources.getOptionValueSource === 'function') {
        if (optionSources.getOptionValueSource('db') === 'cli') {
          cliOverrides.db = options.db
        }
        if (optionSources.getOptionValueSource('count') === 'cli') {
          cliOverrides.count = options.count
        }
        if (optionSources.getOptionValueSource('seed') === 'cli') {
          cliOverrides.seed = options.seed
        }
        if (optionSources.getOptionValueSource('schema') === 'cli') {
          cliOverrides.schema = options.schema
        }
        if (optionSources.getOptionValueSource('exclude') === 'cli') {
          cliOverrides.exclude = options.exclude
        }
        if (optionSources.getOptionValueSource('output') === 'cli') {
          cliOverrides.output = options.output
        }
        if (optionSources.getOptionValueSource('dryRun') === 'cli') {
          cliOverrides.dryRun = options.dryRun
        }
      } else {
        // Fallback: treat all options as CLI-provided
        if (options.db) cliOverrides.db = options.db
        if (options.seed !== undefined) cliOverrides.seed = options.seed
        if (options.exclude) cliOverrides.exclude = options.exclude
        cliOverrides.count = options.count
        cliOverrides.schema = options.schema
      }

      // Load and merge config
      const mergedConfig = loadAndMergeConfig(cliOverrides, {
        configPath: options.config,
      })

      const effectiveSchema = mergedConfig.connection.schema ?? options.schema ?? 'public'

      // ─── seedforge profile: read pg_stats, write JSON, generate nothing ───
      if (options.extractProfile) {
        const url = mergedConfig.connection.url ?? options.db
        if (!url || detectDatabaseType(url) !== DatabaseType.POSTGRES) {
          throw new ConfigError('SF5050', 'Profile extraction needs a PostgreSQL --db connection', [
            'Run it against the database you want to imitate (it reads catalog statistics, plus a sample of json/jsonb documents unless --json-sample 0)',
            'Run ANALYZE there first so the statistics are current',
          ])
        }
        const pgClient = await connect({
          connectionString: url,
          schema: effectiveSchema,
          skipProductionCheck: options.yes,
        })
        try {
          const prof = await extractProfile(pgClient, effectiveSchema, {
            sanitize: options.sanitize,
            jsonSample: Number.isFinite(options.jsonSample) ? options.jsonSample : 5000,
            onWarning: (m) => {
              if (!options.quiet) console.error(`warning: ${m}`)
            },
          })
          writeFileSync(options.extractProfile, JSON.stringify(prof, null, 1))
          if (!options.quiet) {
            const n = Object.keys(prof.tables).length
            console.log(
              `Wrote profile of ${n} table${n === 1 ? '' : 's'} to ${options.extractProfile}` +
                (options.sanitize ? ' (sanitized)' : ''),
            )
          }
        } finally {
          await disconnect(pgClient)
        }
        return
      }
      const effectiveCount = mergedConfig.count
      const effectiveSeed = mergedConfig.seed
      let generationOverrides =
        Object.keys(mergedConfig.tables).length > 0
          ? buildGenerationOverrides(mergedConfig.tables, effectiveSchema)
          : undefined

      // Column-level `distribution` is accepted by the config schema but has no
      // generator behind it yet; say so instead of silently ignoring it.
      if (!options.quiet) {
        for (const [t, tc] of Object.entries(mergedConfig.tables)) {
          for (const [c, ov] of Object.entries(tc.columns ?? {})) {
            if (ov.distribution !== undefined) {
              console.warn(
                `Warning: tables.${t}.columns.${c}.distribution is not supported yet and is ignored ` +
                  `(use values/weights, or relationships.<fk>.distribution for FK cardinality)`,
              )
            }
          }
        }
      }

      // Build AI config from CLI flags + config file
      const aiConfig =
        options.ai || mergedConfig.ai?.enabled
          ? {
              enabled: true,
              provider: (options.aiProvider ?? mergedConfig.ai?.provider) as
                | import('./ai/types.js').AIProviderType
                | undefined,
              model: options.aiModel ?? mergedConfig.ai?.model,
              baseUrl: mergedConfig.ai?.baseUrl,
              apiKey: mergedConfig.ai?.apiKey,
              columns: options.aiColumns ?? mergedConfig.ai?.columns,
              temperature: mergedConfig.ai?.temperature,
              maxTokensPerField: mergedConfig.ai?.maxTokensPerField,
              batchSize: mergedConfig.ai?.batchSize,
              cache: mergedConfig.ai?.cache,
              prompt: mergedConfig.ai?.prompt,
            }
          : undefined

      // Determine connection URL
      const connectionUrl = mergedConfig.connection.url ?? options.db

      // ─── Plugin loading ──────────────────────────────────────────
      const pluginRegistry = new PluginRegistry()
      if (options.plugin && options.plugin.length > 0) {
        for (const pluginPath of options.plugin) {
          try {
            const loaded = await loadSinglePlugin(pluginPath, process.cwd())
            pluginRegistry.register(loaded)
            if (options.verbose && !options.quiet) {
              console.log(
                `Loaded plugin: ${loaded.plugin.name} v${loaded.plugin.version} (${loaded.type})`,
              )
            }
          } catch (err) {
            if (err instanceof PluginError) {
              throw err
            }
            const detail = err instanceof Error ? err.message : String(err)
            throw new PluginError(
              'SF6001',
              `Failed to load plugin: ${pluginPath}`,
              ['Check the plugin path is correct and the module is valid'],
              { pluginPath, detail },
            )
          }
        }
      }

      // Generator plugins feed every generation path below via generationOverrides
      if (pluginRegistry.generatorCount > 0) {
        generationOverrides = {
          ...generationOverrides,
          generatorPlugins: pluginRegistry.getGenerators(),
        }
      }

      // Statistics profile: its row counts apply unless the config sets a count
      if (options.profile) {
        const prof = loadProfile(options.profile)
        const counts = new Map(generationOverrides?.tableRowCounts ?? [])
        for (const [name, t] of Object.entries(prof.tables)) {
          const bare = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : name
          if (counts.has(name) || counts.has(bare) || counts.has(`${effectiveSchema}.${bare}`))
            continue
          counts.set(name, t.rowCount)
        }
        generationOverrides = { ...generationOverrides, profile: prof, tableRowCounts: counts }
        if (!options.quiet && prof.sanitized) {
          console.log(
            'Profile is sanitized: text columns use generated text of the recorded length',
          )
        }
      }

      // ─── Try parser plugin auto-detection ────────────────────────
      if (
        !connectionUrl &&
        !options.drizzle &&
        !options.prisma &&
        !options.jpa &&
        !options.typeorm
      ) {
        const detectedParser = await pluginRegistry.detectParser(process.cwd())
        if (detectedParser) {
          if (!options.quiet) {
            console.log(`seedforge v${pkg.version} (plugin: ${detectedParser.name})`)
            console.log(`Parsing schema with plugin: ${detectedParser.name}`)
          }

          const schema = await detectedParser.parse(process.cwd())
          logSchemaStats(schema, 'Parsed', options)
          const effective = applyFiltersAndInspect(schema, options)
          if (effective === null) return
          await generateAndOutput(
            effective,
            null,
            options,
            effectiveCount,
            effectiveSeed,
            generationOverrides,
            aiConfig,
          )
          return
        }
      }

      // ─── Prisma schema-file path ─────────────────────────────────
      let prismaPath = options.prisma
      // Inline Prisma auto-detection only kicks in when the user has
      // declared their output target (`--output` or `--dry-run`). Bare
      // `seedforge` invocations fall through to the discovery
      // suggestion list, so we never silently pick a parser when the
      // user might have meant `--db` instead.
      const userDeclaredOutputTarget = Boolean(options.output) || options.dryRun === true
      if (
        !prismaPath &&
        !connectionUrl &&
        !options.drizzle &&
        !options.jpa &&
        !options.typeorm &&
        userDeclaredOutputTarget
      ) {
        const autoPath = join(process.cwd(), 'prisma', 'schema.prisma')
        if (existsSync(autoPath)) {
          prismaPath = autoPath
        }
      }

      if (prismaPath) {
        if (!options.quiet) {
          console.log(`seedforge v${pkg.version} (Prisma schema)`)
          console.log(`Parsing Prisma schema: ${prismaPath}`)
        }

        const schema = parsePrismaFile(prismaPath)
        logSchemaStats(schema, 'Parsed', options)
        const effective = applyFiltersAndInspect(schema, options)
        if (effective === null) return
        await handleParserPath(
          effective,
          connectionUrl,
          options,
          effectiveSchema,
          effectiveCount,
          effectiveSeed,
          generationOverrides,
          aiConfig,
        )
        return
      }

      // ─── Drizzle schema-file path ────────────────────────────────
      if (options.drizzle) {
        if (!options.quiet) {
          console.log(`seedforge v${pkg.version} (Drizzle schema)`)
          console.log(`Parsing Drizzle schema: ${options.drizzle}`)
        }

        if (options.debug) {
          console.log('Options:', { ...options })
        }

        const schema = parseDrizzleFile(options.drizzle, effectiveSchema)
        logSchemaStats(schema, 'Parsed', options)
        const effective = applyFiltersAndInspect(schema, options)
        if (effective === null) return
        await handleParserPath(
          effective,
          connectionUrl,
          options,
          effectiveSchema,
          effectiveCount,
          effectiveSeed,
          generationOverrides,
          aiConfig,
        )
        return
      }

      // ─── JPA entity path ─────────────────────────────────────────
      if (options.jpa) {
        if (!options.quiet) {
          console.log(`seedforge v${pkg.version} (JPA entities)`)
          console.log(`Parsing JPA entities: ${options.jpa}`)
        }

        if (options.debug) {
          console.log('Options:', { ...options })
        }

        const schema = parseJpaDirectory(options.jpa, { schemaName: effectiveSchema })
        logSchemaStats(schema, 'Parsed', options)
        const effective = applyFiltersAndInspect(schema, options)
        if (effective === null) return
        await handleParserPath(
          effective,
          connectionUrl,
          options,
          effectiveSchema,
          effectiveCount,
          effectiveSeed,
          generationOverrides,
          aiConfig,
        )
        return
      }

      // ─── TypeORM entity path ──────────────────────────────────────
      if (options.typeorm) {
        if (!options.quiet) {
          console.log(`seedforge v${pkg.version} (TypeORM entities)`)
          console.log(`Parsing TypeORM entities: ${options.typeorm}`)
        }

        if (options.debug) {
          console.log('Options:', { ...options })
        }

        const schema = parseTypeORMDirectory(options.typeorm)
        logSchemaStats(schema, 'Parsed', options)
        const effective = applyFiltersAndInspect(schema, options)
        if (effective === null) return
        await handleParserPath(
          effective,
          connectionUrl,
          options,
          effectiveSchema,
          effectiveCount,
          effectiveSeed,
          generationOverrides,
          aiConfig,
        )
        return
      }

      // ─── DB introspection path ───────────────────────────────────
      let resolvedConnectionUrl = connectionUrl
      if (!resolvedConnectionUrl) {
        // Auto-discovery: walk cwd for schema sources and decide what
        // to do. Rules (per PATHWAY.md Wave 1.5):
        //   1. If DATABASE_URL is set in env, use it (live DB is the
        //      high-fidelity default for the live-DB tier).
        //   2. Otherwise, list every detected source and exit non-zero.
        //   3. Never silently pick between sources of *different*
        //      fidelity (live DB vs. parser).
        // Disabled with --no-auto for users who want belt-and-suspenders.
        const autoDiscoveryEnabled = options.auto !== false
        if (autoDiscoveryEnabled) {
          if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 0) {
            // Rule 1: use the env DB. No prompt — the user opted in by
            // setting the env var.
            resolvedConnectionUrl = process.env.DATABASE_URL
            if (!options.quiet) {
              console.log(
                `seedforge: using DATABASE_URL from environment (${redactConnectionString(resolvedConnectionUrl)})`,
              )
            }
          } else {
            // Rule 2: list options and exit. We never auto-pick a
            // parser when there's no live DB — the user chooses.
            const discovery = discoverSources(process.cwd())
            console.error(formatDiscoverySuggestion(discovery))
            process.exit(64)
          }
        } else {
          throw new ConfigError('SF5017', 'No database connection URL provided', [
            'Pass --db <url> on the command line',
            'Or use --drizzle <path> to parse a Drizzle schema file',
            'Or use --prisma <path> to parse a Prisma schema file',
            'Or use --jpa <path> to parse JPA entity classes',
            'Or use --typeorm <path> to parse TypeORM entity classes',
            'Or set connection.url in .seedforge.yml',
            'Or set DATABASE_URL environment variable and use ${DATABASE_URL} in config',
          ])
        }
      }

      // From here on, the connection URL is guaranteed to be present
      // (either via flag/config or auto-discovered DATABASE_URL).
      const finalConnectionUrl = resolvedConnectionUrl as string

      // Detect database type from connection URL scheme
      const dbType = detectDatabaseType(finalConnectionUrl)

      // Validate --fast flag: PG uses COPY, MySQL uses LOAD DATA LOCAL INFILE,
      // SQLite has no streaming bulk-load protocol.
      if (options.fast && dbType === DatabaseType.SQLITE) {
        throw new ConfigError('SF5019', 'The --fast flag is not supported with SQLite', [
          'Remove the --fast flag to use standard batched INSERTs',
          'SQLite has no streaming bulk-load protocol equivalent to PG COPY or MySQL LOAD DATA',
        ])
      }

      if (!options.quiet) {
        const dbLabelMap: Record<string, string> = {
          [DatabaseType.POSTGRES]: 'PostgreSQL',
          [DatabaseType.MYSQL]: 'MySQL',
          [DatabaseType.SQLITE]: 'SQLite',
        }
        const dbLabel = dbLabelMap[dbType] ?? dbType
        console.log(`seedforge v${pkg.version} (${dbLabel})`)
      }

      if (options.debug) {
        console.log('Options:', {
          ...options,
          db: redactConnectionString(finalConnectionUrl),
        })
      }

      if (dbType === DatabaseType.SQLITE) {
        await handleSqlitePath(
          finalConnectionUrl,
          options,
          effectiveCount,
          effectiveSeed,
          generationOverrides,
          aiConfig,
        )
      } else if (dbType === DatabaseType.MYSQL) {
        await handleMysqlPath(
          finalConnectionUrl,
          options,
          effectiveSchema,
          effectiveCount,
          effectiveSeed,
          generationOverrides,
          aiConfig,
        )
      } else {
        // PostgreSQL path
        await handlePostgresPath(
          finalConnectionUrl,
          options,
          effectiveSchema,
          effectiveCount,
          effectiveSeed,
          generationOverrides,
          aiConfig,
        )
      }
    })

  return program
}

/**
 * Was the user-facing form `seedforge --inspect` (legacy) or
 * `seedforge inspect` (preferred)? Used to print a soft deprecation
 * hint on the legacy form. Both eventually go through the same
 * `--inspect` flag, so we sniff process.argv directly.
 */
function wasInvokedAsLegacyInspect(): boolean {
  const argv = process.argv
  if (argv.length < 3) return false
  if (argv[2] === 'inspect') return false
  return argv.includes('--inspect')
}

/**
 * Rewrite `seedforge inspect [args...]` into `seedforge --inspect [args...]`
 * before Commander parses it. This avoids defining duplicate options on a
 * real subcommand (which Commander handles awkwardly when the parent owns
 * the same flags) and keeps the inspect path identical to the root path.
 *
 * The shape `seedforge inspect ...` is the user-facing contract; internally
 * we reuse the existing `--inspect` flow.
 */
export function rewriteInspectSubcommand(argv: string[]): string[] {
  // Preserve argv[0] (node) and argv[1] (script). Look at argv[2] for
  // the subcommand keyword.
  if (argv.length < 3) return argv
  if (argv[2] === 'profile') {
    // seedforge profile [--output <file>] ... -> --extract-profile <file> ...
    const rest = argv.slice(3)
    let out = 'profile.json'
    const kept: string[] = []
    for (let k = 0; k < rest.length; k++) {
      if (rest[k] === '--output' || rest[k] === '-o') out = rest[++k] ?? out
      else kept.push(rest[k])
    }
    return [argv[0], argv[1], '--extract-profile', out, ...kept]
  }
  if (argv[2] !== 'inspect') return argv
  const rest = argv.slice(3)
  // Drop a duplicate --inspect if the user happened to pass it.
  const filtered = rest.filter((a) => a !== '--inspect')
  return [argv[0], argv[1], '--inspect', '--yes', ...filtered]
}

// ─── Database-specific handlers ──────────────────────────────────────

async function handleSqlitePath(
  connectionUrl: string,
  options: CliOptions,
  effectiveCount: number,
  effectiveSeed: number | undefined,
  generationOverrides?: import('./generate/overrides.js').GenerationOverrides,
  aiConfig?: import('./ai/types.js').AIConfig,
): Promise<void> {
  const { connectSqlite, disconnectSqlite, extractSqlitePath } =
    await import('./introspect/sqlite/connection.js')
  const { introspectSqlite } = await import('./introspect/sqlite/introspect.js')

  const filePath = extractSqlitePath(connectionUrl)
  const sqliteDb = connectSqlite(filePath)

  try {
    const introspectedSchema = introspectSqlite(sqliteDb, filePath)
    logSchemaStats(introspectedSchema, 'Introspected', options)
    const filtered = applyFiltersAndInspect(introspectedSchema, options)
    if (filtered === null) return
    const schema = filtered

    const plan = buildInsertPlan(schema)

    if (options.verbose && !options.quiet) {
      console.log(`Insert order: ${plan.ordered.join(' -> ')}`)
      if (plan.deferredEdges.length > 0) {
        console.log(`Deferred edges: ${plan.deferredEdges.length}`)
      }
      if (plan.selfRefTables.length > 0) {
        console.log(`Self-referencing tables: ${plan.selfRefTables.join(', ')}`)
      }
    }

    // Pre-generate AI text pool if AI is enabled
    let aiTextPool: Map<string, string[]> | undefined
    if (aiConfig?.enabled) {
      const { generateAITextPool } = await import('./ai/batch.js')
      const tableCounts = new Map<string, number>()
      for (const tableName of plan.ordered) {
        tableCounts.set(
          tableName,
          lookupByTable(generationOverrides?.tableRowCounts, tableName) ?? effectiveCount,
        )
      }
      aiTextPool = await generateAITextPool(schema, aiConfig, tableCounts, undefined, {
        quiet: options.quiet,
        skipConfirmation: options.yes,
      })
    }

    const mode = resolveOutputMode(options)
    const generationResult = await generate(schema, plan, null, {
      globalRowCount: effectiveCount,
      seed: effectiveSeed,
      ...generationOverrides,
      aiTextPool,
    })

    if (!options.quiet) {
      const totalRows = Array.from(generationResult.tables.values()).reduce(
        (sum, t) => sum + t.rows.length,
        0,
      )
      console.log(`Generated ${totalRows} rows across ${generationResult.tables.size} tables`)
    }

    if (mode === OutputMode.DIRECT) {
      const { executeSqliteDirect } = await import('./output/executors/sqlite-direct.js')
      const progress = new ProgressReporter({
        quiet: options.quiet,
        showProgress: !options.quiet,
      })
      const summary = executeSqliteDirect(
        generationResult,
        schema,
        plan.ordered,
        sqliteDb,
        500,
        progress,
      )
      progress.printSummary(summary)

      if (options.json) {
        const jsonSummary = {
          ...summary,
          rowsPerTable: Object.fromEntries(summary.rowsPerTable),
        }
        console.log(JSON.stringify(jsonSummary, null, 2))
      }
    } else {
      const outputOptions = {
        mode,
        filePath: options.output,
        batchSize: 500,
        showProgress: !options.quiet,
        quiet: options.quiet,
      }

      const summary = await executeOutput(
        generationResult,
        schema,
        plan,
        outputOptions,
        pkg.version,
      )

      if (options.json) {
        const jsonSummary = {
          ...summary,
          rowsPerTable: Object.fromEntries(summary.rowsPerTable),
        }
        console.log(JSON.stringify(jsonSummary, null, 2))
      }
    }
  } finally {
    disconnectSqlite(sqliteDb)
  }
}

async function handleMysqlPath(
  connectionUrl: string,
  options: CliOptions,
  effectiveSchema: string,
  effectiveCount: number,
  effectiveSeed: number | undefined,
  generationOverrides?: import('./generate/overrides.js').GenerationOverrides,
  aiConfig?: import('./ai/types.js').AIConfig,
): Promise<void> {
  const adapter = await createAdapter(DatabaseType.MYSQL)
  const connection = await adapter.connect({
    connectionString: connectionUrl,
    schema: effectiveSchema,
    skipProductionCheck: options.yes,
  })

  try {
    const mysqlDb = extractMysqlDatabase(connectionUrl, effectiveSchema)
    const introspectedSchema = await adapter.introspect(connection, mysqlDb)
    logSchemaStats(introspectedSchema, 'Introspected', options)
    const filtered = applyFiltersAndInspect(introspectedSchema, options)
    if (filtered === null) return
    const schema = filtered

    const plan = buildInsertPlan(schema)

    if (options.verbose && !options.quiet) {
      console.log(`Insert order: ${plan.ordered.join(' -> ')}`)
      if (plan.deferredEdges.length > 0) {
        console.log(`Deferred edges: ${plan.deferredEdges.length}`)
      }
      if (plan.selfRefTables.length > 0) {
        console.log(`Self-referencing tables: ${plan.selfRefTables.join(', ')}`)
      }
    }

    // Pre-generate AI text pool if AI is enabled
    let aiTextPool: Map<string, string[]> | undefined
    if (aiConfig?.enabled) {
      const { generateAITextPool } = await import('./ai/batch.js')
      const tableCounts = new Map<string, number>()
      for (const tableName of plan.ordered) {
        tableCounts.set(
          tableName,
          lookupByTable(generationOverrides?.tableRowCounts, tableName) ?? effectiveCount,
        )
      }
      aiTextPool = await generateAITextPool(schema, aiConfig, tableCounts, undefined, {
        quiet: options.quiet,
        skipConfirmation: options.yes,
      })
    }

    const mode = resolveOutputMode(options)

    // --fast + direct + MySQL: fused LOAD DATA LOCAL INFILE streaming path.
    if (options.fast && mode === OutputMode.DIRECT) {
      const { executeFastMysqlPipeline } = await import('./output/executors/mysql-load-data.js')
      const mysqlConn = connection as import('mysql2/promise').Connection
      const progress = new ProgressReporter({
        quiet: options.quiet,
        showProgress: !options.quiet,
      })
      const summary = await executeFastMysqlPipeline(
        schema,
        plan,
        mysqlConn,
        {
          globalRowCount: effectiveCount,
          seed: effectiveSeed,
          ...generationOverrides,
          aiTextPool,
        },
        progress,
      )
      progress.printSummary(summary)
      if (options.json) {
        const jsonSummary = {
          ...summary,
          rowsPerTable: Object.fromEntries(summary.rowsPerTable),
        }
        console.log(JSON.stringify(jsonSummary, null, 2))
      }
      return
    }

    const generationResult = await generate(schema, plan, null, {
      globalRowCount: effectiveCount,
      seed: effectiveSeed,
      ...generationOverrides,
      aiTextPool,
    })

    if (!options.quiet) {
      const totalRows = Array.from(generationResult.tables.values()).reduce(
        (sum, t) => sum + t.rows.length,
        0,
      )
      console.log(`Generated ${totalRows} rows across ${generationResult.tables.size} tables`)
    }

    if (mode === OutputMode.DIRECT) {
      const { executeMysqlDirect } = await import('./output/executors/mysql-direct.js')
      const progress = new ProgressReporter({
        quiet: options.quiet,
        showProgress: !options.quiet,
      })
      const mysqlConn = connection as import('mysql2/promise').Connection
      const summary = await executeMysqlDirect(
        generationResult,
        schema,
        plan.ordered,
        mysqlConn,
        500,
        progress,
      )
      progress.printSummary(summary)

      if (options.json) {
        const jsonSummary = {
          ...summary,
          rowsPerTable: Object.fromEntries(summary.rowsPerTable),
        }
        console.log(JSON.stringify(jsonSummary, null, 2))
      }
    } else {
      const outputOptions = {
        mode,
        filePath: options.output,
        batchSize: 500,
        showProgress: !options.quiet,
        quiet: options.quiet,
      }

      const summary = await executeOutput(
        generationResult,
        schema,
        plan,
        outputOptions,
        pkg.version,
      )

      if (options.json) {
        const jsonSummary = {
          ...summary,
          rowsPerTable: Object.fromEntries(summary.rowsPerTable),
        }
        console.log(JSON.stringify(jsonSummary, null, 2))
      }
    }
  } finally {
    await adapter.disconnect(connection)
  }
}

async function handlePostgresPath(
  connectionUrl: string,
  options: CliOptions,
  effectiveSchema: string,
  effectiveCount: number,
  effectiveSeed: number | undefined,
  generationOverrides?: import('./generate/overrides.js').GenerationOverrides,
  aiConfig?: import('./ai/types.js').AIConfig,
): Promise<void> {
  const client = await connect({
    connectionString: connectionUrl,
    schema: effectiveSchema,
    skipProductionCheck: options.yes,
  })

  try {
    const schema = await introspect(client, effectiveSchema)
    logSchemaStats(schema, 'Introspected', options)
    const effective = applyFiltersAndInspect(schema, options)
    if (effective === null) return
    await generateAndOutput(
      effective,
      client,
      options,
      effectiveCount,
      effectiveSeed,
      generationOverrides,
      aiConfig,
    )
  } finally {
    await disconnect(client)
  }
}

// ─── Utilities ───────────────────────────────────────────────────────

async function main(): Promise<void> {
  const program = createProgram()

  try {
    await program.parseAsync(rewriteInspectSubcommand(process.argv))
  } catch (err) {
    if (err instanceof SeedForgeError) {
      console.error(err.render())
      process.exit(1)
    }
    if (err instanceof Error) {
      console.error(`Error: ${err.message}`)
      process.exit(1)
    }
    process.exit(2)
  }
}

/**
 * Extract the database name from a MySQL connection URL.
 * Falls back to the effectiveSchema if extraction fails.
 */
function extractMysqlDatabase(connectionUrl: string, fallback: string): string {
  try {
    const parsed = new URL(connectionUrl)
    const dbName = parsed.pathname.replace(/^\//, '')
    return dbName || fallback
  } catch {
    return fallback
  }
}

const isDirectRun =
  process.argv[1] && (/cli\.[jt]s/.test(process.argv[1]) || /seedforge$/.test(process.argv[1]))
if (isDirectRun) {
  main()
}
