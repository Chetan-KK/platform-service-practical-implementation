import { Client, type ClientConfig } from "pg";

type CliOptions = {
  sourceUrl: string;
  targetUrl: string;
  batchSize: number;
  execute: boolean;
  excludeTables: Set<string>;
};

type ColumnInfo = {
  column_name: string;
  ordinal_position: number;
  data_type: string;
};

type RowCount = {
  count: string;
};

type PrimaryKeyInfo = {
  column_name: string;
};

const DEFAULT_ORDER = [
  "users",
  "user_contacts",
  "user_profiles",
  "otp_records",
  "ads",
  "time_slots",
  "food_item_categories",
  "food_items",
  "food_item_prices",
  "combos",
  "combo_items",
  "gallery",
  "restaurant_tables",
  "orders",
  "order_items",
  "order_events",
  "table_assignments",
  "event_outbox",
  "raw_client_events",
  "processed_events",
  "upload_sessions",
  "upload_chunks",
];

const IGNORED_TABLES = new Set(["_prisma_migrations"]);

function parseCliArgs(args: string[]): CliOptions {
  const options = new Map<string, string>();
  const flags = new Set<string>();

  for (const arg of args) {
    if (!arg.startsWith("--")) {
      continue;
    }

    const [key, value] = arg.slice(2).split("=", 2);
    if (value === undefined) {
      flags.add(key);
    } else {
      options.set(key, value);
    }
  }

  const sourceUrl = options.get("source-url") ?? process.env.OLD_DB_URL ?? "";
  const targetUrl = options.get("target-url") ?? process.env.NEW_DB_URL ?? "";

  if (!sourceUrl || !targetUrl) {
    throw new Error(
      "Missing database URLs. Provide --source-url and --target-url or set OLD_DB_URL and NEW_DB_URL.",
    );
  }

  const batchSizeRaw = options.get("batch-size") ?? "500";
  const batchSize = Number(batchSizeRaw);
  if (!Number.isFinite(batchSize) || batchSize < 1) {
    throw new Error(`Invalid --batch-size value: ${batchSizeRaw}`);
  }

  const excludeArg = options.get("exclude-tables") ?? "";
  const excludeTables = new Set(
    excludeArg
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0),
  );

  return {
    sourceUrl,
    targetUrl,
    batchSize,
    execute: flags.has("execute"),
    excludeTables,
  };
}

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function shouldUseSsl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const sslMode = parsed.searchParams.get("sslmode");
    if (sslMode === "disable") {
      return false;
    }
    if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

function createClient(connectionString: string, appName: string): Client {
  const ssl = shouldUseSsl(connectionString)
    ? ({ rejectUnauthorized: false } as ClientConfig["ssl"])
    : false;

  return new Client({
    connectionString,
    ssl,
    application_name: appName,
  });
}

async function getTableNames(client: Client): Promise<string[]> {
  const result = await client.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );

  return result.rows
    .map((row) => row.tablename)
    .filter((table) => !IGNORED_TABLES.has(table));
}

async function getColumns(client: Client, table: string): Promise<ColumnInfo[]> {
  const result = await client.query<ColumnInfo>(
    `SELECT column_name, ordinal_position, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  );

  return result.rows;
}

async function getPrimaryKeys(client: Client, table: string): Promise<string[]> {
  const regClass = `public.${table}`;
  const result = await client.query<PrimaryKeyInfo>(
    `SELECT a.attname AS column_name
     FROM pg_index i
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     WHERE i.indrelid = $1::regclass AND i.indisprimary
     ORDER BY array_position(i.indkey, a.attnum)`,
    [regClass],
  );

  return result.rows.map((row) => row.column_name);
}

async function getRowCount(client: Client, table: string): Promise<number> {
  const query = `SELECT COUNT(*)::bigint AS count FROM public.${quoteIdent(table)}`;
  const result = await client.query<RowCount>(query);
  return Number(result.rows[0]?.count ?? "0");
}

function resolveTableOrder(commonTables: string[], excludes: Set<string>): string[] {
  const commonSet = new Set(commonTables);
  const ordered: string[] = [];

  for (const table of DEFAULT_ORDER) {
    if (commonSet.has(table) && !excludes.has(table)) {
      ordered.push(table);
    }
  }

  const remaining = commonTables
    .filter((table) => !ordered.includes(table) && !excludes.has(table))
    .sort((a, b) => a.localeCompare(b));

  return [...ordered, ...remaining];
}

async function migrateTable(params: {
  source: Client;
  target: Client;
  table: string;
  columns: string[];
  jsonColumns: Set<string>;
  primaryKeys: string[];
  batchSize: number;
  sourceCount: number;
}): Promise<void> {
  const {
    source,
    target,
    table,
    columns,
    jsonColumns,
    primaryKeys,
    batchSize,
    sourceCount,
  } = params;

  if (columns.length === 0) {
    console.log(`  - SKIP ${table}: no common columns`);
    return;
  }

  const quotedColumns = columns.map(quoteIdent).join(", ");
  const orderColumns = (primaryKeys.length > 0 ? primaryKeys : [columns[0]]).map(quoteIdent).join(", ");

  const conflictKeys = primaryKeys.filter((key) => columns.includes(key));
  const updatableColumns = columns.filter((column) => !conflictKeys.includes(column));

  let conflictClause = "";
  if (conflictKeys.length > 0) {
    if (updatableColumns.length === 0) {
      conflictClause = ` ON CONFLICT (${conflictKeys.map(quoteIdent).join(", ")}) DO NOTHING`;
    } else {
      conflictClause = ` ON CONFLICT (${conflictKeys.map(quoteIdent).join(", ")}) DO UPDATE SET ${updatableColumns
        .map((column) => `${quoteIdent(column)} = EXCLUDED.${quoteIdent(column)}`)
        .join(", ")}`;
    }
  }

  let offset = 0;
  let processed = 0;

  while (processed < sourceCount) {
    const selectSql = `SELECT ${quotedColumns} FROM public.${quoteIdent(table)} ORDER BY ${orderColumns} LIMIT $1 OFFSET $2`;
    const selectResult = await source.query<Record<string, unknown>>(selectSql, [batchSize, offset]);

    const rows = selectResult.rows;
    if (rows.length === 0) {
      break;
    }

    const valuePlaceholders: string[] = [];
    const values: unknown[] = [];

    rows.forEach((row, rowIndex) => {
      const placeholders: string[] = [];
      columns.forEach((column, columnIndex) => {
        const paramIndex = rowIndex * columns.length + columnIndex + 1;
        placeholders.push(`$${paramIndex}`);
        const rawValue = row[column];
        if (jsonColumns.has(column) && rawValue !== null && rawValue !== undefined) {
          values.push(JSON.stringify(rawValue));
        } else {
          values.push(rawValue);
        }
      });
      valuePlaceholders.push(`(${placeholders.join(", ")})`);
    });

    const insertSql = `INSERT INTO public.${quoteIdent(table)} (${quotedColumns}) VALUES ${valuePlaceholders.join(", ")}${conflictClause}`;

    await target.query(insertSql, values);

    processed += rows.length;
    offset += rows.length;

    if (processed % (batchSize * 5) === 0 || processed >= sourceCount) {
      console.log(`  - ${table}: ${processed}/${sourceCount}`);
    }
  }
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));

  const source = createClient(options.sourceUrl, "legacy-db-source");
  const target = createClient(options.targetUrl, "legacy-db-target");

  await source.connect();
  await target.connect();

  await source.query("SET statement_timeout TO 0");
  await target.query("SET statement_timeout TO 0");

  try {
    const sourceTables = await getTableNames(source);
    const targetTables = await getTableNames(target);

    const sourceSet = new Set(sourceTables);
    const targetSet = new Set(targetTables);

    const onlySource = sourceTables.filter((table) => !targetSet.has(table));
    const onlyTarget = targetTables.filter((table) => !sourceSet.has(table));

    const commonTables = sourceTables.filter((table) => targetSet.has(table));
    const tableOrder = resolveTableOrder(commonTables, options.excludeTables);

    console.log("=== Legacy DB Migration ===");
    console.log(`Mode: ${options.execute ? "EXECUTE" : "DRY RUN"}`);
    console.log(`Batch size: ${options.batchSize}`);
    console.log(`Source tables: ${sourceTables.length}`);
    console.log(`Target tables: ${targetTables.length}`);
    console.log(`Common tables: ${commonTables.length}`);
    if (onlySource.length > 0) {
      console.log(`Only in source: ${onlySource.join(", ")}`);
    }
    if (onlyTarget.length > 0) {
      console.log(`Only in target: ${onlyTarget.join(", ")}`);
    }
    if (options.excludeTables.size > 0) {
      console.log(`Excluded tables: ${Array.from(options.excludeTables).join(", ")}`);
    }

    for (const table of tableOrder) {
      const sourceColumns = await getColumns(source, table);
      const targetColumns = await getColumns(target, table);

      const sourceColumnNames = sourceColumns.map((column) => column.column_name);
      const targetColumnSet = new Set(targetColumns.map((column) => column.column_name));
      const targetColumnsByName = new Map(
        targetColumns.map((column) => [column.column_name, column]),
      );

      const commonColumns = sourceColumnNames.filter((column) => targetColumnSet.has(column));
      const sourceOnlyColumns = sourceColumnNames.filter((column) => !targetColumnSet.has(column));
      const targetOnlyColumns = targetColumns
        .map((column) => column.column_name)
        .filter((column) => !sourceColumnNames.includes(column));

      const sourceCount = await getRowCount(source, table);
      const targetCountBefore = await getRowCount(target, table);
      const primaryKeys = await getPrimaryKeys(target, table);
      const jsonColumns = new Set(
        commonColumns.filter((column) => {
          const info = targetColumnsByName.get(column);
          return info?.data_type === "json" || info?.data_type === "jsonb";
        }),
      );

      console.log(`\n[${table}] src=${sourceCount} dstBefore=${targetCountBefore}`);
      if (primaryKeys.length > 0) {
        console.log(`  - Primary keys: ${primaryKeys.join(", ")}`);
      }
      if (sourceOnlyColumns.length > 0) {
        console.log(`  - Source-only columns (ignored): ${sourceOnlyColumns.join(", ")}`);
      }
      if (targetOnlyColumns.length > 0) {
        console.log(`  - Target-only columns (existing target values retained): ${targetOnlyColumns.join(", ")}`);
      }

      if (!options.execute) {
        continue;
      }

      await migrateTable({
        source,
        target,
        table,
        columns: commonColumns,
        jsonColumns,
        primaryKeys,
        batchSize: options.batchSize,
        sourceCount,
      });

      const targetCountAfter = await getRowCount(target, table);
      console.log(`  - Completed ${table}: dstAfter=${targetCountAfter}`);
    }

    console.log("\nMigration flow completed.");
    if (!options.execute) {
      console.log("Dry run only. Re-run with --execute to copy rows.");
    }
  } finally {
    await source.end();
    await target.end();
  }
}

main().catch((error) => {
  console.error("Migration failed:", error);
  process.exit(1);
});
