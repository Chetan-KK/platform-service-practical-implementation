import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";

type CliOptions = {
  databaseUrl: string;
  directUrl: string;
  fixtureTag: string;
  bootstrapReportPath: string;
  dryRun: boolean;
  deactivateUsers: boolean;
  deactivateTables: boolean;
  archiveOrders: boolean;
  outputPath: string;
};

type BootstrapTenantRecord = {
  subdomain?: string;
  owner?: { id?: string; email?: string };
  captain?: { id?: string; email?: string };
  captainOnly?: { id?: string; email?: string };
};

type TargetIdentity = {
  id: string;
  email: string;
  role: string | null;
  restaurantId: string | null;
  subdomain: string | null;
};

type CleanupReport = {
  generatedAt: string;
  dryRun: boolean;
  source: {
    fixtureTag: string;
    bootstrapReportPath: string;
  };
  targets: {
    userCount: number;
    ownerCount: number;
    subdomainCount: number;
    subdomains: string[];
    userEmailsMasked: string[];
  };
  actions: {
    deactivateUsers: boolean;
    deactivateTables: boolean;
    archiveOrders: boolean;
  };
  results: {
    usersDeactivated: number;
    profilesMuted: number;
    tablesDeactivated: number;
    ordersArchived: number;
  };
};

const DEFAULT_REPORT_ROOT =
  "c:/development/.github/implementation-artifacts/step-11-migration-and-decommission/reports";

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

function normalizeBoolean(value: string | undefined, defaultValue: boolean): boolean {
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

  const fixtureTag = (options.get("fixture-tag") ?? "").trim().toLowerCase();
  const bootstrapReportPath = (options.get("bootstrap-report") ?? "").trim();

  if (!databaseUrl || databaseUrl.trim().length === 0) {
    throw new Error("DATABASE_URL is required. Pass --database-url or set DATABASE_URL in env/.env");
  }

  if (fixtureTag.length === 0 && bootstrapReportPath.length === 0) {
    throw new Error("Provide either --fixture-tag or --bootstrap-report");
  }

  if (bootstrapReportPath.length > 0 && !fs.existsSync(bootstrapReportPath)) {
    throw new Error(`Bootstrap report not found: ${bootstrapReportPath}`);
  }

  return {
    databaseUrl: databaseUrl.trim(),
    directUrl: directUrl.trim(),
    fixtureTag,
    bootstrapReportPath,
    dryRun: normalizeBoolean(options.get("dry-run"), false),
    deactivateUsers: normalizeBoolean(options.get("deactivate-users"), true),
    deactivateTables: normalizeBoolean(options.get("deactivate-tables"), true),
    archiveOrders: normalizeBoolean(options.get("archive-orders"), true),
    outputPath:
      options.get("output") ??
      path.join(DEFAULT_REPORT_ROOT, `step11-deployed-cleanup-${nowStamp()}.json`),
  };
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) {
    return "masked";
  }

  if (local.length <= 2) {
    return `${local.slice(0, 1)}***@${domain}`;
  }

  return `${local.slice(0, 2)}***@${domain}`;
}

function parseReportTargets(reportPath: string): { userEmails: Set<string>; subdomains: Set<string>; inferredFixtureTag: string } {
  const raw = fs.readFileSync(reportPath, "utf8");
  const parsed = JSON.parse(raw) as {
    fixtureTag?: string;
    tenants?: BootstrapTenantRecord[];
  };

  const userEmails = new Set<string>();
  const subdomains = new Set<string>();

  for (const tenant of parsed.tenants ?? []) {
    if (tenant.subdomain && tenant.subdomain.trim().length > 0) {
      subdomains.add(tenant.subdomain.trim().toLowerCase());
    }

    const ownerEmail = tenant.owner?.email?.trim().toLowerCase();
    const captainEmail = tenant.captain?.email?.trim().toLowerCase();
    const captainOnlyEmail = tenant.captainOnly?.email?.trim().toLowerCase();

    if (ownerEmail) {
      userEmails.add(ownerEmail);
    }
    if (captainEmail) {
      userEmails.add(captainEmail);
    }
    if (captainOnlyEmail) {
      userEmails.add(captainOnlyEmail);
    }
  }

  return {
    userEmails,
    subdomains,
    inferredFixtureTag: (parsed.fixtureTag ?? "").trim().toLowerCase(),
  };
}

async function findUsersByFixtureTag(prisma: PrismaClient, fixtureTag: string): Promise<TargetIdentity[]> {
  const prefixOwner = `bootstrap.owner.${fixtureTag}.`;
  const prefixCaptain = `bootstrap.captain.${fixtureTag}.`;
  const prefixCaptainOnly = `bootstrap.captainonly.${fixtureTag}.`;

  return prisma.users.findMany({
    where: {
      OR: [
        { email: { startsWith: prefixOwner } },
        { email: { startsWith: prefixCaptain } },
        { email: { startsWith: prefixCaptainOnly } },
      ],
    },
    select: {
      id: true,
      email: true,
      role: true,
      restaurant_id: true,
      subdomain: true,
    },
  }).then((rows) =>
    rows.map((row) => ({
      id: row.id,
      email: row.email,
      role: row.role,
      restaurantId: row.restaurant_id,
      subdomain: row.subdomain,
    })),
  );
}

function ensureParentDirectory(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function writeReport(filePath: string, report: CleanupReport): void {
  ensureParentDirectory(filePath);
  fs.writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  process.env.DATABASE_URL = options.databaseUrl;
  process.env.DIRECT_URL = options.directUrl;

  const prisma = new PrismaClient();

  try {
    const reportTargets = options.bootstrapReportPath.length > 0
      ? parseReportTargets(options.bootstrapReportPath)
      : { userEmails: new Set<string>(), subdomains: new Set<string>(), inferredFixtureTag: "" };

    const effectiveFixtureTag = options.fixtureTag || reportTargets.inferredFixtureTag;

    let users: TargetIdentity[] = [];

    if (reportTargets.userEmails.size > 0) {
      users = await prisma.users.findMany({
        where: {
          email: {
            in: Array.from(reportTargets.userEmails),
          },
        },
        select: {
          id: true,
          email: true,
          role: true,
          restaurant_id: true,
          subdomain: true,
        },
      }).then((rows) =>
        rows.map((row) => ({
          id: row.id,
          email: row.email,
          role: row.role,
          restaurantId: row.restaurant_id,
          subdomain: row.subdomain,
        })),
      );
    }

    if (users.length === 0 && effectiveFixtureTag.length > 0) {
      users = await findUsersByFixtureTag(prisma, effectiveFixtureTag);
    }

    if (users.length === 0) {
      throw new Error("No matching bootstrap users found for cleanup.");
    }

    const ownerUsers = users.filter((user) => user.role === "OWNER");
    const ownerIds = ownerUsers.map((user) => user.id);

    const subdomains = new Set<string>();
    for (const tenantSubdomain of reportTargets.subdomains) {
      subdomains.add(tenantSubdomain);
    }
    for (const owner of ownerUsers) {
      if (owner.subdomain) {
        subdomains.add(owner.subdomain.toLowerCase());
      }
    }

    const subdomainList = Array.from(subdomains);
    const userIds = users.map((user) => user.id);

    const randomPasswordHash = await bcrypt.hash(crypto.randomUUID(), 10);

    let usersDeactivated = 0;
    let profilesMuted = 0;
    let tablesDeactivated = 0;
    let ordersArchived = 0;

    if (options.dryRun) {
      if (options.deactivateUsers) {
        usersDeactivated = await prisma.users.count({
          where: {
            id: { in: userIds },
            is_active: true,
          },
        });

        if (ownerIds.length > 0) {
          profilesMuted = await prisma.user_profiles.count({
            where: {
              user_id: { in: ownerIds },
              OR: [
                { captain_mode_enabled: true },
                { table_number_required: true },
              ],
            },
          });
        }
      }

      if (options.deactivateTables && subdomainList.length > 0) {
        tablesDeactivated = await prisma.restaurant_tables.count({
          where: {
            subdomain: { in: subdomainList },
            is_active: true,
          },
        });
      }

      if (options.archiveOrders && subdomainList.length > 0) {
        ordersArchived = await prisma.orders.count({
          where: {
            subdomain: { in: subdomainList },
            deleted_at: null,
            session_id: {
              startsWith: "bootstrap-pending-",
            },
          },
        });
      }
    } else {
      if (options.deactivateUsers) {
        const userUpdate = await prisma.users.updateMany({
          where: {
            id: { in: userIds },
          },
          data: {
            is_active: false,
            subdomain: null,
            password: randomPasswordHash,
            updatedAt: new Date(),
          },
        });
        usersDeactivated = userUpdate.count;

        if (ownerIds.length > 0) {
          const profileUpdate = await prisma.user_profiles.updateMany({
            where: {
              user_id: { in: ownerIds },
            },
            data: {
              captain_mode_enabled: false,
              table_number_required: false,
              updated_at: new Date(),
            },
          });
          profilesMuted = profileUpdate.count;
        }
      }

      if (options.deactivateTables && subdomainList.length > 0) {
        const tableUpdate = await prisma.restaurant_tables.updateMany({
          where: {
            subdomain: { in: subdomainList },
            is_active: true,
          },
          data: {
            is_active: false,
            status: "MAINTENANCE",
            updated_by: null,
          },
        });
        tablesDeactivated = tableUpdate.count;
      }

      if (options.archiveOrders && subdomainList.length > 0) {
        const orderUpdate = await prisma.orders.updateMany({
          where: {
            subdomain: { in: subdomainList },
            deleted_at: null,
            session_id: {
              startsWith: "bootstrap-pending-",
            },
          },
          data: {
            deleted_at: new Date(),
          },
        });
        ordersArchived = orderUpdate.count;
      }
    }

    const report: CleanupReport = {
      generatedAt: new Date().toISOString(),
      dryRun: options.dryRun,
      source: {
        fixtureTag: effectiveFixtureTag,
        bootstrapReportPath: options.bootstrapReportPath,
      },
      targets: {
        userCount: users.length,
        ownerCount: ownerUsers.length,
        subdomainCount: subdomainList.length,
        subdomains: subdomainList,
        userEmailsMasked: users.map((user) => maskEmail(user.email)),
      },
      actions: {
        deactivateUsers: options.deactivateUsers,
        deactivateTables: options.deactivateTables,
        archiveOrders: options.archiveOrders,
      },
      results: {
        usersDeactivated,
        profilesMuted,
        tablesDeactivated,
        ordersArchived,
      },
    };

    writeReport(options.outputPath, report);

    console.log(`DEPLOYED_CLEANUP_REPORT: ${options.outputPath}`);
    console.log("DEPLOYED_CLEANUP_PASS");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error("DEPLOYED_CLEANUP_FAIL");
  console.error(message);
  process.exit(1);
});
