import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import jwt from "jsonwebtoken";
import { Prisma, PrismaClient } from "@prisma/client";

type CliOptions = {
  databaseUrl: string;
  directUrl: string;
  apiBaseUrl: string;
  tenantCount: number;
  subdomainPrefix: string;
  fixtureTag: string;
  ownerPassword: string;
  captainPassword: string;
  captainOnlyPassword: string;
  createSampleOrders: boolean;
  mintCaptainOnlyToken: boolean;
  jwtSecret: string;
  outputPath: string;
  timeoutMs: number;
};

type PrincipalRecord = {
  id: string;
  email: string;
  role: string | null;
  subdomain: string | null;
  restaurantId: string | null;
  password: string;
};

type LoginProbe = {
  success: boolean;
  status: number;
  error?: string;
  token?: string;
};

type TenantBootstrapResult = {
  index: number;
  subdomain: string;
  owner: PrincipalRecord;
  captain: PrincipalRecord;
  captainOnly: PrincipalRecord;
  table: {
    id: string;
    tableNumber: string;
  };
  pendingOrder: {
    id: string;
    sessionId: string;
    status: string;
  } | null;
  tokens: {
    ownerLogin: LoginProbe;
    captainLogin: LoginProbe;
    captainOnlyLogin: LoginProbe;
    captainOnlySynthetic: LoginProbe;
  };
};

type BootstrapReport = {
  generatedAt: string;
  apiBaseUrl: string;
  tenantCount: number;
  fixtureTag: string;
  subdomainPrefix: string;
  createSampleOrders: boolean;
  mintCaptainOnlyToken: boolean;
  tenants: TenantBootstrapResult[];
  requiredStep11Inputs: {
    API_BASE_URL: string;
    PRIMARY_SUBDOMAIN: string;
    OWNER_EMAIL: string;
    OWNER_PASSWORD: string;
    CAPTAIN_EMAIL: string;
    CAPTAIN_PASSWORD: string;
    CAPTAIN_ONLY_EMAIL: string;
    CAPTAIN_ONLY_PASSWORD: string;
    OWNER_TOKEN: string | null;
    CAPTAIN_TOKEN: string | null;
    CAPTAIN_ONLY_LOGIN_TOKEN: string | null;
    CAPTAIN_ONLY_SYNTHETIC_TOKEN: string | null;
    TENANT_SUBDOMAINS: string[];
  };
};

const DEFAULT_REPORT_ROOT =
  "c:/development/.github/implementation-artifacts/step-11-migration-and-decommission/reports";

function readEnvFileValue(filePath: string, key: string): string {
  if (!fs.existsSync(filePath)) {
    return "";
  }

  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const prefix = `${key}=`;
  const line = lines.find((entry) => entry.trimStart().startsWith(prefix));
  if (!line) {
    return "";
  }

  const value = line.slice(line.indexOf("=") + 1).trim();
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    return value.slice(1, -1);
  }

  return value;
}

function nowStamp(): string {
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = `${now.getUTCMonth() + 1}`.padStart(2, "0");
  const dd = `${now.getUTCDate()}`.padStart(2, "0");
  const hh = `${now.getUTCHours()}`.padStart(2, "0");
  const mi = `${now.getUTCMinutes()}`.padStart(2, "0");
  const ss = `${now.getUTCSeconds()}`.padStart(2, "0");
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}`;
}

function normalizeBaseUrl(input: string): string {
  return input.trim().replace(/\/+$/, "");
}

function parseBoolean(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) {
    return defaultValue;
  }

  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) {
    return true;
  }
  if (["0", "false", "no", "n", "off"].includes(normalized)) {
    return false;
  }

  throw new Error(`Invalid boolean value: ${value}`);
}

function parseArgs(argv: string[]): CliOptions {
  const options = new Map<string, string>();

  for (const arg of argv) {
    if (!arg.startsWith("--")) {
      continue;
    }
    const [key, value] = arg.slice(2).split("=", 2);
    if (value !== undefined) {
      options.set(key, value);
    }
  }

  const repoRoot = path.resolve(__dirname, "..", "..");
  const envPath = path.join(repoRoot, ".env");

  const databaseUrl =
    options.get("database-url") ??
    process.env.DATABASE_URL ??
    readEnvFileValue(envPath, "DATABASE_URL");

  const directUrl =
    options.get("direct-url") ??
    process.env.DIRECT_URL ??
    readEnvFileValue(envPath, "DIRECT_URL") ??
    databaseUrl;

  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new Error("DATABASE_URL is required. Pass --database-url or set DATABASE_URL in env/.env");
  }

  const tenantCountRaw = options.get("tenant-count") ?? "5";
  const tenantCount = Number(tenantCountRaw);
  if (!Number.isFinite(tenantCount) || tenantCount < 1 || tenantCount > 50) {
    throw new Error(`Invalid --tenant-count value: ${tenantCountRaw}`);
  }

  const timeoutRaw = options.get("timeout-ms") ?? "20000";
  const timeoutMs = Number(timeoutRaw);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
    throw new Error(`Invalid --timeout-ms value: ${timeoutRaw}`);
  }

  const fixtureTag = (options.get("fixture-tag") ?? `run${Date.now().toString(36)}`).toLowerCase();

  const defaultOutputPath = path.join(
    DEFAULT_REPORT_ROOT,
    `step11-deployed-bootstrap-${nowStamp()}.json`,
  );

  const rawApiBase =
    options.get("api-base-url") ??
    process.env.API_BASE_URL ??
    "https://restronear-me-qzamp.ondigitalocean.app";

  const mintCaptainOnlyToken = parseBoolean(options.get("mint-captain-only-token"), true);

  const jwtSecret =
    options.get("jwt-secret") ?? process.env.JWT_SECRET ?? readEnvFileValue(envPath, "JWT_SECRET") ?? "";

  return {
    databaseUrl: databaseUrl.trim(),
    directUrl: directUrl.trim(),
    apiBaseUrl: normalizeBaseUrl(rawApiBase),
    tenantCount: Math.floor(tenantCount),
    subdomainPrefix: (options.get("subdomain-prefix") ?? "step11").toLowerCase(),
    fixtureTag,
    ownerPassword: options.get("owner-password") ?? "Step11Owner#2026",
    captainPassword: options.get("captain-password") ?? "Step11Captain#2026",
    captainOnlyPassword: options.get("captain-only-password") ?? "Step11CaptainOnly#2026",
    createSampleOrders: parseBoolean(options.get("create-sample-orders"), true),
    mintCaptainOnlyToken,
    jwtSecret: jwtSecret.trim(),
    outputPath: options.get("output") ?? defaultOutputPath,
    timeoutMs,
  };
}

function toSafeSubdomain(input: string): string {
  const compact = input
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");

  const bounded = compact.slice(0, 63).replace(/-+$/g, "");
  if (bounded.length >= 3) {
    return bounded;
  }

  return `s${bounded}`.padEnd(3, "0").slice(0, 3);
}

function trimSubdomainLength(value: string): string {
  const compact = value.slice(0, 63);
  return compact.replace(/-+$/g, "");
}

async function ensureUniqueSubdomain(
  prisma: PrismaClient,
  desired: string,
  ownerEmail: string,
): Promise<string> {
  let candidate = toSafeSubdomain(desired);

  for (let attempt = 0; attempt < 200; attempt++) {
    const existing = await prisma.users.findFirst({
      where: { subdomain: candidate },
      select: { email: true },
    });

    if (!existing || existing.email === ownerEmail) {
      return candidate;
    }

    const suffix = `-${attempt + 1}`;
    candidate = trimSubdomainLength(`${toSafeSubdomain(desired)}${suffix}`);
  }

  throw new Error(`Unable to allocate unique subdomain for ${desired}`);
}

async function upsertOwner(
  prisma: PrismaClient,
  email: string,
  password: string,
  subdomain: string,
): Promise<PrincipalRecord> {
  const passwordHash = await bcrypt.hash(password, 10);

  const owner = await prisma.users.upsert({
    where: { email },
    create: {
      id: crypto.randomUUID(),
      email,
      password: passwordHash,
      isEmailVerified: true,
      is_active: true,
      role: "OWNER",
      subdomain,
      updatedAt: new Date(),
      staff_name: "Bootstrap Owner",
    },
    update: {
      password: passwordHash,
      isEmailVerified: true,
      is_active: true,
      role: "OWNER",
      restaurant_id: null,
      subdomain,
      updatedAt: new Date(),
      staff_name: "Bootstrap Owner",
    },
    select: {
      id: true,
      email: true,
      role: true,
      subdomain: true,
      restaurant_id: true,
    },
  });

  return {
    id: owner.id,
    email: owner.email,
    role: owner.role,
    subdomain: owner.subdomain,
    restaurantId: owner.restaurant_id,
    password,
  };
}

async function upsertStaff(
  prisma: PrismaClient,
  params: {
    email: string;
    password: string;
    ownerId: string;
    staffName: string;
  },
): Promise<PrincipalRecord> {
  const passwordHash = await bcrypt.hash(params.password, 10);

  const staff = await prisma.users.upsert({
    where: { email: params.email },
    create: {
      id: crypto.randomUUID(),
      email: params.email,
      password: passwordHash,
      isEmailVerified: true,
      is_active: true,
      role: "CAPTAIN",
      restaurant_id: params.ownerId,
      subdomain: null,
      staff_name: params.staffName,
      updatedAt: new Date(),
    },
    update: {
      password: passwordHash,
      isEmailVerified: true,
      is_active: true,
      role: "CAPTAIN",
      restaurant_id: params.ownerId,
      subdomain: null,
      staff_name: params.staffName,
      updatedAt: new Date(),
    },
    select: {
      id: true,
      email: true,
      role: true,
      subdomain: true,
      restaurant_id: true,
    },
  });

  return {
    id: staff.id,
    email: staff.email,
    role: staff.role,
    subdomain: staff.subdomain,
    restaurantId: staff.restaurant_id,
    password: params.password,
  };
}

async function ensureOwnerProfile(
  prisma: PrismaClient,
  ownerId: string,
  subdomain: string,
): Promise<void> {
  await prisma.user_profiles.upsert({
    where: { user_id: ownerId },
    create: {
      id: crypto.randomUUID(),
      user_id: ownerId,
      hotel_name: `Bootstrap ${subdomain}`,
      captain_mode_enabled: true,
      table_number_required: true,
      show_add_items: true,
      updated_at: new Date(),
    },
    update: {
      hotel_name: `Bootstrap ${subdomain}`,
      captain_mode_enabled: true,
      table_number_required: true,
      show_add_items: true,
      updated_at: new Date(),
    },
  });
}

async function ensureTable(
  prisma: PrismaClient,
  ownerId: string,
  subdomain: string,
): Promise<{ id: string; tableNumber: string }> {
  const tableNumber = "T1";

  const table = await prisma.restaurant_tables.upsert({
    where: {
      subdomain_table_number: {
        subdomain,
        table_number: tableNumber,
      },
    },
    create: {
      id: crypto.randomUUID(),
      subdomain,
      table_number: tableNumber,
      capacity: 4,
      status: "AVAILABLE",
      is_active: true,
      notes: "Created by bootstrap-deployed-fixtures.ts",
      created_by: ownerId,
      updated_by: ownerId,
    },
    update: {
      is_active: true,
      status: "AVAILABLE",
      updated_by: ownerId,
      notes: "Updated by bootstrap-deployed-fixtures.ts",
    },
    select: {
      id: true,
      table_number: true,
    },
  });

  return {
    id: table.id,
    tableNumber: table.table_number,
  };
}

async function ensurePendingOrder(
  prisma: PrismaClient,
  ownerId: string,
  subdomain: string,
): Promise<{ id: string; sessionId: string; status: string }> {
  const sessionId = `bootstrap-pending-${subdomain}`;

  const existing = await prisma.orders.findFirst({
    where: {
      subdomain,
      session_id: sessionId,
      deleted_at: null,
    },
    select: {
      id: true,
      session_id: true,
      status: true,
    },
  });

  if (existing) {
    return {
      id: existing.id,
      sessionId: existing.session_id,
      status: existing.status,
    };
  }

  const created = await prisma.orders.create({
    data: {
      id: crypto.randomUUID(),
      session_id: sessionId,
      restaurant_id: ownerId,
      subdomain,
      items: [
        {
          id: "bootstrap-item-1",
          name: "Bootstrap Test Item",
          quantity: 1,
          price: 199,
        },
      ] as Prisma.JsonArray,
      total_amount: new Prisma.Decimal("199.00"),
      tax_amount: new Prisma.Decimal("0.00"),
      discount_amount: new Prisma.Decimal("0.00"),
      customer_name: "Bootstrap Customer",
      customer_phone: "9999999999",
      status: "PENDING",
      source: "WEB",
      special_notes: "Auto-created bootstrap pending order",
    },
    select: {
      id: true,
      session_id: true,
      status: true,
    },
  });

  return {
    id: created.id,
    sessionId: created.session_id,
    status: created.status,
  };
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<{ status: number; json: Record<string, unknown> | null; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await response.text();
    let parsed: Record<string, unknown> | null = null;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    return {
      status: response.status,
      json: parsed,
      text,
    };
  } finally {
    clearTimeout(timer);
  }
}

function coreServiceBase(apiBaseUrl: string): string {
  const normalized = normalizeBaseUrl(apiBaseUrl);
  return normalized.endsWith("/core") ? normalized : `${normalized}/core`;
}

async function loginUser(
  apiBaseUrl: string,
  email: string,
  password: string,
  timeoutMs: number,
): Promise<LoginProbe> {
  const loginUrl = `${coreServiceBase(apiBaseUrl)}/v1/core/auth/login`;
  try {
    const response = await postJson(loginUrl, { email, password }, timeoutMs);
    const token = typeof response.json?.token === "string" ? response.json.token : undefined;

    if (response.status === 200 && token) {
      return {
        success: true,
        status: response.status,
        token,
      };
    }

    const message =
      (typeof response.json?.error === "string" ? response.json.error : "") ||
      (typeof response.json?.message === "string" ? response.json.message : "") ||
      response.text.slice(0, 250) ||
      "Login failed";

    return {
      success: false,
      status: response.status,
      error: message,
    };
  } catch (error) {
    return {
      success: false,
      status: -1,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function verifyToken(
  apiBaseUrl: string,
  token: string,
  timeoutMs: number,
): Promise<LoginProbe> {
  const verifyUrl = `${coreServiceBase(apiBaseUrl)}/v1/core/auth/verify`;

  try {
    const response = await postJson(verifyUrl, { token }, timeoutMs);
    const valid = response.json?.valid === true;

    if (response.status === 200 && valid) {
      return {
        success: true,
        status: response.status,
        token,
      };
    }

    return {
      success: false,
      status: response.status,
      error:
        (typeof response.json?.error === "string" ? response.json.error : "") ||
        (typeof response.json?.message === "string" ? response.json.message : "") ||
        response.text.slice(0, 250) ||
        "Token verify failed",
    };
  } catch (error) {
    return {
      success: false,
      status: -1,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function mintSyntheticCaptainOnlyToken(
  principal: PrincipalRecord,
  subdomain: string,
  jwtSecret: string,
): string {
  return jwt.sign(
    {
      userId: principal.id,
      email: principal.email,
      subdomain,
      role: "CAPTAIN",
      restaurantId: principal.restaurantId,
      capabilities: ["core.access", "captain.access"],
      type: "access",
    },
    jwtSecret,
    {
      expiresIn: "7d",
      issuer: "restronearme",
      audience: "restronearme-api",
    },
  );
}

async function bootstrapTenant(
  prisma: PrismaClient,
  options: CliOptions,
  index: number,
): Promise<TenantBootstrapResult> {
  const ownerEmail = `bootstrap.owner.${options.fixtureTag}.${index}@restronearme.dev`;
  const captainEmail = `bootstrap.captain.${options.fixtureTag}.${index}@restronearme.dev`;
  const captainOnlyEmail = `bootstrap.captainonly.${options.fixtureTag}.${index}@restronearme.dev`;

  const desiredSubdomain = `${options.subdomainPrefix}-${options.fixtureTag}-${index}`;
  const subdomain = await ensureUniqueSubdomain(prisma, desiredSubdomain, ownerEmail);

  const owner = await upsertOwner(prisma, ownerEmail, options.ownerPassword, subdomain);
  const captain = await upsertStaff(prisma, {
    email: captainEmail,
    password: options.captainPassword,
    ownerId: owner.id,
    staffName: `Captain ${index}`,
  });

  const captainOnly = await upsertStaff(prisma, {
    email: captainOnlyEmail,
    password: options.captainOnlyPassword,
    ownerId: owner.id,
    staffName: `CaptainOnly ${index}`,
  });

  await ensureOwnerProfile(prisma, owner.id, subdomain);
  const table = await ensureTable(prisma, owner.id, subdomain);

  const pendingOrder = options.createSampleOrders
    ? await ensurePendingOrder(prisma, owner.id, subdomain)
    : null;

  const ownerLogin = await loginUser(options.apiBaseUrl, owner.email, owner.password, options.timeoutMs);
  const captainLogin = await loginUser(options.apiBaseUrl, captain.email, captain.password, options.timeoutMs);
  const captainOnlyLogin = await loginUser(
    options.apiBaseUrl,
    captainOnly.email,
    captainOnly.password,
    options.timeoutMs,
  );

  let captainOnlySynthetic: LoginProbe = {
    success: false,
    status: 0,
    error: "Synthetic token disabled",
  };

  if (options.mintCaptainOnlyToken) {
    if (!options.jwtSecret) {
      captainOnlySynthetic = {
        success: false,
        status: 0,
        error: "JWT secret missing. Pass --jwt-secret or set JWT_SECRET.",
      };
    } else {
      const syntheticToken = mintSyntheticCaptainOnlyToken(captainOnly, subdomain, options.jwtSecret);
      const probe = await verifyToken(options.apiBaseUrl, syntheticToken, options.timeoutMs);
      captainOnlySynthetic = {
        ...probe,
        token: probe.success ? syntheticToken : undefined,
      };
    }
  }

  return {
    index,
    subdomain,
    owner,
    captain,
    captainOnly,
    table,
    pendingOrder,
    tokens: {
      ownerLogin,
      captainLogin,
      captainOnlyLogin,
      captainOnlySynthetic,
    },
  };
}

function ensureParentDirectory(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function writeReport(filePath: string, report: BootstrapReport): void {
  ensureParentDirectory(filePath);
  fs.writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  process.env.DATABASE_URL = options.databaseUrl;
  process.env.DIRECT_URL = options.directUrl;

  const prisma = new PrismaClient();

  try {
    const tenants: TenantBootstrapResult[] = [];

    for (let index = 1; index <= options.tenantCount; index += 1) {
      // Sequential creation avoids accidental hotspot locks on shared production pools.
      const tenant = await bootstrapTenant(prisma, options, index);
      tenants.push(tenant);
    }

    const primary = tenants[0];

    const report: BootstrapReport = {
      generatedAt: new Date().toISOString(),
      apiBaseUrl: options.apiBaseUrl,
      tenantCount: options.tenantCount,
      fixtureTag: options.fixtureTag,
      subdomainPrefix: options.subdomainPrefix,
      createSampleOrders: options.createSampleOrders,
      mintCaptainOnlyToken: options.mintCaptainOnlyToken,
      tenants,
      requiredStep11Inputs: {
        API_BASE_URL: options.apiBaseUrl,
        PRIMARY_SUBDOMAIN: primary.subdomain,
        OWNER_EMAIL: primary.owner.email,
        OWNER_PASSWORD: primary.owner.password,
        CAPTAIN_EMAIL: primary.captain.email,
        CAPTAIN_PASSWORD: primary.captain.password,
        CAPTAIN_ONLY_EMAIL: primary.captainOnly.email,
        CAPTAIN_ONLY_PASSWORD: primary.captainOnly.password,
        OWNER_TOKEN: primary.tokens.ownerLogin.token ?? null,
        CAPTAIN_TOKEN: primary.tokens.captainLogin.token ?? null,
        CAPTAIN_ONLY_LOGIN_TOKEN: primary.tokens.captainOnlyLogin.token ?? null,
        CAPTAIN_ONLY_SYNTHETIC_TOKEN: primary.tokens.captainOnlySynthetic.token ?? null,
        TENANT_SUBDOMAINS: tenants.map((item) => item.subdomain),
      },
    };

    writeReport(options.outputPath, report);

    console.log(`DEPLOYED_BOOTSTRAP_REPORT: ${options.outputPath}`);
    console.log("DEPLOYED_BOOTSTRAP_PASS");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error("DEPLOYED_BOOTSTRAP_FAIL");
  console.error(message);
  process.exit(1);
});
