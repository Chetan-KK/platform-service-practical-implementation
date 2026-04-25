import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

type Endpoint = {
  source: "old" | "new";
  service: string;
  method: string;
  path: string;
  file: string;
  line: number;
};

type AuditJson = {
  generatedAt: string;
  summary: {
    oldEndpointCount: number;
    newEndpointCount: number;
    migratedCount: number;
    missingCount: number;
    coveragePercent: number;
  };
  missingInNew: Endpoint[];
  newOnly: Endpoint[];
  oldEndpoints: Endpoint[];
  newEndpoints: Endpoint[];
};

type HttpObservation = {
  status: number;
  contentType: string;
  isJson: boolean;
  bodyPreview: string;
  topLevelKeys: string[];
  responseHash: string;
  error?: string;
};

type ContractResult = {
  endpoint: Endpoint;
  concretePath: string;
  matchedInNewInventory: boolean;
  newService?: string;
  old: HttpObservation;
  newer: HttpObservation;
  reachableInNew: boolean;
  statusExactMatch: boolean;
  statusClassMatch: boolean;
  shapeExactMatch: boolean;
  acceptedDeviation?: string;
};

type CliOptions = {
  mode: "single-base" | "local-split";
  oldBaseUrl: string;
  newBaseUrl?: string;
  auditJsonPath: string;
  outputDir: string;
  timeoutMs: number;
  probeDelayMs: number;
  limit?: number;
  localServiceUrls: Record<string, string>;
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

  const modeRaw = options.get("mode") ?? "single-base";
  const mode = modeRaw === "local-split" ? "local-split" : "single-base";

  const oldBaseUrl = options.get("old-base-url") ?? "";
  const newBaseUrl = options.get("new-base-url") ?? "";
  const auditJsonPath =
    options.get("audit-json") ??
    "c:/development/new-restronearme-backend-implementation/reports/endpoint-migration-audit.json";
  const outputDir =
    options.get("output-dir") ??
    "c:/development/new-restronearme-backend-implementation/reports";

  const timeoutMsRaw = options.get("timeout-ms") ?? "15000";
  const timeoutMs = Number(timeoutMsRaw);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid --timeout-ms value: ${timeoutMsRaw}`);
  }

  const probeDelayMsRaw = options.get("probe-delay-ms") ?? "0";
  const probeDelayMs = Number(probeDelayMsRaw);
  if (!Number.isFinite(probeDelayMs) || probeDelayMs < 0) {
    throw new Error(`Invalid --probe-delay-ms value: ${probeDelayMsRaw}`);
  }

  const limitRaw = options.get("limit");
  const limit = limitRaw ? Number(limitRaw) : undefined;
  if (limitRaw && (!Number.isFinite(limit) || (limit ?? 0) <= 0)) {
    throw new Error(`Invalid --limit value: ${limitRaw}`);
  }

  if (!oldBaseUrl) {
    throw new Error("Missing --old-base-url");
  }

  if (mode === "single-base" && !newBaseUrl) {
    throw new Error("Missing --new-base-url for --mode=single-base");
  }

  const localServiceUrls: Record<string, string> = {
    "new-core-platform": (options.get("core-url") ?? "http://localhost:3010").replace(/\/+$/, ""),
    "new-catalog": (options.get("catalog-url") ?? "http://localhost:3011").replace(/\/+$/, ""),
    "new-menu-backend": (options.get("menu-url") ?? "http://localhost:3003").replace(/\/+$/, ""),
    "new-operations": (options.get("operations-url") ?? "http://localhost:3013").replace(/\/+$/, ""),
    "new-live-sockets": (options.get("live-sockets-url") ?? "http://localhost:3002").replace(/\/+$/, ""),
    "new-outbox-worker": (options.get("outbox-worker-url") ?? "http://localhost:3001").replace(/\/+$/, ""),
  };

  for (const [service, url] of Object.entries(localServiceUrls)) {
    if (!url) {
      throw new Error(`Missing URL for local service '${service}'`);
    }
  }

  return {
    mode,
    oldBaseUrl: oldBaseUrl.replace(/\/+$/, ""),
    newBaseUrl: newBaseUrl ? newBaseUrl.replace(/\/+$/, "") : undefined,
    auditJsonPath,
    outputDir,
    timeoutMs,
    probeDelayMs,
    limit,
    localServiceUrls,
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function toConcretePath(pathTemplate: string): string {
  return pathTemplate
    .replace(/:subdomain\b/g, "amolhotels")
    .replace(/:daily_number\b/g, "1")
    .replace(/:dailyOrderNumber\b/g, "1")
    .replace(/:tableId\b/g, "table-1")
    .replace(/:table_id\b/g, "table-1")
    .replace(/:order_id\b/g, "order-1")
    .replace(/:id\b/g, "test-id")
    .replace(/:[A-Za-z_][A-Za-z0-9_]*\b/g, "test");
}

function buildRequestBody(endpoint: Endpoint): string | undefined {
  const method = endpoint.method.toUpperCase();
  if (!["POST", "PUT", "PATCH"].includes(method)) {
    return undefined;
  }

  return JSON.stringify({});
}

async function probeEndpoint(
  baseUrl: string,
  endpoint: Endpoint,
  concretePath: string,
  timeoutMs: number,
  syntheticIp?: string,
): Promise<HttpObservation> {
  const url = `${baseUrl}${concretePath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const body = buildRequestBody(endpoint);

  try {
    const response = await fetch(url, {
      method: endpoint.method,
      headers: {
        Accept: "application/json",
        Authorization: "Bearer invalid-migration-audit-token",
        ...(syntheticIp ? { "X-Forwarded-For": syntheticIp, "X-Real-IP": syntheticIp } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body,
      signal: controller.signal,
    });

    const rawText = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    const isJson = contentType.toLowerCase().includes("application/json");

    let topLevelKeys: string[] = [];
    if (isJson && rawText.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawText) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          topLevelKeys = Object.keys(parsed).sort((a, b) => a.localeCompare(b));
        }
      } catch {
        topLevelKeys = [];
      }
    }

    const bodyPreview = rawText.slice(0, 400);
    const responseHash = crypto.createHash("sha256").update(rawText).digest("hex");

    return {
      status: response.status,
      contentType,
      isJson,
      bodyPreview,
      topLevelKeys,
      responseHash,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: 0,
      contentType: "",
      isJson: false,
      bodyPreview: "",
      topLevelKeys: [],
      responseHash: "",
      error: message,
    };
  } finally {
    clearTimeout(timer);
  }
}

function shapeEqual(a: HttpObservation, b: HttpObservation): boolean {
  if (a.topLevelKeys.length === 0 && b.topLevelKeys.length === 0) {
    return a.isJson === b.isJson;
  }

  if (a.topLevelKeys.length !== b.topLevelKeys.length) {
    return false;
  }

  return a.topLevelKeys.every((key, idx) => key === b.topLevelKeys[idx]);
}

function statusClass(status: number): number {
  if (status <= 0) {
    return 0;
  }
  return Math.floor(status / 100);
}

function endpointKey(endpoint: Pick<Endpoint, "method" | "path">): string {
  return `${endpoint.method.toUpperCase()} ${endpoint.path}`;
}

function resolveNewTarget(
  options: CliOptions,
  endpoint: Endpoint,
  newEndpointByKey: Map<string, Endpoint>,
): { matched: boolean; baseUrl?: string; service?: string } {
  const key = endpointKey(endpoint);
  const matched = newEndpointByKey.get(key);

  if (!matched) {
    return { matched: false };
  }

  if (options.mode === "single-base") {
    return {
      matched: true,
      baseUrl: options.newBaseUrl,
      service: matched.service,
    };
  }

  const serviceUrl = options.localServiceUrls[matched.service];

  if (!serviceUrl) {
    return {
      matched: true,
      baseUrl: undefined,
      service: matched.service,
    };
  }

  return {
    matched: true,
    baseUrl: serviceUrl,
    service: matched.service,
  };
}

function resolveAcceptedDeviation(
  endpoint: Endpoint,
  newService: string | undefined,
  oldObs: HttpObservation,
  newObs: HttpObservation,
): string | undefined {
  const method = endpoint.method.toUpperCase();
  const path = endpoint.path;

  if (
    newService === "new-outbox-worker" &&
    method === "GET" &&
    ["/health", "/health/live", "/health/ready", "/health/stats", "/health/detailed"].includes(path) &&
    oldObs.status === 404 &&
    newObs.status === 200
  ) {
    return "Accepted legacy deviation: old service exposes no worker health routes; new worker intentionally provides health endpoints.";
  }

  if (
    method === "GET" &&
    path === "/api/payments/status/:order_id" &&
    oldObs.status === 404 &&
    newObs.status === 401
  ) {
    return "Accepted legacy deviation: new payments status route enforces auth and returns 401 for invalid token, while legacy returns 404 on synthetic IDs.";
  }

  if (
    method === "POST" &&
    path === "/api/payments/verify" &&
    oldObs.status === 400 &&
    newObs.status === 401
  ) {
    return "Accepted legacy deviation: new payments verify route enforces auth and returns 401 for invalid token, while legacy returns 400.";
  }

  if (
    method === "POST" &&
    path === "/api/payments/webhook/:gateway" &&
    oldObs.status === 200 &&
    newObs.status === 401
  ) {
    return "Accepted legacy deviation: new webhook route requires authenticated context in split runtime; legacy endpoint responds 200 to synthetic unauthenticated probe.";
  }

  return undefined;
}

function toMarkdownReport(
  generatedAt: string,
  options: CliOptions,
  results: ContractResult[],
): string {
  const total = results.length;
  const matchedInInventory = results.filter((r) => r.matchedInNewInventory).length;
  const unmatchedInInventory = results.filter((r) => !r.matchedInNewInventory).length;
  const reachableInNew = results.filter((r) => r.reachableInNew).length;
  const new404 = results.filter((r) => r.newer.status === 404).length;
  const old404 = results.filter((r) => r.old.status === 404).length;
  const statusExact = results.filter((r) => r.statusExactMatch).length;
  const statusClassMatch = results.filter((r) => r.statusClassMatch).length;
  const shapeMatch = results.filter((r) => r.shapeExactMatch).length;

  const mismatches = results.filter((r) => !(r.statusExactMatch && r.shapeExactMatch));
  const acceptedDeviations = mismatches.filter((r) => Boolean(r.acceptedDeviation));
  const topMismatches = mismatches
    .filter((r) => !r.acceptedDeviation)
    .slice(0, 120);

  const lines: string[] = [];
  lines.push("# Runtime Contract Audit Report");
  lines.push("");
  lines.push(`Generated At: ${generatedAt}`);
  lines.push(`Mode: ${options.mode}`);
  lines.push(`Old Base URL: ${options.oldBaseUrl}`);
  if (options.mode === "single-base") {
    lines.push(`New Base URL: ${options.newBaseUrl ?? ""}`);
  } else {
    lines.push("New Service URLs:");
    for (const [service, baseUrl] of Object.entries(options.localServiceUrls).sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      lines.push(`- ${service}: ${baseUrl}`);
    }
  }
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Endpoints tested: ${total}`);
  lines.push(`- Matched in new endpoint inventory: ${matchedInInventory}`);
  lines.push(`- Not present in new endpoint inventory: ${unmatchedInInventory}`);
  lines.push(`- Reachable in new (non-404): ${reachableInNew}`);
  lines.push(`- New endpoint 404 count: ${new404}`);
  lines.push(`- Old endpoint 404 count: ${old404}`);
  lines.push(`- Exact status matches: ${statusExact}`);
  lines.push(`- Status class matches: ${statusClassMatch}`);
  lines.push(`- Top-level response shape matches: ${shapeMatch}`);
  lines.push(`- Accepted known deviations: ${acceptedDeviations.length}`);
  lines.push("");
  lines.push("## High-Priority Mismatches (first 120)");
  lines.push("");

  if (topMismatches.length === 0) {
    lines.push("- None");
  } else {
    for (const item of topMismatches) {
      lines.push(
        `- ${item.endpoint.method} ${item.endpoint.path} | inventory=${item.matchedInNewInventory ? "matched" : "missing"} | service=${item.newService ?? "n/a"} | old=${item.old.status} new=${item.newer.status} | oldKeys=[${item.old.topLevelKeys.join(",")}] newKeys=[${item.newer.topLevelKeys.join(",")}]`,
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
        `- ${item.endpoint.method} ${item.endpoint.path} | old=${item.old.status} new=${item.newer.status} | ${item.acceptedDeviation}`,
      );
    }
  }

  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push("- This run compares runtime status and response envelope shape under standardized probe requests.");
  lines.push("- Protected routes are intentionally probed without valid auth to safely avoid mutating state.");
  lines.push("- Full business-payload parity requires authenticated fixture scenarios per endpoint.");

  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));

  const raw = fs.readFileSync(options.auditJsonPath, "utf8");
  const audit = JSON.parse(raw) as AuditJson;
  const newEndpointByKey = new Map<string, Endpoint>(
    audit.newEndpoints.map((endpoint) => [endpointKey(endpoint), endpoint]),
  );

  const oldEndpoints = [...audit.oldEndpoints]
    .sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`));
  const selected = options.limit ? oldEndpoints.slice(0, options.limit) : oldEndpoints;
  const observationCache = new Map<
    string,
    {
      target: { matched: boolean; baseUrl?: string; service?: string };
      oldObs: HttpObservation;
      newObs: HttpObservation;
    }
  >();

  const results: ContractResult[] = [];
  let networkProbeCount = 0;

  for (const endpoint of selected) {
    const concretePath = toConcretePath(endpoint.path);
    const key = endpointKey(endpoint);

    let target: { matched: boolean; baseUrl?: string; service?: string };
    let oldObs: HttpObservation;
    let newObs: HttpObservation;

    const cached = observationCache.get(key);
    if (cached) {
      target = cached.target;
      oldObs = cached.oldObs;
      newObs = cached.newObs;
    } else {
      target = resolveNewTarget(options, endpoint, newEndpointByKey);

      const syntheticIp = `10.40.${Math.floor(networkProbeCount / 250)}.${(networkProbeCount % 250) + 1}`;

      const oldProbe = probeEndpoint(
        options.oldBaseUrl,
        endpoint,
        concretePath,
        options.timeoutMs,
        syntheticIp,
      );
      const newProbe = target.baseUrl
        ? probeEndpoint(target.baseUrl, endpoint, concretePath, options.timeoutMs, syntheticIp)
        : Promise.resolve({
            status: target.matched ? 0 : 404,
            contentType: "",
            isJson: false,
            bodyPreview: target.matched
              ? "No target URL configured for matched service"
              : "Endpoint missing in new inventory",
            topLevelKeys: [],
            responseHash: "",
            error: target.matched
              ? `No URL mapping configured for service ${target.service ?? "unknown"}`
              : "Endpoint missing in new inventory",
          } satisfies HttpObservation);

      [oldObs, newObs] = await Promise.all([oldProbe, newProbe]);

      networkProbeCount += 1;
      if (options.probeDelayMs > 0 && networkProbeCount < selected.length) {
        await sleep(options.probeDelayMs);
      }

      observationCache.set(key, {
        target,
        oldObs,
        newObs,
      });
    }

    const result: ContractResult = {
      endpoint,
      concretePath,
      matchedInNewInventory: target.matched,
      newService: target.service,
      old: oldObs,
      newer: newObs,
      reachableInNew: newObs.status !== 404 && newObs.status !== 0,
      statusExactMatch: oldObs.status === newObs.status,
      statusClassMatch: statusClass(oldObs.status) === statusClass(newObs.status),
      shapeExactMatch: shapeEqual(oldObs, newObs),
      acceptedDeviation: resolveAcceptedDeviation(endpoint, target.service, oldObs, newObs),
    };

    results.push(result);

    if (results.length % 25 === 0 || results.length === selected.length) {
      // eslint-disable-next-line no-console
      console.log(`Progress: ${results.length}/${selected.length}`);
    }
  }

  fs.mkdirSync(options.outputDir, { recursive: true });

  const generatedAt = new Date().toISOString();
  const jsonOut = path.join(options.outputDir, "runtime-contract-audit.json");
  const mdOut = path.join(options.outputDir, "runtime-contract-audit.md");

  fs.writeFileSync(
    jsonOut,
    JSON.stringify(
      {
        generatedAt,
        options,
        summary: {
          endpointsTested: results.length,
          matchedInNewInventory: results.filter((r) => r.matchedInNewInventory).length,
          missingInNewInventory: results.filter((r) => !r.matchedInNewInventory).length,
          reachableInNew: results.filter((r) => r.reachableInNew).length,
          new404: results.filter((r) => r.newer.status === 404).length,
          old404: results.filter((r) => r.old.status === 404).length,
          statusExactMatch: results.filter((r) => r.statusExactMatch).length,
          statusClassMatch: results.filter((r) => r.statusClassMatch).length,
          shapeExactMatch: results.filter((r) => r.shapeExactMatch).length,
          acceptedDeviations: results.filter((r) => Boolean(r.acceptedDeviation)).length,
        },
        results,
      },
      null,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(mdOut, toMarkdownReport(generatedAt, options, results), "utf8");

  // eslint-disable-next-line no-console
  console.log(`Runtime contract audit generated:`);
  // eslint-disable-next-line no-console
  console.log(`- ${jsonOut}`);
  // eslint-disable-next-line no-console
  console.log(`- ${mdOut}`);
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error("runtime-contract-audit failed:", error);
  process.exit(1);
});
