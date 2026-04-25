import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

type CliOptions = {
  apiBaseUrl: string;
  ownerToken: string;
  captainToken: string;
  captainOnlyToken: string;
  wsBaseUrl: string;
  subdomain: string;
  wsRole: string;
  wsToken: string;
  timeoutMs: number;
  outputPath: string;
};

type HttpAttempt = {
  method: string;
  requestPath: string;
  url: string;
  expectedStatus: number[];
  actualStatus: number;
  pass: boolean;
  durationMs: number;
  tokenType: "none" | "owner" | "captain" | "captainOnly";
  responsePreview: string;
  error?: string;
};

type ContractCheckResult = {
  name: string;
  pass: boolean;
  selectedPath: string | null;
  attempts: HttpAttempt[];
};

type WebSocketCheckResult = {
  pass: boolean;
  wsAuthority: string;
  socketPath: string;
  durationMs: number;
  output: string;
  error?: string;
};

type Report = {
  generatedAt: string;
  contract: {
    singleApiBaseUrl: string;
    singleWsBaseUrl: string;
    checks: {
      total: number;
      passed: number;
      failed: number;
    };
  };
  inputs: {
    apiBaseUrl: string;
    wsBaseUrl: string;
    subdomain: string;
    wsRole: string;
    timeoutMs: number;
    tokensPresent: {
      owner: boolean;
      captain: boolean;
      captainOnly: boolean;
      wsToken: boolean;
    };
  };
  checks: ContractCheckResult[];
  websocket: WebSocketCheckResult;
  overallPass: boolean;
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

function normalizeBaseUrl(input: string): string {
  return input.trim().replace(/\/+$/, "");
}

function ensureParentDirectory(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function writeReport(filePath: string, report: Report): void {
  ensureParentDirectory(filePath);
  fs.writeFileSync(filePath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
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

  const apiBaseUrl =
    options.get("api-base-url") ?? process.env.API_BASE_URL ?? "";
  const ownerToken = options.get("owner-token") ?? process.env.OWNER_TOKEN ?? "";
  const captainToken = options.get("captain-token") ?? process.env.CAPTAIN_TOKEN ?? "";
  const captainOnlyToken =
    options.get("captain-only-token") ?? process.env.CAPTAIN_ONLY_TOKEN ?? "";
  const wsBaseUrl = options.get("ws-base-url") ?? process.env.WS_BASE_URL ?? "";

  if (apiBaseUrl.trim().length === 0) {
    throw new Error("api-base-url is required (or set API_BASE_URL)");
  }
  if (ownerToken.trim().length === 0) {
    throw new Error("owner-token is required (or set OWNER_TOKEN)");
  }
  if (captainToken.trim().length === 0) {
    throw new Error("captain-token is required (or set CAPTAIN_TOKEN)");
  }
  if (captainOnlyToken.trim().length === 0) {
    throw new Error("captain-only-token is required (or set CAPTAIN_ONLY_TOKEN)");
  }
  if (wsBaseUrl.trim().length === 0) {
    throw new Error("ws-base-url is required (or set WS_BASE_URL)");
  }

  const timeoutMsRaw = options.get("timeout-ms") ?? "20000";
  const timeoutMs = Number(timeoutMsRaw);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
    throw new Error(`Invalid timeout-ms value: ${timeoutMsRaw}`);
  }

  return {
    apiBaseUrl: normalizeBaseUrl(apiBaseUrl),
    ownerToken: ownerToken.trim(),
    captainToken: captainToken.trim(),
    captainOnlyToken: captainOnlyToken.trim(),
    wsBaseUrl: normalizeBaseUrl(wsBaseUrl),
    subdomain: (options.get("subdomain") ?? "demo").trim(),
    wsRole: (options.get("ws-role") ?? "CAPTAIN").trim(),
    wsToken: (options.get("ws-token") ?? captainToken).trim(),
    timeoutMs: Math.floor(timeoutMs),
    outputPath:
      options.get("output") ??
      path.join(DEFAULT_REPORT_ROOT, `step11-frontend-service-usage-${nowStamp()}.json`),
  };
}

async function invokeHttpAttempt(params: {
  method: "GET" | "POST";
  apiBaseUrl: string;
  requestPath: string;
  expectedStatus: number[];
  timeoutMs: number;
  tokenType: "none" | "owner" | "captain" | "captainOnly";
  token?: string;
  body?: unknown;
}): Promise<HttpAttempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  const startedAt = Date.now();
  const url = `${params.apiBaseUrl}${params.requestPath}`;

  try {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    if (params.token && params.token.trim().length > 0) {
      headers.Authorization = `Bearer ${params.token}`;
    }

    if (params.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await fetch(url, {
      method: params.method,
      headers,
      body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
      signal: controller.signal,
    });

    const text = await response.text();
    const actualStatus = response.status;

    return {
      method: params.method,
      requestPath: params.requestPath,
      url,
      expectedStatus: params.expectedStatus,
      actualStatus,
      pass: params.expectedStatus.includes(actualStatus),
      durationMs: Date.now() - startedAt,
      tokenType: params.tokenType,
      responsePreview: text.slice(0, 600),
    };
  } catch (error) {
    return {
      method: params.method,
      requestPath: params.requestPath,
      url,
      expectedStatus: params.expectedStatus,
      actualStatus: 0,
      pass: false,
      durationMs: Date.now() - startedAt,
      tokenType: params.tokenType,
      responsePreview: "",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveContractCheck(params: {
  name: string;
  apiBaseUrl: string;
  method: "GET" | "POST";
  candidatePaths: string[];
  expectedStatus: number[];
  timeoutMs: number;
  tokenType: "none" | "owner" | "captain" | "captainOnly";
  token?: string;
  body?: unknown;
}): Promise<ContractCheckResult> {
  const attempts: HttpAttempt[] = [];

  for (const requestPath of params.candidatePaths) {
    const attempt = await invokeHttpAttempt({
      method: params.method,
      apiBaseUrl: params.apiBaseUrl,
      requestPath,
      expectedStatus: params.expectedStatus,
      timeoutMs: params.timeoutMs,
      tokenType: params.tokenType,
      token: params.token,
      body: params.body,
    });

    attempts.push(attempt);
    if (attempt.pass) {
      return {
        name: params.name,
        pass: true,
        selectedPath: requestPath,
        attempts,
      };
    }
  }

  return {
    name: params.name,
    pass: false,
    selectedPath: null,
    attempts,
  };
}

type CommandResult = {
  exitCode: number;
  output: string;
  error?: string;
};

async function runCommand(params: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn(params.command, params.args, {
      cwd: params.cwd,
      env: params.env,
      shell: false,
      windowsHide: true,
    });

    let output = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
    }, params.timeoutMs);

    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.stderr.on("data", (chunk) => {
      output += chunk.toString();
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        output: output.trim(),
        error: error.message,
      });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        resolve({
          exitCode: 124,
          output: output.trim(),
          error: "Command timed out",
        });
        return;
      }

      resolve({
        exitCode: code ?? 1,
        output: output.trim(),
      });
    });
  });
}

async function runWebsocketCheck(options: CliOptions): Promise<WebSocketCheckResult> {
  const wsUrl = new URL(options.wsBaseUrl);
  const wsAuthority = wsUrl.origin;
  const wsPrefix = wsUrl.pathname.replace(/\/+$/, "");
  const socketPath =
    wsPrefix.length === 0 || wsPrefix === "/" ? "/socket.io" : `${wsPrefix}/socket.io`;

  const workspaceRoot = path.resolve(__dirname, "..", "..");
  const wsProbeProject = path.join(workspaceRoot, "restronearme-outbox-worker-service");
  const wsProbeScript = path.join(wsProbeProject, "scripts", "level-g-websocket-smoke.ts");

  const shellCommand = `npm --prefix "${wsProbeProject}" exec tsx "${wsProbeScript}"`;
  const command = process.platform === "win32" ? "powershell.exe" : "bash";
  const commandArgs =
    process.platform === "win32"
      ? ["-NoProfile", "-Command", shellCommand]
      : ["-lc", shellCommand];

  const startedAt = Date.now();
  const result = await runCommand({
    command,
    args: commandArgs,
    cwd: workspaceRoot,
    env: {
      ...process.env,
      LEVEL_G_WS_URL: wsAuthority,
      LEVEL_G_SOCKET_PATH: socketPath,
      LEVEL_G_SUBDOMAIN: options.subdomain,
      LEVEL_G_ROLE: options.wsRole,
      LEVEL_G_MODE: "auth-only",
      LEVEL_G_TOKEN: options.wsToken,
    },
    timeoutMs: options.timeoutMs * 2,
  });

  return {
    pass: result.exitCode === 0,
    wsAuthority,
    socketPath,
    durationMs: Date.now() - startedAt,
    output: result.output.slice(0, 2000),
    error: result.error,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));

  const checks: ContractCheckResult[] = [];

  const coreHealth = await resolveContractCheck({
    name: "core-health-canonical",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: ["/v1/core/health", "/core/v1/core/health"],
    expectedStatus: [200],
    timeoutMs: options.timeoutMs,
    tokenType: "none",
  });
  checks.push(coreHealth);

  const coreVerify = await resolveContractCheck({
    name: "core-auth-verify",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: ["/v1/core/auth/verify", "/core/v1/core/auth/verify"],
    expectedStatus: [200],
    timeoutMs: options.timeoutMs,
    tokenType: "owner",
    token: options.ownerToken,
  });
  checks.push(coreVerify);

  const catalogRead = await resolveContractCheck({
    name: "catalog-categories-read",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: ["/v1/catalog/categories", "/catalog/v1/catalog/categories"],
    expectedStatus: [200],
    timeoutMs: options.timeoutMs,
    tokenType: "owner",
    token: options.ownerToken,
  });
  checks.push(catalogRead);

  const menuVersion = await resolveContractCheck({
    name: "menu-version",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: ["/v1/menu/version", "/menu/v1/menu/version"],
    expectedStatus: [200],
    timeoutMs: options.timeoutMs,
    tokenType: "none",
  });
  checks.push(menuVersion);

  const opsDashboard = await resolveContractCheck({
    name: "ops-dashboard",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: ["/v1/ops/dashboard", "/ops/v1/ops/dashboard"],
    expectedStatus: [200],
    timeoutMs: options.timeoutMs,
    tokenType: "owner",
    token: options.ownerToken,
  });
  checks.push(opsDashboard);

  const billingVerify = await resolveContractCheck({
    name: "billing-sync-status",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: [
      `/v1/billing/billing-sync/status?subdomain=${encodeURIComponent(options.subdomain)}`,
      `/ops/v1/billing/billing-sync/status?subdomain=${encodeURIComponent(options.subdomain)}`,
    ],
    expectedStatus: [200],
    timeoutMs: options.timeoutMs,
    tokenType: "owner",
    token: options.ownerToken,
  });
  checks.push(billingVerify);

  const captainPending = await resolveContractCheck({
    name: "captain-pending-with-billing",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: ["/v1/captain/pending", "/ops/v1/captain/pending"],
    expectedStatus: [200],
    timeoutMs: options.timeoutMs,
    tokenType: "captain",
    token: options.captainToken,
  });
  checks.push(captainPending);

  const captainDependencyGate = await resolveContractCheck({
    name: "captain-dependency-gate-without-billing",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths:
      captainPending.selectedPath !== null
        ? [captainPending.selectedPath]
        : ["/v1/captain/pending", "/ops/v1/captain/pending"],
    expectedStatus: [403],
    timeoutMs: options.timeoutMs,
    tokenType: "captainOnly",
    token: options.captainOnlyToken,
  });
  checks.push(captainDependencyGate);

  const legacyDecommission = await resolveContractCheck({
    name: "legacy-owner-route-decommissioned",
    apiBaseUrl: options.apiBaseUrl,
    method: "GET",
    candidatePaths: ["/api/owner/dashboard", "/ops/api/owner/dashboard"],
    expectedStatus: [404],
    timeoutMs: options.timeoutMs,
    tokenType: "owner",
    token: options.ownerToken,
  });
  checks.push(legacyDecommission);

  const websocket = await runWebsocketCheck(options);

  const passedChecks = checks.filter((check) => check.pass).length;
  const failedChecks = checks.length - passedChecks;
  const overallPass = failedChecks === 0 && websocket.pass;

  const report: Report = {
    generatedAt: new Date().toISOString(),
    contract: {
      singleApiBaseUrl: options.apiBaseUrl,
      singleWsBaseUrl: options.wsBaseUrl,
      checks: {
        total: checks.length + 1,
        passed: passedChecks + (websocket.pass ? 1 : 0),
        failed: failedChecks + (websocket.pass ? 0 : 1),
      },
    },
    inputs: {
      apiBaseUrl: options.apiBaseUrl,
      wsBaseUrl: options.wsBaseUrl,
      subdomain: options.subdomain,
      wsRole: options.wsRole,
      timeoutMs: options.timeoutMs,
      tokensPresent: {
        owner: options.ownerToken.length > 0,
        captain: options.captainToken.length > 0,
        captainOnly: options.captainOnlyToken.length > 0,
        wsToken: options.wsToken.length > 0,
      },
    },
    checks,
    websocket,
    overallPass,
  };

  writeReport(options.outputPath, report);

  console.log(`STEP11_FRONTEND_SERVICE_USAGE_REPORT: ${options.outputPath}`);
  if (overallPass) {
    console.log("STEP11_FRONTEND_SERVICE_USAGE_PASS");
    return;
  }

  console.log("STEP11_FRONTEND_SERVICE_USAGE_FAIL");
  process.exit(1);
}

void main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});