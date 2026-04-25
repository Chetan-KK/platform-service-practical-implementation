import { Client, type ClientConfig } from "pg";

type CliOptions = {
  sourceUrl: string;
  targetUrl: string;
  excludeTables: Set<string>;
};

type TableRow = {
  tablename: string;
};

type ColumnInfo = {
  column_name: string;
  data_type: string;
};

type CountRow = {
  count: string;
};

type DigestRow = {
  digest: string | null;
};

type TemporalBounds = Record<string, { min: string | null; max: string | null }>;

const IGNORED_TABLES = new Set(["_prisma_migrations"]);

const TEMPORAL_DATA_TYPES = new Set([
  "date",
  "time without time zone",
  "time with time zone",
  "timestamp without time zone",
  "timestamp with time zone",
]);

const EMPTY_MD5 = "d41d8cd98f00b204e9800998ecf8427e";

function parseCliArgs(args: string[]): CliOptions {
  const options = new Map<string, string>();

  for (const arg of args) {
    if (!arg.startsWith("--")) {
      continue;
    }

    const [key, value] = arg.slice(2).split("=", 2);
    if (value !== undefined) {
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
  const result = await client.query<TableRow>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
  );

  return result.rows
    .map((row) => row.tablename)
    .filter((table) => !IGNORED_TABLES.has(table));
}

async function getColumns(client: Client, table: string): Promise<ColumnInfo[]> {
  const result = await client.query<ColumnInfo>(
    `SELECT column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1
     ORDER BY ordinal_position`,
    [table],
  );
  return result.rows;
}

async function getPrimaryKeys(client: Client, table: string): Promise<string[]> {
  const regClass = `public.${table}`;
  const result = await client.query<{ column_name: string }>(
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
  const result = await client.query<CountRow>(query);
  return Number(result.rows[0]?.count ?? "0");
}

async function getDigest(
  client: Client,
  table: string,
  digestColumns: string[],
  orderColumns: string[],
): Promise<string> {
  if (digestColumns.length === 0) {
    return EMPTY_MD5;
  }

  const selectColumns = digestColumns.map(quoteIdent).join(", ");
  const orderClause = orderColumns.map(quoteIdent).join(", ");

  const query = `
    SELECT COALESCE(MD5(string_agg(MD5(row_to_json(t)::text), '' ORDER BY ${orderClause})), MD5('')) AS digest
    FROM (
      SELECT ${selectColumns}
      FROM public.${quoteIdent(table)}
      ORDER BY ${orderClause}
    ) t
  `;

  const result = await client.query<DigestRow>(query);
  return result.rows[0]?.digest ?? EMPTY_MD5;
}

async function getPrimaryKeyValues(
  client: Client,
  table: string,
  keyColumns: string[],
  orderColumns: string[],
): Promise<Set<string>> {
  if (keyColumns.length === 0) {
    return new Set();
  }

  const selectColumns = keyColumns.map(quoteIdent).join(", ");
  const orderClause = orderColumns.map(quoteIdent).join(", ");
  const query = `SELECT ${selectColumns} FROM public.${quoteIdent(table)} ORDER BY ${orderClause}`;
  const result = await client.query<Record<string, unknown>>(query);

  const values = new Set<string>();
  for (const row of result.rows) {
    const key = JSON.stringify(keyColumns.map((column) => row[column]));
    values.add(key);
  }

  return values;
}

function diffKeys(sourceKeys: Set<string>, targetKeys: Set<string>): {
  missingInTarget: string[];
  extraInTarget: string[];
} {
  const missingInTarget = Array.from(sourceKeys).filter((key) => !targetKeys.has(key));
  const extraInTarget = Array.from(targetKeys).filter((key) => !sourceKeys.has(key));

  return {
    missingInTarget,
    extraInTarget,
  };
}

async function getTemporalBounds(
  client: Client,
  table: string,
  columns: ColumnInfo[],
  commonColumnSet: Set<string>,
): Promise<TemporalBounds> {
  const temporalColumns = columns
    .filter((column) => commonColumnSet.has(column.column_name))
    .filter((column) => TEMPORAL_DATA_TYPES.has(column.data_type));

  if (temporalColumns.length === 0) {
    return {};
  }

  const projections = temporalColumns
    .map((column) => {
      const minAlias = `min_${column.column_name}`;
      const maxAlias = `max_${column.column_name}`;
      return `MIN(${quoteIdent(column.column_name)})::text AS ${quoteIdent(minAlias)}, MAX(${quoteIdent(column.column_name)})::text AS ${quoteIdent(maxAlias)}`;
    })
    .join(", ");

  const query = `SELECT ${projections} FROM public.${quoteIdent(table)}`;
  const result = await client.query<Record<string, string | null>>(query);
  const row = result.rows[0] ?? {};

  const bounds: TemporalBounds = {};
  for (const column of temporalColumns) {
    const minAlias = `min_${column.column_name}`;
    const maxAlias = `max_${column.column_name}`;
    bounds[column.column_name] = {
      min: row[minAlias] ?? null,
      max: row[maxAlias] ?? null,
    };
  }

  return bounds;
}

function compareTemporalBounds(source: TemporalBounds, target: TemporalBounds): string[] {
  const allColumns = Array.from(new Set([...Object.keys(source), ...Object.keys(target)])).sort((a, b) =>
    a.localeCompare(b),
  );

  const mismatches: string[] = [];
  for (const column of allColumns) {
    const s = source[column] ?? { min: null, max: null };
    const t = target[column] ?? { min: null, max: null };
    if (s.min !== t.min || s.max !== t.max) {
      mismatches.push(
        `${column} src[min=${s.min ?? "null"}, max=${s.max ?? "null"}] dst[min=${t.min ?? "null"}, max=${t.max ?? "null"}]`,
      );
    }
  }

  return mismatches;
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));

  const source = createClient(options.sourceUrl, "legacy-db-verify-source");
  const target = createClient(options.targetUrl, "legacy-db-verify-target");

  await source.connect();
  await target.connect();

  await source.query("SET statement_timeout TO 0");
  await target.query("SET statement_timeout TO 0");

  try {
    const sourceTables = await getTableNames(source);
    const targetTables = await getTableNames(target);
    const sourceSet = new Set(sourceTables);
    const targetSet = new Set(targetTables);

    const commonTables = sourceTables
      .filter((table) => targetSet.has(table))
      .filter((table) => !options.excludeTables.has(table))
      .sort((a, b) => a.localeCompare(b));

    const onlySource = sourceTables.filter((table) => !targetSet.has(table));
    const onlyTarget = targetTables.filter((table) => !sourceSet.has(table));

    console.log("=== Legacy DB Second-Level Integrity Verification ===");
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

    const mismatchedTables: string[] = [];

    for (const table of commonTables) {
      const sourceColumns = await getColumns(source, table);
      const targetColumns = await getColumns(target, table);

      const sourceColumnNames = sourceColumns.map((column) => column.column_name);
      const targetColumnSet = new Set(targetColumns.map((column) => column.column_name));
      const commonColumns = sourceColumnNames.filter((column) => targetColumnSet.has(column));
      const commonColumnSet = new Set(commonColumns);

      const primaryKeys = await getPrimaryKeys(target, table);
      const digestOrderColumns =
        primaryKeys.filter((column) => commonColumnSet.has(column)).length > 0
          ? primaryKeys.filter((column) => commonColumnSet.has(column))
          : commonColumns.slice(0, 1);

      const digestPkColumns =
        primaryKeys.filter((column) => commonColumnSet.has(column)).length > 0
          ? primaryKeys.filter((column) => commonColumnSet.has(column))
          : digestOrderColumns;

      const sourceCount = await getRowCount(source, table);
      const targetCount = await getRowCount(target, table);

      const [sourcePkDigest, targetPkDigest] = await Promise.all([
        getDigest(source, table, digestPkColumns, digestOrderColumns),
        getDigest(target, table, digestPkColumns, digestOrderColumns),
      ]);

      const [sourceRowDigest, targetRowDigest] = await Promise.all([
        getDigest(source, table, commonColumns, digestOrderColumns),
        getDigest(target, table, commonColumns, digestOrderColumns),
      ]);

      const [sourceTemporal, targetTemporal] = await Promise.all([
        getTemporalBounds(source, table, sourceColumns, commonColumnSet),
        getTemporalBounds(target, table, targetColumns, commonColumnSet),
      ]);

      const temporalMismatches = compareTemporalBounds(sourceTemporal, targetTemporal);

      const countMatch = sourceCount === targetCount;
      const pkMatch = sourcePkDigest === targetPkDigest;
      const rowMatch = sourceRowDigest === targetRowDigest;
      const temporalMatch = temporalMismatches.length === 0;

      const ok = countMatch && pkMatch && rowMatch && temporalMatch;
      if (!ok) {
        mismatchedTables.push(table);
      }

      console.log(`\n[${table}] ${ok ? "PASS" : "FAIL"}`);
      console.log(`  - rowCount: src=${sourceCount} dst=${targetCount} ${countMatch ? "(match)" : "(mismatch)"}`);
      console.log(`  - pkDigest: ${pkMatch ? "match" : "mismatch"}`);
      console.log(`  - rowDigest: ${rowMatch ? "match" : "mismatch"}`);
      console.log(`  - temporalBounds: ${temporalMatch ? "match" : "mismatch"}`);
      if (!temporalMatch) {
        for (const mismatch of temporalMismatches) {
          console.log(`    * ${mismatch}`);
        }
      }

      if ((!countMatch || !pkMatch) && digestPkColumns.length > 0) {
        const [sourceKeys, targetKeys] = await Promise.all([
          getPrimaryKeyValues(source, table, digestPkColumns, digestOrderColumns),
          getPrimaryKeyValues(target, table, digestPkColumns, digestOrderColumns),
        ]);
        const { missingInTarget, extraInTarget } = diffKeys(sourceKeys, targetKeys);

        if (missingInTarget.length > 0) {
          console.log(`  - missingInTarget keys: ${missingInTarget.slice(0, 10).join(", ")}`);
        }
        if (extraInTarget.length > 0) {
          console.log(`  - extraInTarget keys: ${extraInTarget.slice(0, 10).join(", ")}`);
        }
      }
    }

    console.log("\n=== Verification Summary ===");
    console.log(`Tables checked: ${commonTables.length}`);
    console.log(`Tables passed: ${commonTables.length - mismatchedTables.length}`);
    console.log(`Tables failed: ${mismatchedTables.length}`);

    if (mismatchedTables.length > 0) {
      console.log(`Failed tables: ${mismatchedTables.join(", ")}`);
      throw new Error("Integrity verification detected mismatches.");
    }

    console.log("All per-table integrity checks passed.");
  } finally {
    await source.end();
    await target.end();
  }
}

main().catch((error) => {
  console.error("Verification failed:", error);
  process.exit(1);
});
