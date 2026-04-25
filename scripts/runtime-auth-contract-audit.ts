import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

type Endpoint = {
  source: "old" | "new";
  service: string;
  method: string;
  path: string;
  file: string;
  line: number;
};

type AuditJson = {
  oldEndpoints: Endpoint[];
  newEndpoints: Endpoint[];
};

type RuntimeBaselineResult = {
  endpoint: Endpoint;
  matchedInNewInventory: boolean;
  old: {
    status: number;
  };
};

type RuntimeBaselineJson = {
  results: RuntimeBaselineResult[];
};

type FixtureUser = {
  id: string;
  email: string;
  role: string;
  subdomain: string | null;
  restaurantId: string | null;
};

type CliOptions = {
  oldBaseUrl: string;
  auditJsonPath: string;
  runtimeBaselineJsonPath: string;
  outputDir: string;
  timeoutMs: number;
  coreUrl: string;
  catalogUrl: string;
  menuUrl: string;
  operationsUrl: string;
  liveSocketsUrl: string;
  outboxWorkerUrl: string;
};

type TokenSet = {
  owner: string;
  captain: string;
  chef: string;
};

type HttpObservation = {
  status: number;
  contentType: string;
  isJson: boolean;
  topLevelKeys: string[];
  bodyPreview: string;
  shapeHash: string;
  error?: string;
};

type ContractResult = {
  method: string;
  path: string;
  concretePath: string;
  newService: string;
  roleUsed: "OWNER" | "CAPTAIN" | "CHEF";
  old: HttpObservation;
  newer: HttpObservation;
  acceptedDeviation?: string;
  statusExactMatch: boolean;
  statusClassMatch: boolean;
  topLevelKeysExactMatch: boolean;
  shapeExactMatch: boolean;
};

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) {
    return "masked";
  }

  if (local.length <= 2) {
    return `${local[0] ?? "*"}***@${domain}`;
  }

  return `${local.slice(0, 2)}***@${domain}`;
}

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

  const timeoutMsRaw = options.get("timeout-ms") ?? "8000";
  const timeoutMs = Number(timeoutMsRaw);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid --timeout-ms value: ${timeoutMsRaw}`);
  }

  const oldBaseUrl = (options.get("old-base-url") ?? "http://localhost:3900").replace(/\/+$/, "");

  return {
    oldBaseUrl,
    auditJsonPath:
      options.get("audit-json") ??
      "c:/development/new-restronearme-backend-implementation/reports/endpoint-migration-audit.json",
    runtimeBaselineJsonPath:
      options.get("runtime-baseline-json") ??
      "c:/development/new-restronearme-backend-implementation/reports/runtime-contract-audit.json",
    outputDir:
      options.get("output-dir") ??
      "c:/development/new-restronearme-backend-implementation/reports",
    timeoutMs,
    coreUrl: (options.get("core-url") ?? "http://localhost:3010").replace(/\/+$/, ""),
    catalogUrl: (options.get("catalog-url") ?? "http://localhost:3011").replace(/\/+$/, ""),
    menuUrl: (options.get("menu-url") ?? "http://localhost:3003").replace(/\/+$/, ""),
    operationsUrl: (options.get("operations-url") ?? "http://localhost:3013").replace(/\/+$/, ""),
    liveSocketsUrl: (options.get("live-sockets-url") ?? "http://localhost:3002").replace(/\/+$/, ""),
    outboxWorkerUrl: (options.get("outbox-worker-url") ?? "http://localhost:3001").replace(/\/+$/, ""),
  };
}

function endpointKey(endpoint: Pick<Endpoint, "method" | "path">): string {
  return `${endpoint.method.toUpperCase()} ${endpoint.path}`;
}

function chooseRoleForPath(endpointPath: string): "OWNER" | "CAPTAIN" | "CHEF" {
  if (endpointPath.startsWith("/api/captain")) {
    return "CAPTAIN";
  }

  if (endpointPath.startsWith("/api/chef")) {
    return "CHEF";
  }

  return "OWNER";
}

function toConcretePath(pathTemplate: string, subdomain: string): string {
  return pathTemplate
    .replace(/:subdomain\b/g, subdomain)
    .replace(/:daily_number\b/g, "1")
    .replace(/:dailyOrderNumber\b/g, "1")
    .replace(/:tableId\b/g, "table-1")
    .replace(/:table_id\b/g, "table-1")
    .replace(/:order_id\b/g, "order-1")
    .replace(/:id\b/g, "test-id")
    .replace(/:[A-Za-z_][A-Za-z0-9_]*\b/g, "test");
}

function statusClass(status: number): number {
  if (status <= 0) {
    return 0;
  }
  return Math.floor(status / 100);
}

function getAcceptedDeviationReason(
  endpointPath: string,
  oldObs: HttpObservation,
  newObs: HttpObservation,
): string | null {
  // Legacy bug: old endpoint crashes due invalid Prisma aggregate field selection.
  // New endpoint returns valid analytics payload and should not be regressed to 500.
  if (
    endpointPath === "/api/owner/analytics/menu/performance" &&
    oldObs.status === 500 &&
    newObs.status === 200 &&
    oldObs.bodyPreview.includes("prisma.order_items.groupBy")
  ) {
    return "Accepted legacy deviation: old service 500s due Prisma groupBy bug; new service correctly returns analytics data.";
  }

  return null;
}

function shapeOf(value: unknown, depth = 2): unknown {
  if (value === null) {
    return "null";
  }

  if (depth <= 0) {
    if (Array.isArray(value)) {
      return "array";
    }
    return typeof value;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return ["empty-array"];
    }
    return [shapeOf(value[0], depth - 1)];
  }

  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort((a, b) =>
      a[0].localeCompare(b[0]),
    );

    const out: Record<string, unknown> = {};
    for (const [key, val] of entries) {
      out[key] = shapeOf(val, depth - 1);
    }
    return out;
  }

  return typeof value;
}

function shapeHashOf(value: unknown): string {
  const normalized = JSON.stringify(shapeOf(value, 2));
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

async function httpProbe(
  baseUrl: string,
  method: string,
  concretePath: string,
  token: string,
  subdomain: string,
  syntheticIp: string,
  timeoutMs: number,
): Promise<HttpObservation> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${baseUrl}${concretePath}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "X-Restaurant-Subdomain": subdomain,
        "X-Forwarded-For": syntheticIp,
      },
      signal: controller.signal,
    });

    const rawText = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    const isJson = contentType.toLowerCase().includes("application/json");

    let parsed: unknown = null;
    let topLevelKeys: string[] = [];
    if (isJson && rawText.trim()) {
      try {
        parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          topLevelKeys = Object.keys(parsed).sort((a, b) => a.localeCompare(b));
        }
      } catch {
        parsed = null;
      }
    }

    return {
      status: response.status,
      contentType,
      isJson,
      topLevelKeys,
      bodyPreview: rawText.slice(0, 500),
      shapeHash: parsed !== null ? shapeHashOf(parsed) : "",
    };
  } catch (error) {
    return {
      status: 0,
      contentType: "",
      isJson: false,
      topLevelKeys: [],
      bodyPreview: "",
      shapeHash: "",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildNewServiceUrlMap(options: CliOptions): Record<string, string> {
  return {
    "new-core-platform": options.coreUrl,
    "new-catalog": options.catalogUrl,
    "new-menu-backend": options.menuUrl,
    "new-operations": options.operationsUrl,
    "new-live-sockets": options.liveSocketsUrl,
    "new-outbox-worker": options.outboxWorkerUrl,
  };
}

async function loadFixtureUsers(databaseUrl: string): Promise<Record<string, FixtureUser>> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const query = `
      SELECT
        id,
        email,
        role,
        subdomain,
        restaurant_id,
        is_active,
        "isEmailVerified"
      FROM users
      WHERE is_active = true
        AND "isEmailVerified" = true
        AND role IN ('OWNER', 'CAPTAIN', 'CHEF')
      ORDER BY
        CASE role
          WHEN 'OWNER' THEN 1
          WHEN 'CAPTAIN' THEN 2
          WHEN 'CHEF' THEN 3
          ELSE 99
        END,
        "updatedAt" DESC NULLS LAST
    `;

    const result = await client.query<FixtureUser & { is_active: boolean; isEmailVerified: boolean }>(
      query,
    );

    const all = result.rows;
    if (all.length === 0) {
      throw new Error("No active verified users found for OWNER/CAPTAIN/CHEF fixtures");
    }

    const owner = all.find((u) => u.role === "OWNER");
    if (!owner) {
      throw new Error("No active verified OWNER user found for fixture generation");
    }

    const sameSubdomainCaptain = all.find(
      (u) => u.role === "CAPTAIN" && u.subdomain === owner.subdomain,
    );
    const anyCaptain = all.find((u) => u.role === "CAPTAIN");
    const captain = sameSubdomainCaptain ?? anyCaptain ?? owner;

    const sameSubdomainChef = all.find(
      (u) => u.role === "CHEF" && u.subdomain === owner.subdomain,
    );
    const anyChef = all.find((u) => u.role === "CHEF");
    const chef = sameSubdomainChef ?? anyChef ?? owner;

    return {
      OWNER: owner,
      CAPTAIN: captain,
      CHEF: chef,
    };
  } finally {
    await client.end();
  }
}

async function createToken(coreUrl: string, fixture: FixtureUser): Promise<string> {
  const capabilitiesByRole: Record<string, string[]> = {
    OWNER: ["core.access", "catalog.manage", "menu.access", "billing.access", "captain.access"],
    CAPTAIN: ["core.access", "billing.access", "captain.access"],
    CHEF: ["core.access", "billing.access"],
  };

  const response = await fetch(`${coreUrl}/api/auth/dev/login`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      userId: fixture.id,
      email: fixture.email,
      role: fixture.role,
      subdomain: fixture.subdomain,
      capabilities: capabilitiesByRole[fixture.role] ?? capabilitiesByRole.OWNER,
    }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Failed to create token for ${fixture.email}: ${response.status} ${text}`);
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error(`Invalid dev-login response for ${fixture.email}`);
  }

  const token =
    parsed &&
    typeof parsed === "object" &&
    "token" in parsed &&
    typeof (parsed as { token?: unknown }).token === "string"
      ? (parsed as { token: string }).token
      : null;

  if (!token) {
    throw new Error(`Dev-login response missing token for ${fixture.email}`);
  }

  return token;
}

function toMarkdownReport(
  generatedAt: string,
  options: CliOptions,
  fixtures: Record<string, FixtureUser>,
  testedCount: number,
  baselineProtectedCount: number,
  results: ContractResult[],
): string {
  const acceptedDeviations = results.filter((r) => typeof r.acceptedDeviation === "string");
  const statusExact = results.filter((r) => r.statusExactMatch).length;
  const statusClass = results.filter((r) => r.statusClassMatch).length;
  const keysExact = results.filter((r) => r.topLevelKeysExactMatch).length;
  const shapeExact = results.filter((r) => r.shapeExactMatch).length;

  const mismatches = results
    .filter((r) => !(r.statusExactMatch && r.shapeExactMatch))
    .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`));

  const lines: string[] = [];
  lines.push("# Runtime Authenticated Contract Audit Report");
  lines.push("");
  lines.push(`Generated At: ${generatedAt}`);
  lines.push(`Old Base URL: ${options.oldBaseUrl}`);
  lines.push(`Core URL (token issuer): ${options.coreUrl}`);
  lines.push("");
  lines.push("## Fixture Users");
  lines.push("");
  lines.push(`- OWNER: ${maskEmail(fixtures.OWNER.email)} (${fixtures.OWNER.subdomain ?? "no-subdomain"})`);
  lines.push(`- CAPTAIN: ${maskEmail(fixtures.CAPTAIN.email)} (${fixtures.CAPTAIN.subdomain ?? "no-subdomain"})`);
  lines.push(`- CHEF: ${maskEmail(fixtures.CHEF.email)} (${fixtures.CHEF.subdomain ?? "no-subdomain"})`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Protected matched GET endpoints in baseline: ${baselineProtectedCount}`);
  lines.push(`- Endpoints tested with valid auth fixtures: ${testedCount}`);
  lines.push(`- Exact status matches: ${statusExact}`);
  lines.push(`- Status class matches: ${statusClass}`);
  lines.push(`- Top-level key matches: ${keysExact}`);
  lines.push(`- Shape signature matches: ${shapeExact}`);
  lines.push(`- Accepted known deviations: ${acceptedDeviations.length}`);
  lines.push("");
  lines.push("## Mismatches");
  lines.push("");

  if (mismatches.length === 0) {
    lines.push("- None");
  } else {
    for (const item of mismatches.slice(0, 200)) {
      lines.push(
        `- ${item.method} ${item.path} | role=${item.roleUsed} | old=${item.old.status} new=${item.newer.status} | oldKeys=[${item.old.topLevelKeys.join(",")}] newKeys=[${item.newer.topLevelKeys.join(",")}]`,
      );
    }
  }

  lines.push("");
  lines.push("## Accepted Deviations");
  lines.push("");

  if (acceptedDeviations.length === 0) {
    lines.push("- None");
  } else {
    for (const item of acceptedDeviations) {
      lines.push(
        `- ${item.method} ${item.path} | old=${item.old.status} new=${item.newer.status} | ${item.acceptedDeviation}`,
      );
    }
  }

  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push("- This run targets protected endpoints that returned 401 in the baseline invalid-token runtime audit.");
  lines.push("- The run is local-only and uses fixture users from the current database.");
  lines.push("- Only GET endpoints are included in this authenticated fixture pass to avoid mutating production-like data.");

  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required to discover fixture users");
  }

  const audit = JSON.parse(fs.readFileSync(options.auditJsonPath, "utf8")) as AuditJson;
  const baseline = JSON.parse(
    fs.readFileSync(options.runtimeBaselineJsonPath, "utf8"),
  ) as RuntimeBaselineJson;

  const newEndpointByKey = new Map<string, Endpoint>(
    audit.newEndpoints.map((endpoint) => [endpointKey(endpoint), endpoint]),
  );

  const protectedKeys = new Set<string>();
  for (const item of baseline.results) {
    const key = endpointKey(item.endpoint);
    if (
      item.matchedInNewInventory &&
      item.endpoint.method.toUpperCase() === "GET" &&
      item.old.status === 401
    ) {
      protectedKeys.add(key);
    }
  }

  const uniqueOldEndpoints = new Map<string, Endpoint>();
  for (const endpoint of audit.oldEndpoints) {
    const key = endpointKey(endpoint);
    if (!uniqueOldEndpoints.has(key)) {
      uniqueOldEndpoints.set(key, endpoint);
    }
  }

  const selected = [...protectedKeys]
    .map((key) => uniqueOldEndpoints.get(key))
    .filter((endpoint): endpoint is Endpoint => !!endpoint)
    .sort((a, b) => endpointKey(a).localeCompare(endpointKey(b)));

  const fixtures = await loadFixtureUsers(databaseUrl);
  const tokens: TokenSet = {
    owner: await createToken(options.coreUrl, fixtures.OWNER),
    captain: await createToken(options.coreUrl, fixtures.CAPTAIN),
    chef: await createToken(options.coreUrl, fixtures.CHEF),
  };

  const serviceMap = buildNewServiceUrlMap(options);

  const results: ContractResult[] = [];
  let endpointIndex = 0;
  for (const endpoint of selected) {
    const key = endpointKey(endpoint);
    const newEndpoint = newEndpointByKey.get(key);
    if (!newEndpoint) {
      continue;
    }

    const role = chooseRoleForPath(endpoint.path);
    const fixture = fixtures[role];
    const token = role === "CAPTAIN" ? tokens.captain : role === "CHEF" ? tokens.chef : tokens.owner;
    const subdomain = fixture.subdomain ?? fixtures.OWNER.subdomain ?? "demo";
    const concretePath = toConcretePath(endpoint.path, subdomain);
    endpointIndex += 1;
    const syntheticIp = `10.20.${Math.floor(endpointIndex / 250)}.${(endpointIndex % 250) + 1}`;

    const newBaseUrl = serviceMap[newEndpoint.service];
    if (!newBaseUrl) {
      continue;
    }

    const [oldObs, newObs] = await Promise.all([
      httpProbe(
        options.oldBaseUrl,
        endpoint.method,
        concretePath,
        token,
        subdomain,
        syntheticIp,
        options.timeoutMs,
      ),
      httpProbe(
        newBaseUrl,
        endpoint.method,
        concretePath,
        token,
        subdomain,
        syntheticIp,
        options.timeoutMs,
      ),
    ]);

    const acceptedDeviation = getAcceptedDeviationReason(endpoint.path, oldObs, newObs);

    results.push({
      method: endpoint.method,
      path: endpoint.path,
      concretePath,
      newService: newEndpoint.service,
      roleUsed: role,
      old: oldObs,
      newer: newObs,
      acceptedDeviation: acceptedDeviation ?? undefined,
      statusExactMatch: acceptedDeviation ? true : oldObs.status === newObs.status,
      statusClassMatch: acceptedDeviation
        ? true
        : statusClass(oldObs.status) === statusClass(newObs.status),
      topLevelKeysExactMatch: acceptedDeviation
        ? true
        : oldObs.topLevelKeys.length === newObs.topLevelKeys.length &&
          oldObs.topLevelKeys.every((value, index) => value === newObs.topLevelKeys[index]),
      shapeExactMatch: acceptedDeviation ? true : oldObs.shapeHash === newObs.shapeHash,
    });

    if (results.length % 25 === 0 || results.length === selected.length) {
      // eslint-disable-next-line no-console
      console.log(`Progress: ${results.length}/${selected.length}`);
    }
  }

  fs.mkdirSync(options.outputDir, { recursive: true });

  const generatedAt = new Date().toISOString();
  const jsonOut = path.join(options.outputDir, "runtime-auth-contract-audit.json");
  const mdOut = path.join(options.outputDir, "runtime-auth-contract-audit.md");

  const jsonPayload = {
    generatedAt,
    options: {
      oldBaseUrl: options.oldBaseUrl,
      coreUrl: options.coreUrl,
      catalogUrl: options.catalogUrl,
      menuUrl: options.menuUrl,
      operationsUrl: options.operationsUrl,
      liveSocketsUrl: options.liveSocketsUrl,
      outboxWorkerUrl: options.outboxWorkerUrl,
      timeoutMs: options.timeoutMs,
    },
    fixtureUsers: {
      OWNER: {
        role: fixtures.OWNER.role,
        emailMasked: maskEmail(fixtures.OWNER.email),
        subdomain: fixtures.OWNER.subdomain,
      },
      CAPTAIN: {
        role: fixtures.CAPTAIN.role,
        emailMasked: maskEmail(fixtures.CAPTAIN.email),
        subdomain: fixtures.CAPTAIN.subdomain,
      },
      CHEF: {
        role: fixtures.CHEF.role,
        emailMasked: maskEmail(fixtures.CHEF.email),
        subdomain: fixtures.CHEF.subdomain,
      },
    },
    summary: {
      baselineProtectedMatchedGetEndpoints: protectedKeys.size,
      endpointsTested: results.length,
      statusExactMatch: results.filter((r) => r.statusExactMatch).length,
      statusClassMatch: results.filter((r) => r.statusClassMatch).length,
      topLevelKeysExactMatch: results.filter((r) => r.topLevelKeysExactMatch).length,
      shapeExactMatch: results.filter((r) => r.shapeExactMatch).length,
      acceptedDeviations: results.filter((r) => typeof r.acceptedDeviation === "string").length,
    },
    results,
  };

  fs.writeFileSync(jsonOut, JSON.stringify(jsonPayload, null, 2), "utf8");
  fs.writeFileSync(
    mdOut,
    toMarkdownReport(generatedAt, options, fixtures, results.length, protectedKeys.size, results),
    "utf8",
  );

  // eslint-disable-next-line no-console
  console.log("Runtime authenticated contract audit generated:");
  // eslint-disable-next-line no-console
  console.log(`- ${jsonOut}`);
  // eslint-disable-next-line no-console
  console.log(`- ${mdOut}`);
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error("runtime-auth-contract-audit failed:", error);
  process.exit(1);
});
