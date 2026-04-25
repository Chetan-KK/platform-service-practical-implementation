import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

type CliOptions = {
  oldBaseUrl: string;
  menuUrl: string;
  coreUrl: string;
  outputDir: string;
  timeoutMs: number;
};

type FixtureUser = {
  id: string;
  email: string;
  role: string;
  subdomain: string | null;
};

type FixtureFoodItem = {
  id: string;
  name: string;
  owner_id: string;
};

type HttpObservation = {
  status: number;
  topLevelKeys: string[];
  bodyPreview: string;
  parsedBody: unknown;
  error?: string;
};

type DebugResult = {
  label: string;
  service: "old" | "new";
  method: string;
  endpoint: string;
  payloadStyle: "legacy" | "camel" | "none";
  observation: HttpObservation;
};

type TokenPayload = {
  token: string;
};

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

  const timeoutMsRaw = options.get("timeout-ms") ?? "12000";
  const timeoutMs = Number(timeoutMsRaw);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid --timeout-ms value: ${timeoutMsRaw}`);
  }

  return {
    oldBaseUrl: (options.get("old-base-url") ?? "http://localhost:3900").replace(/\/+$/, ""),
    menuUrl: (options.get("menu-url") ?? "http://localhost:3003").replace(/\/+$/, ""),
    coreUrl: (options.get("core-url") ?? "http://localhost:3010").replace(/\/+$/, ""),
    outputDir:
      options.get("output-dir") ??
      "c:/development/new-restronearme-backend-implementation/reports",
    timeoutMs,
  };
}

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

async function loadOwnerFixture(databaseUrl: string): Promise<FixtureUser> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const result = await client.query<FixtureUser>(`
      SELECT id, email, role, subdomain
      FROM users
      WHERE role = 'OWNER'
        AND is_active = true
        AND "isEmailVerified" = true
      ORDER BY "updatedAt" DESC NULLS LAST
      LIMIT 1
    `);

    if (result.rows.length === 0) {
      throw new Error("No active verified OWNER user found for combo debug run");
    }

    return result.rows[0];
  } finally {
    await client.end();
  }
}

async function loadOwnerFoodItem(databaseUrl: string, ownerId: string): Promise<FixtureFoodItem> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const result = await client.query<FixtureFoodItem>(
      `
        SELECT id, name, owner_id
        FROM food_items
        WHERE owner_id = $1
        ORDER BY "updatedAt" DESC NULLS LAST
        LIMIT 1
      `,
      [ownerId],
    );

    if (result.rows.length === 0) {
      throw new Error("No food item found for fixture owner; combo debug run cannot proceed");
    }

    return result.rows[0];
  } finally {
    await client.end();
  }
}

async function issueToken(coreUrl: string, fixture: FixtureUser): Promise<string> {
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
      capabilities: [
        "core.access",
        "catalog.manage",
        "menu.access",
        "billing.access",
        "captain.access",
      ],
    }),
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Failed to issue token: ${response.status} ${text}`);
  }

  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Token issuer returned invalid JSON payload");
  }

  const token = (parsed as TokenPayload).token;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("Token issuer response missing token field");
  }

  return token;
}

async function requestWithAuth(
  baseUrl: string,
  method: string,
  endpointPath: string,
  token: string,
  subdomain: string,
  syntheticIp: string,
  timeoutMs: number,
  body?: unknown,
): Promise<HttpObservation> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(`${baseUrl}${endpointPath}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "X-Restaurant-Subdomain": subdomain,
        "X-Forwarded-For": syntheticIp,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });

    const rawText = await response.text();

    let parsedBody: unknown = null;
    let topLevelKeys: string[] = [];
    if (rawText.trim()) {
      try {
        parsedBody = JSON.parse(rawText) as unknown;
        if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
          topLevelKeys = Object.keys(parsedBody).sort((a, b) => a.localeCompare(b));
        }
      } catch {
        parsedBody = null;
      }
    }

    return {
      status: response.status,
      topLevelKeys,
      bodyPreview: rawText.slice(0, 800),
      parsedBody,
    };
  } catch (error) {
    return {
      status: 0,
      topLevelKeys: [],
      bodyPreview: "",
      parsedBody: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractComboId(observation: HttpObservation): string | null {
  const body = observation.parsedBody;
  if (!body || typeof body !== "object") {
    return null;
  }

  const obj = body as Record<string, unknown>;
  if (obj.combo && typeof obj.combo === "object") {
    const comboId = (obj.combo as Record<string, unknown>).id;
    if (typeof comboId === "string") {
      return comboId;
    }
  }

  return null;
}

function toMarkdownReport(
  generatedAt: string,
  fixture: FixtureUser,
  foodItem: FixtureFoodItem,
  results: DebugResult[],
): string {
  const lines: string[] = [];
  lines.push("# Runtime Auth Combo Debug Audit");
  lines.push("");
  lines.push(`Generated At: ${generatedAt}`);
  lines.push(`Fixture Owner: ${maskEmail(fixture.email)} (${fixture.subdomain ?? "no-subdomain"})`);
  lines.push(`Fixture Food Item: ${foodItem.id} (${foodItem.name})`);
  lines.push("");
  lines.push("## Requests");
  lines.push("");

  for (const item of results) {
    lines.push(
      `- ${item.label} | ${item.service.toUpperCase()} ${item.method} ${item.endpoint} | payload=${item.payloadStyle} | status=${item.observation.status} | keys=[${item.observation.topLevelKeys.join(",")}]`,
    );
  }

  lines.push("");
  lines.push("## Error Previews");
  lines.push("");

  const interesting = results.filter((r) => r.observation.status >= 400 || r.observation.status === 0);
  if (interesting.length === 0) {
    lines.push("- None");
  } else {
    for (const item of interesting) {
      lines.push(`- ${item.label}: ${item.observation.bodyPreview || item.observation.error || "(no preview)"}`);
    }
  }

  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push("- Local-only authenticated debug run.");
  lines.push("- Synthetic X-Forwarded-For values were used to avoid stale rate-limit buckets.");
  lines.push("- New combos created during this run are deleted best-effort.");

  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  const fixture = await loadOwnerFixture(databaseUrl);
  const foodItem = await loadOwnerFoodItem(databaseUrl, fixture.id);
  const token = await issueToken(options.coreUrl, fixture);
  const subdomain = fixture.subdomain ?? "demo";

  const results: DebugResult[] = [];
  let requestIndex = 0;
  const nextIp = (): string => {
    requestIndex += 1;
    return `10.40.${Math.floor(requestIndex / 250)}.${(requestIndex % 250) + 1}`;
  };

  const unique = Date.now().toString(36);
  const oldComboName = `Combo Debug Old ${unique}`;
  const oldComboNameCamel = `Combo Debug Old Camel ${unique}`;
  const newComboName = `Combo Debug New ${unique}`;

  let oldCreatedComboId: string | null = null;
  let newCreatedComboId: string | null = null;

  try {
    const [oldGet, newGet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "GET",
        "/api/combos",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "GET",
        "/api/combos",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push({
      label: "combos.list",
      service: "old",
      method: "GET",
      endpoint: "/api/combos",
      payloadStyle: "none",
      observation: oldGet,
    });
    results.push({
      label: "combos.list",
      service: "new",
      method: "GET",
      endpoint: "/api/combos",
      payloadStyle: "none",
      observation: newGet,
    });

    const oldCreateLegacy = await requestWithAuth(
      options.oldBaseUrl,
      "POST",
      "/api/combos",
      token,
      subdomain,
      nextIp(),
      options.timeoutMs,
      {
        name: oldComboName,
        description: "Legacy payload combo debug",
        price: 199,
        is_active: true,
        items: [{ food_item_id: foodItem.id, quantity: 1 }],
      },
    );

    results.push({
      label: "combos.create",
      service: "old",
      method: "POST",
      endpoint: "/api/combos",
      payloadStyle: "legacy",
      observation: oldCreateLegacy,
    });
    oldCreatedComboId = extractComboId(oldCreateLegacy);

    const oldCreateCamel = await requestWithAuth(
      options.oldBaseUrl,
      "POST",
      "/api/combos",
      token,
      subdomain,
      nextIp(),
      options.timeoutMs,
      {
        name: oldComboNameCamel,
        description: "Camel payload combo debug",
        price: 199,
        isActive: true,
        items: [{ foodItemId: foodItem.id, quantity: 1 }],
      },
    );

    results.push({
      label: "combos.create",
      service: "old",
      method: "POST",
      endpoint: "/api/combos",
      payloadStyle: "camel",
      observation: oldCreateCamel,
    });

    const newCreateCamel = await requestWithAuth(
      options.menuUrl,
      "POST",
      "/api/combos",
      token,
      subdomain,
      nextIp(),
      options.timeoutMs,
      {
        name: newComboName,
        description: "New menu combo debug",
        price: 199,
        isActive: true,
        items: [{ foodItemId: foodItem.id, quantity: 1 }],
      },
    );

    results.push({
      label: "combos.create",
      service: "new",
      method: "POST",
      endpoint: "/api/combos",
      payloadStyle: "camel",
      observation: newCreateCamel,
    });
    newCreatedComboId = extractComboId(newCreateCamel);
  } finally {
    if (oldCreatedComboId) {
      await requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        `/api/combos/${oldCreatedComboId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    if (newCreatedComboId) {
      await requestWithAuth(
        options.menuUrl,
        "DELETE",
        `/api/combos/${newCreatedComboId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
  }

  fs.mkdirSync(options.outputDir, { recursive: true });
  const generatedAt = new Date().toISOString();

  const jsonOut = path.join(options.outputDir, "runtime-auth-combo-debug-audit.json");
  const mdOut = path.join(options.outputDir, "runtime-auth-combo-debug-audit.md");

  fs.writeFileSync(
    jsonOut,
    JSON.stringify(
      {
        generatedAt,
        fixture: {
          role: fixture.role,
          emailMasked: maskEmail(fixture.email),
          subdomain: fixture.subdomain,
          ownerId: fixture.id,
        },
        foodItem,
        options: {
          oldBaseUrl: options.oldBaseUrl,
          menuUrl: options.menuUrl,
          coreUrl: options.coreUrl,
          timeoutMs: options.timeoutMs,
        },
        results,
      },
      null,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(mdOut, toMarkdownReport(generatedAt, fixture, foodItem, results), "utf8");

  // eslint-disable-next-line no-console
  console.log("Runtime auth combo debug audit generated:");
  // eslint-disable-next-line no-console
  console.log(`- ${jsonOut}`);
  // eslint-disable-next-line no-console
  console.log(`- ${mdOut}`);
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error("runtime-auth-combo-debug-audit failed:", error);
  process.exit(1);
});
