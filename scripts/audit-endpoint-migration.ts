import fs from "node:fs";
import path from "node:path";

type ServiceSpec = {
  name: string;
  entryFile: string;
  source: "old" | "new";
};

type Endpoint = {
  source: "old" | "new";
  service: string;
  method: string;
  path: string;
  file: string;
  line: number;
};

type ModuleAnalysisContext = {
  source: "old" | "new";
  service: string;
  endpoints: Endpoint[];
  visited: Set<string>;
};

const OLD_ROOT = "c:/development";
const NEW_ROOT = "c:/development/new-restronearme-backend-implementation";
const OUTPUT_DIR = path.join(NEW_ROOT, "reports");

const SERVICES: ServiceSpec[] = [
  {
    name: "old-api-service",
    entryFile: path.join(OLD_ROOT, "restronearme-api-service/index.js"),
    source: "old",
  },
  {
    name: "old-menu-backend",
    entryFile: path.join(OLD_ROOT, "menu-backend/index.ts"),
    source: "old",
  },
  {
    name: "old-live-sockets",
    entryFile: path.join(OLD_ROOT, "restronearme-live-sockets-service/src/index.js"),
    source: "old",
  },
  {
    name: "old-outbox-worker",
    entryFile: path.join(OLD_ROOT, "restronearme-outbox-worker-service/src/index.js"),
    source: "old",
  },
  {
    name: "new-core-platform",
    entryFile: path.join(NEW_ROOT, "restronearme-core-platform-service/src/index.ts"),
    source: "new",
  },
  {
    name: "new-catalog",
    entryFile: path.join(NEW_ROOT, "restronearme-catalog-service/src/index.ts"),
    source: "new",
  },
  {
    name: "new-menu-backend",
    entryFile: path.join(NEW_ROOT, "restronearme-menu-backend-service/src/index.ts"),
    source: "new",
  },
  {
    name: "new-operations",
    entryFile: path.join(NEW_ROOT, "restronearme-operation-service/src/app.ts"),
    source: "new",
  },
  {
    name: "new-live-sockets",
    entryFile: path.join(NEW_ROOT, "restronearme-live-sockets-service/src/index.ts"),
    source: "new",
  },
  {
    name: "new-outbox-worker",
    entryFile: path.join(NEW_ROOT, "restronearme-outbox-worker-service/src/index.ts"),
    source: "new",
  },
];

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "options", "head", "all"];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseRouterVariableNames(text: string): Set<string> {
  const names = new Set<string>(["router", "app"]);

  const routerPattern = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:Router|express\.Router)\s*\(/g;
  for (const match of text.matchAll(routerPattern)) {
    names.add(match[1]);
  }

  return names;
}

function buildReceiverPattern(routerNames: Set<string>): string {
  return Array.from(routerNames)
    .map((name) => escapeRegex(name))
    .join("|");
}

function readText(filePath: string): string {
  return fs.readFileSync(filePath, "utf8");
}

function fileExists(filePath: string): boolean {
  return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

function normalizeFilePath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function toLineNumber(text: string, index: number): number {
  return text.slice(0, index).split(/\r?\n/).length;
}

function trimTrailingSlash(value: string): string {
  if (value === "/") {
    return value;
  }
  return value.replace(/\/+$/, "");
}

function combinePaths(base: string, segment: string): string {
  if (!segment) {
    return base || "/";
  }

  if (segment === "/") {
    return base || "/";
  }

  const normalizedBase = base === "/" ? "" : trimTrailingSlash(base || "");
  const normalizedSegment = segment.startsWith("/") ? segment : `/${segment}`;
  const full = `${normalizedBase}${normalizedSegment}`.replace(/\/+/g, "/");

  return full || "/";
}

function resolveImportPath(fromFile: string, importPath: string): string | null {
  if (!importPath.startsWith(".")) {
    return null;
  }

  const fromDir = path.dirname(fromFile);
  const base = path.resolve(fromDir, importPath);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.js`,
    `${base}.tsx`,
    `${base}.jsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
  ];

  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }

  return null;
}

function parseVariableModuleMap(filePath: string, text: string): Map<string, string> {
  const map = new Map<string, string>();

  const requirePattern = /const\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["'`]([^"'`]+)["'`]\s*\)/g;
  for (const match of text.matchAll(requirePattern)) {
    const variable = match[1];
    const importPath = match[2];
    const resolved = resolveImportPath(filePath, importPath);
    if (resolved) {
      map.set(variable, resolved);
    }
  }

  const importDefaultPattern = /import\s+([A-Za-z_$][\w$]*)\s+from\s+["'`]([^"'`]+)["'`]/g;
  for (const match of text.matchAll(importDefaultPattern)) {
    const variable = match[1];
    const importPath = match[2];
    const resolved = resolveImportPath(filePath, importPath);
    if (resolved) {
      map.set(variable, resolved);
    }
  }

  const importDefaultNamedPattern = /import\s+([A-Za-z_$][\w$]*)\s*,\s*\{([^}]+)\}\s+from\s+["'`]([^"'`]+)["'`]/g;
  for (const match of text.matchAll(importDefaultNamedPattern)) {
    const defaultVariable = match[1];
    const namedVariablesRaw = match[2];
    const importPath = match[3];
    const resolved = resolveImportPath(filePath, importPath);
    if (!resolved) {
      continue;
    }

    map.set(defaultVariable, resolved);

    namedVariablesRaw
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0)
      .forEach((token) => {
        const asMatch = token.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        const variable = asMatch ? asMatch[2] : token;
        map.set(variable, resolved);
      });
  }

  const importNamedPattern = /import\s+\{([^}]+)\}\s+from\s+["'`]([^"'`]+)["'`]/g;
  for (const match of text.matchAll(importNamedPattern)) {
    const namedVariablesRaw = match[1];
    const importPath = match[2];
    const resolved = resolveImportPath(filePath, importPath);
    if (!resolved) {
      continue;
    }

    namedVariablesRaw
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0)
      .forEach((token) => {
        const asMatch = token.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
        const variable = asMatch ? asMatch[2] : token;
        map.set(variable, resolved);
      });
  }

  return map;
}

function parseStaticPathConfigMap(text: string): Map<string, string[]> {
  const map = new Map<string, string[]>();

  const configArrayPattern = /const\s+([A-Za-z_$][\w$]*)[^=]*=\s*\[([\s\S]*?)\]\s*;/g;
  for (const match of text.matchAll(configArrayPattern)) {
    const configName = match[1];
    const arrayBody = match[2] ?? "";

    const paths: string[] = [];
    const pathPropertyPattern = /\bpath\s*:\s*["'`]([^"'`]+)["'`]/g;
    for (const pathMatch of arrayBody.matchAll(pathPropertyPattern)) {
      paths.push(pathMatch[1]);
    }

    if (paths.length > 0) {
      map.set(configName, paths);
    }
  }

  return map;
}

function addTemplateLoopRoutes(
  text: string,
  filePath: string,
  mountPrefix: string,
  context: ModuleAnalysisContext,
): void {
  const configPathMap = parseStaticPathConfigMap(text);
  if (configPathMap.size === 0) {
    return;
  }

  const forOfPattern = /for\s*\(\s*const\s+([A-Za-z_$][\w$]*)\s+of\s+([A-Za-z_$][\w$]*)\s*\)\s*\{([\s\S]*?)\n\}/g;
  for (const loopMatch of text.matchAll(forOfPattern)) {
    const loopVariable = loopMatch[1];
    const configName = loopMatch[2];
    const loopBody = loopMatch[3] ?? "";
    const configPaths = configPathMap.get(configName);

    if (!configPaths || configPaths.length === 0) {
      continue;
    }

    const templateRoutePattern = new RegExp(
      "\\b(?:router|app)\\.(" + HTTP_METHODS.join("|") + ")\\(\\s*`([^`]+)`",
      "g",
    );

    for (const routeMatch of loopBody.matchAll(templateRoutePattern)) {
      const method = routeMatch[1];
      const templatePath = routeMatch[2];
      const placeholderPattern = new RegExp(`\\$\\{\\s*${loopVariable}\\.path\\s*\\}`, "g");

      for (const itemPath of configPaths) {
        const resolvedPath = templatePath.replace(placeholderPattern, itemPath);

        if (resolvedPath === templatePath) {
          continue;
        }

        // Skip templates that still contain unresolved substitutions.
        if (resolvedPath.includes("${")) {
          continue;
        }

        const fullPath = combinePaths(mountPrefix, resolvedPath);
        addEndpoint(context, filePath, method, fullPath, loopMatch.index ?? 0);
      }
    }
  }
}

function addEndpoint(
  context: ModuleAnalysisContext,
  filePath: string,
  method: string,
  fullPath: string,
  index: number,
): void {
  context.endpoints.push({
    source: context.source,
    service: context.service,
    method: method.toUpperCase(),
    path: fullPath,
    file: normalizeFilePath(filePath),
    line: toLineNumber(readText(filePath), index),
  });
}

function analyzeRouterModule(
  filePath: string,
  mountPrefix: string,
  context: ModuleAnalysisContext,
): void {
  const cacheKey = `${normalizeFilePath(filePath)}|${mountPrefix}`;
  if (context.visited.has(cacheKey)) {
    return;
  }
  context.visited.add(cacheKey);

  const text = readText(filePath);
  const varMap = parseVariableModuleMap(filePath, text);
  const receiverPattern = buildReceiverPattern(parseRouterVariableNames(text));

  const methodPattern = new RegExp(
    `\\b(?:${receiverPattern})\\.(${HTTP_METHODS.join("|")})\\(\\s*["']([^"']+)["']`,
    "g",
  );
  for (const match of text.matchAll(methodPattern)) {
    const method = match[1];
    const routePath = match[2];
    const fullPath = combinePaths(mountPrefix, routePath);
    addEndpoint(context, filePath, method, fullPath, match.index ?? 0);
  }

  addTemplateLoopRoutes(text, filePath, mountPrefix, context);

  const routeChainPattern = new RegExp(
    `\\b(?:${receiverPattern})\\.route\\(\\s*["']([^"']+)["']\\s*\\)([\\s\\S]*?);`,
    "g",
  );
  for (const match of text.matchAll(routeChainPattern)) {
    const routePath = match[1];
    const chainBody = match[2] ?? "";
    const fullPath = combinePaths(mountPrefix, routePath);
    const methodCallPattern = /\.([a-z]+)\s*\(/g;

    for (const methodMatch of chainBody.matchAll(methodCallPattern)) {
      const method = methodMatch[1].toLowerCase();
      if (!HTTP_METHODS.includes(method)) {
        continue;
      }
      addEndpoint(context, filePath, method, fullPath, match.index ?? 0);
    }
  }

  const nestedUsePatterns = [
    new RegExp(`\\b(?:${receiverPattern})\\.use\\(\\s*["']([^"']+)["']\\s*,\\s*([A-Za-z_$][\\w$]*)`, "g"),
    new RegExp(
      `\\b(?:${receiverPattern})\\.use\\(\\s*["']([^"']+)["']\\s*,\\s*[A-Za-z_$][\\w$]*\\([^)]*\\)\\s*,\\s*([A-Za-z_$][\\w$]*)`,
      "g",
    ),
    new RegExp(
      `\\b(?:${receiverPattern})\\.use\\(\\s*["']([^"']+)["']\\s*,\\s*[A-Za-z_$][\\w$]*\\s*,\\s*([A-Za-z_$][\\w$]*)`,
      "g",
    ),
  ];

  for (const nestedUsePattern of nestedUsePatterns) {
    for (const match of text.matchAll(nestedUsePattern)) {
      const nestedPrefix = match[1];
      const variable = match[2];
      const nestedModule = varMap.get(variable);
      if (!nestedModule) {
        continue;
      }

      analyzeRouterModule(nestedModule, combinePaths(mountPrefix, nestedPrefix), context);
    }
  }
}

function analyzeService(service: ServiceSpec): Endpoint[] {
  const text = readText(service.entryFile);
  const varMap = parseVariableModuleMap(service.entryFile, text);

  const context: ModuleAnalysisContext = {
    source: service.source,
    service: service.name,
    endpoints: [],
    visited: new Set<string>(),
  };

  const directMethodPattern = new RegExp(
    `\\bapp\\.(${HTTP_METHODS.join("|")})\\(\\s*["']([^"']+)["']`,
    "g",
  );
  for (const match of text.matchAll(directMethodPattern)) {
    const method = match[1];
    const routePath = match[2];
    addEndpoint(context, service.entryFile, method, combinePaths("", routePath), match.index ?? 0);
  }

  const appUsePatterns = [
    /\bapp\.use\(\s*["'`]([^"'`]+)["'`]\s*,\s*([A-Za-z_$][\w$]*)/g,
    /\bapp\.use\(\s*["'`]([^"'`]+)["'`]\s*,\s*[A-Za-z_$][\w$]*\([^)]*\)\s*,\s*([A-Za-z_$][\w$]*)/g,
    /\bapp\.use\(\s*["'`]([^"'`]+)["'`]\s*,\s*[A-Za-z_$][\w$]*\s*,\s*([A-Za-z_$][\w$]*)/g,
  ];

  for (const appUsePattern of appUsePatterns) {
    for (const match of text.matchAll(appUsePattern)) {
      const mountPath = match[1];
      const variable = match[2];
      const modulePath = varMap.get(variable);
      if (!modulePath) {
        continue;
      }

      analyzeRouterModule(modulePath, mountPath, context);
    }
  }

  const unique = new Map<string, Endpoint>();
  for (const endpoint of context.endpoints) {
    const key = `${endpoint.service}|${endpoint.method}|${endpoint.path}`;
    if (!unique.has(key)) {
      unique.set(key, endpoint);
    }
  }

  return Array.from(unique.values()).sort((a, b) => {
    if (a.path !== b.path) {
      return a.path.localeCompare(b.path);
    }
    if (a.method !== b.method) {
      return a.method.localeCompare(b.method);
    }
    return a.service.localeCompare(b.service);
  });
}

function endpointKey(endpoint: Endpoint): string {
  return `${endpoint.method} ${endpoint.path}`;
}

function writeJson(filePath: string, value: unknown): void {
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

function writeText(filePath: string, value: string): void {
  fs.writeFileSync(filePath, value, "utf8");
}

function summarizeBySource(endpoints: Endpoint[], source: "old" | "new"): Endpoint[] {
  return endpoints.filter((endpoint) => endpoint.source === source);
}

function groupByService(endpoints: Endpoint[]): Map<string, Endpoint[]> {
  const map = new Map<string, Endpoint[]>();
  for (const endpoint of endpoints) {
    const items = map.get(endpoint.service) ?? [];
    items.push(endpoint);
    map.set(endpoint.service, items);
  }
  return map;
}

function toMarkdownReport(params: {
  oldEndpoints: Endpoint[];
  newEndpoints: Endpoint[];
  missingInNew: Endpoint[];
  newOnly: Endpoint[];
  generatedAt: string;
}): string {
  const { oldEndpoints, newEndpoints, missingInNew, newOnly, generatedAt } = params;

  const oldCount = oldEndpoints.length;
  const newCount = newEndpoints.length;
  const missingCount = missingInNew.length;
  const migratedCount = oldCount - missingCount;
  const coverage = oldCount > 0 ? ((migratedCount / oldCount) * 100).toFixed(2) : "0.00";

  const oldServices = groupByService(oldEndpoints);
  const newServices = groupByService(newEndpoints);

  const lines: string[] = [];
  lines.push("# Endpoint Migration Audit Report");
  lines.push("");
  lines.push(`Generated At: ${generatedAt}`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Old endpoint surface: ${oldCount}`);
  lines.push(`- New endpoint surface: ${newCount}`);
  lines.push(`- Migrated old endpoints found in new: ${migratedCount}`);
  lines.push(`- Missing in new: ${missingCount}`);
  lines.push(`- Coverage by method+path: ${coverage}%`);
  lines.push("");

  lines.push("## Old Services Endpoint Counts");
  lines.push("");
  for (const [service, endpoints] of oldServices.entries()) {
    lines.push(`- ${service}: ${endpoints.length}`);
  }
  lines.push("");

  lines.push("## New Services Endpoint Counts");
  lines.push("");
  for (const [service, endpoints] of newServices.entries()) {
    lines.push(`- ${service}: ${endpoints.length}`);
  }
  lines.push("");

  lines.push("## Missing Endpoints In New Architecture");
  lines.push("");
  if (missingInNew.length === 0) {
    lines.push("- None");
  } else {
    for (const endpoint of missingInNew) {
      lines.push(
        `- ${endpoint.method} ${endpoint.path} (from ${endpoint.service} at ${endpoint.file}:${endpoint.line})`,
      );
    }
  }
  lines.push("");

  lines.push("## Endpoints Present Only In New Architecture");
  lines.push("");
  if (newOnly.length === 0) {
    lines.push("- None");
  } else {
    for (const endpoint of newOnly) {
      lines.push(
        `- ${endpoint.method} ${endpoint.path} (${endpoint.service} at ${endpoint.file}:${endpoint.line})`,
      );
    }
  }
  lines.push("");

  lines.push("## Root Endpoint Check");
  lines.push("");
  const oldRoot = oldEndpoints.filter((e) => e.path === "/" || e.path === "");
  const newRoot = newEndpoints.filter((e) => e.path === "/" || e.path === "");
  lines.push(`- Old root endpoint count: ${oldRoot.length}`);
  lines.push(`- New root endpoint count: ${newRoot.length}`);
  lines.push("- Note: If both are zero, root defaults to framework 404 behavior in both architectures.");
  lines.push("");

  lines.push("## Contract Parity Scope");
  lines.push("");
  lines.push("- This automated audit verifies method+path migration coverage from source code.");
  lines.push("- Request/response format parity requires runtime contract tests per endpoint using fixture payloads and golden responses.");
  lines.push("- Use this report to focus contract tests on the missing list and high-risk modified endpoints.");

  return lines.join("\n");
}

function main(): void {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const allEndpoints = SERVICES.flatMap((service) => analyzeService(service));
  const oldEndpoints = summarizeBySource(allEndpoints, "old");
  const newEndpoints = summarizeBySource(allEndpoints, "new");

  const oldKeyToEndpoint = new Map<string, Endpoint>();
  for (const endpoint of oldEndpoints) {
    oldKeyToEndpoint.set(endpointKey(endpoint), endpoint);
  }

  const newKeySet = new Set<string>(newEndpoints.map(endpointKey));
  const missingInNew = Array.from(oldKeyToEndpoint.entries())
    .filter(([key]) => !newKeySet.has(key))
    .map(([, endpoint]) => endpoint)
    .sort((a, b) => endpointKey(a).localeCompare(endpointKey(b)));

  const oldKeySet = new Set<string>(oldEndpoints.map(endpointKey));
  const newOnly = newEndpoints
    .filter((endpoint) => !oldKeySet.has(endpointKey(endpoint)))
    .sort((a, b) => endpointKey(a).localeCompare(endpointKey(b)));

  const generatedAt = new Date().toISOString();

  const reportJson = {
    generatedAt,
    summary: {
      oldEndpointCount: oldEndpoints.length,
      newEndpointCount: newEndpoints.length,
      migratedCount: oldEndpoints.length - missingInNew.length,
      missingCount: missingInNew.length,
      coveragePercent:
        oldEndpoints.length > 0
          ? Number((((oldEndpoints.length - missingInNew.length) / oldEndpoints.length) * 100).toFixed(2))
          : 0,
    },
    missingInNew,
    newOnly,
    oldEndpoints,
    newEndpoints,
  };

  writeJson(path.join(OUTPUT_DIR, "endpoint-migration-audit.json"), reportJson);
  writeText(
    path.join(OUTPUT_DIR, "endpoint-migration-audit.md"),
    toMarkdownReport({
      oldEndpoints,
      newEndpoints,
      missingInNew,
      newOnly,
      generatedAt,
    }),
  );

  // eslint-disable-next-line no-console
  console.log("Endpoint migration audit generated:");
  // eslint-disable-next-line no-console
  console.log(`- ${path.join(OUTPUT_DIR, "endpoint-migration-audit.json")}`);
  // eslint-disable-next-line no-console
  console.log(`- ${path.join(OUTPUT_DIR, "endpoint-migration-audit.md")}`);
  // eslint-disable-next-line no-console
  console.log(
    `Summary: old=${oldEndpoints.length}, new=${newEndpoints.length}, missing=${missingInNew.length}, coverage=${reportJson.summary.coveragePercent}%`,
  );
}

main();
