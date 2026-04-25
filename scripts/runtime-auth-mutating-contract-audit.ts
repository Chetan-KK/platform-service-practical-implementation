import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

type CliOptions = {
  oldBaseUrl: string;
  menuUrl: string;
  coreUrl: string;
  operationsUrl: string;
  outputDir: string;
  timeoutMs: number;
  includeDangerousSettings: boolean;
  fixtureSubdomain?: string;
};

type FixtureUser = {
  id: string;
  email: string;
  role: string;
  subdomain: string | null;
};

type HttpObservation = {
  status: number;
  contentType: string;
  isJson: boolean;
  topLevelKeys: string[];
  shapeHash: string;
  bodyPreview: string;
  parsedBody: unknown;
  error?: string;
};

type OperationResult = {
  label: string;
  method: string;
  endpoint: string;
  old: HttpObservation;
  newer: HttpObservation;
  acceptedDeviation?: string;
  statusExactMatch: boolean;
  statusClassMatch: boolean;
  topLevelKeysExactMatch: boolean;
  shapeExactMatch: boolean;
};

type TokenPayload = {
  token: string;
};

type ResourceTracker = {
  oldCategories: string[];
  newCategories: string[];
  oldFoodItems: string[];
  newFoodItems: string[];
  oldTimeSlots: string[];
  newTimeSlots: string[];
  oldCombos: string[];
  newCombos: string[];
};

type VisibilitySnapshot = {
  show_phone_number: boolean;
  show_whatsapp_number: boolean;
};

type ProfileSettingsSnapshot = {
  hotel_name: string | null;
  business_type: string | null;
  cuisine_types: string[];
  price_range: string | null;
  business_size: string | null;
  about_us: string | null;
  googlemaplink: string | null;
  use_cgst: boolean;
  cgst: number | null;
  use_sgst: boolean;
  sgst: number | null;
  use_ugst: boolean;
  ugst: number | null;
  use_fssai: boolean;
  fssai_number: string | null;
  use_gstin: boolean;
  gstin: string | null;
};

type SettingsRestoreState = {
  oldShowAddItems?: boolean;
  newShowAddItems?: boolean;
  oldTakeaway?: boolean;
  newTakeaway?: boolean;
  oldVisibility?: VisibilitySnapshot;
  newVisibility?: VisibilitySnapshot;
  oldInstagramLink?: string;
  newInstagramLink?: string;
  oldProfileSettings?: ProfileSettingsSnapshot;
  newProfileSettings?: ProfileSettingsSnapshot;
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

  const timeoutMsRaw = options.get("timeout-ms") ?? "10000";
  const timeoutMs = Number(timeoutMsRaw);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid --timeout-ms value: ${timeoutMsRaw}`);
  }

  const includeDangerousRaw = (options.get("include-dangerous-settings") ?? "false").toLowerCase();
  if (!["true", "false"].includes(includeDangerousRaw)) {
    throw new Error(
      `Invalid --include-dangerous-settings value: ${includeDangerousRaw}. Use true or false.`,
    );
  }

  const fixtureSubdomainRaw = options.get("fixture-subdomain")?.trim();
  const fixtureSubdomain =
    fixtureSubdomainRaw && fixtureSubdomainRaw.length > 0 ? fixtureSubdomainRaw.toLowerCase() : undefined;

  if (includeDangerousRaw === "true" && !fixtureSubdomain) {
    throw new Error(
      "--fixture-subdomain is required when --include-dangerous-settings=true to avoid accidental destructive execution.",
    );
  }

  return {
    oldBaseUrl: (options.get("old-base-url") ?? "http://localhost:3900").replace(/\/+$/, ""),
    menuUrl: (options.get("menu-url") ?? "http://localhost:3003").replace(/\/+$/, ""),
    coreUrl: (options.get("core-url") ?? "http://localhost:3010").replace(/\/+$/, ""),
    operationsUrl: (options.get("operations-url") ?? "http://localhost:3013").replace(/\/+$/, ""),
    outputDir:
      options.get("output-dir") ??
      "c:/development/new-restronearme-backend-implementation/reports",
    timeoutMs,
    includeDangerousSettings: includeDangerousRaw === "true",
    fixtureSubdomain,
  };
}

function statusClass(status: number): number {
  if (status <= 0) {
    return 0;
  }
  return Math.floor(status / 100);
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

function isDisposableSubdomain(subdomain: string | null): boolean {
  if (!subdomain) {
    return false;
  }

  return /(test|demo|sandbox|qa|staging|dev|temp|trial)/i.test(subdomain);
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

async function loadOwnerFixture(databaseUrl: string, fixtureSubdomain?: string): Promise<FixtureUser> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const values: string[] = [];
    let query = `
      SELECT id, email, role, subdomain
      FROM users
      WHERE role = 'OWNER'
        AND is_active = true
        AND "isEmailVerified" = true
    `;

    if (fixtureSubdomain) {
      values.push(fixtureSubdomain);
      query += `
        AND subdomain = $1
      `;
    }

    query += `
      ORDER BY "updatedAt" DESC NULLS LAST
      LIMIT 1
    `;

    const result = await client.query<FixtureUser>(query, values);
    if (result.rows.length === 0) {
      if (fixtureSubdomain) {
        throw new Error(
          `No active verified OWNER user found for local mutating fixture run with subdomain=${fixtureSubdomain}`,
        );
      }
      throw new Error("No active verified OWNER user found for local mutating fixture run");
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

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new Error("Token issuer returned non-JSON response");
  }

  const token =
    parsed &&
    typeof parsed === "object" &&
    "token" in parsed &&
    typeof (parsed as TokenPayload).token === "string"
      ? (parsed as TokenPayload).token
      : null;

  if (!token) {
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
    const contentType = response.headers.get("content-type") ?? "";
    const isJson = contentType.toLowerCase().includes("application/json");

    let parsedBody: unknown = null;
    let topLevelKeys: string[] = [];
    if (isJson && rawText.trim()) {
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
      contentType,
      isJson,
      topLevelKeys,
      shapeHash: parsedBody !== null ? shapeHashOf(parsedBody) : "",
      bodyPreview: rawText.slice(0, 600),
      parsedBody,
    };
  } catch (error) {
    return {
      status: 0,
      contentType: "",
      isJson: false,
      topLevelKeys: [],
      shapeHash: "",
      bodyPreview: "",
      parsedBody: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractId(response: HttpObservation): string | null {
  if (!response.parsedBody || typeof response.parsedBody !== "object") {
    return null;
  }

  const obj = response.parsedBody as Record<string, unknown>;
  if (typeof obj.id === "string") {
    return obj.id;
  }
  if (obj.combo && typeof obj.combo === "object") {
    const maybeId = (obj.combo as Record<string, unknown>).id;
    if (typeof maybeId === "string") {
      return maybeId;
    }
  }
  if (obj.time_slot && typeof obj.time_slot === "object") {
    const maybeId = (obj.time_slot as Record<string, unknown>).id;
    if (typeof maybeId === "string") {
      return maybeId;
    }
  }
  if (obj.deletedItem && typeof obj.deletedItem === "object") {
    const maybeId = (obj.deletedItem as Record<string, unknown>).id;
    if (typeof maybeId === "string") {
      return maybeId;
    }
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function asStringOrNull(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  return value === null ? null : null;
}

function asBooleanOrDefault(value: unknown, defaultValue = false): boolean {
  return typeof value === "boolean" ? value : defaultValue;
}

function asNumberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.filter((entry): entry is string => typeof entry === "string");
}

function extractShowAddItems(response: HttpObservation): boolean | null {
  const obj = asRecord(response.parsedBody);
  if (!obj) {
    return null;
  }

  if (typeof obj.show_add_items === "boolean") {
    return obj.show_add_items;
  }
  if (typeof obj.showAddItems === "boolean") {
    return obj.showAddItems;
  }

  return null;
}

function extractTakeaway(response: HttpObservation): boolean | null {
  const obj = asRecord(response.parsedBody);
  if (!obj) {
    return null;
  }

  if (typeof obj.is_takeaway === "boolean") {
    return obj.is_takeaway;
  }
  if (typeof obj.isTakeaway === "boolean") {
    return obj.isTakeaway;
  }

  return null;
}

function extractVisibility(response: HttpObservation): VisibilitySnapshot | null {
  const obj = asRecord(response.parsedBody);
  if (!obj) {
    return null;
  }

  const visibility = asRecord(obj.visibility_settings);
  if (!visibility) {
    return null;
  }

  const showPhone = visibility.show_phone_number;
  const showWhatsapp = visibility.show_whatsapp_number;
  if (typeof showPhone !== "boolean" || typeof showWhatsapp !== "boolean") {
    return null;
  }

  return {
    show_phone_number: showPhone,
    show_whatsapp_number: showWhatsapp,
  };
}

function extractInstagramLink(response: HttpObservation): string | null {
  const obj = asRecord(response.parsedBody);
  if (!obj) {
    return null;
  }

  const contact = asRecord(obj.contact_info);
  if (!contact) {
    return null;
  }

  const instagram = contact.instagram_link;
  if (typeof instagram !== "string") {
    return null;
  }

  return instagram;
}

function extractProfileSettings(response: HttpObservation): ProfileSettingsSnapshot | null {
  const obj = asRecord(response.parsedBody);
  if (!obj) {
    return null;
  }

  const profile = asRecord(obj.profile);
  if (!profile) {
    return null;
  }

  return {
    hotel_name: asStringOrNull(profile.hotel_name),
    business_type: asStringOrNull(profile.business_type),
    cuisine_types: asStringArray(profile.cuisine_types),
    price_range: asStringOrNull(profile.price_range),
    business_size: asStringOrNull(profile.business_size),
    about_us: asStringOrNull(profile.about_us),
    googlemaplink: asStringOrNull(profile.googlemaplink),
    use_cgst: asBooleanOrDefault(profile.use_cgst, false),
    cgst: asNumberOrNull(profile.cgst),
    use_sgst: asBooleanOrDefault(profile.use_sgst, false),
    sgst: asNumberOrNull(profile.sgst),
    use_ugst: asBooleanOrDefault(profile.use_ugst, false),
    ugst: asNumberOrNull(profile.ugst),
    use_fssai: asBooleanOrDefault(profile.use_fssai, false),
    fssai_number: asStringOrNull(profile.fssai_number),
    use_gstin: asBooleanOrDefault(profile.use_gstin, false),
    gstin: asStringOrNull(profile.gstin),
  };
}

function compareOperation(
  label: string,
  method: string,
  endpoint: string,
  oldObs: HttpObservation,
  newObs: HttpObservation,
): OperationResult {
  const acceptedDeviation = getAcceptedDeviationReason(label, oldObs, newObs);

  return {
    label,
    method,
    endpoint,
    old: oldObs,
    newer: newObs,
    acceptedDeviation: acceptedDeviation ?? undefined,
    statusExactMatch: acceptedDeviation ? true : oldObs.status === newObs.status,
    statusClassMatch: acceptedDeviation
      ? true
      : statusClass(oldObs.status) === statusClass(newObs.status),
    topLevelKeysExactMatch:
      oldObs.topLevelKeys.length === newObs.topLevelKeys.length &&
      oldObs.topLevelKeys.every((key, idx) => key === newObs.topLevelKeys[idx]),
    shapeExactMatch: oldObs.shapeHash === newObs.shapeHash,
  };
}

function getAcceptedDeviationReason(
  label: string,
  oldObs: HttpObservation,
  newObs: HttpObservation,
): string | null {
  if (
    label === "ads.delete.synthetic" &&
    oldObs.status === 500 &&
    newObs.status === 404
  ) {
    return "Accepted legacy deviation: old service returns 500 for missing ad, new service returns correct 404.";
  }

  return null;
}

async function safeDelete(
  baseUrl: string,
  endpointPath: string,
  token: string,
  subdomain: string,
  syntheticIp: string,
  timeoutMs: number,
): Promise<void> {
  await requestWithAuth(
    baseUrl,
    "DELETE",
    endpointPath,
    token,
    subdomain,
    syntheticIp,
    timeoutMs,
  );
}

function toMarkdownReport(
  generatedAt: string,
  fixture: FixtureUser,
  options: CliOptions,
  results: OperationResult[],
): string {
  const acceptedDeviations = results.filter((r) => typeof r.acceptedDeviation === "string");
  const statusExact = results.filter((r) => r.statusExactMatch).length;
  const statusClass = results.filter((r) => r.statusClassMatch).length;
  const keyExact = results.filter((r) => r.topLevelKeysExactMatch).length;
  const shapeExact = results.filter((r) => r.shapeExactMatch).length;

  const mismatches = results.filter((r) => !(r.statusExactMatch && r.shapeExactMatch));

  const lines: string[] = [];
  lines.push("# Runtime Authenticated Mutating Contract Audit Report");
  lines.push("");
  lines.push(`Generated At: ${generatedAt}`);
  lines.push(`Fixture Owner: ${maskEmail(fixture.email)} (${fixture.subdomain ?? "no-subdomain"})`);
  lines.push("");
  lines.push("## Summary");
  lines.push("");
  lines.push(`- Mutating operations tested: ${results.length}`);
  lines.push(`- Exact status matches: ${statusExact}`);
  lines.push(`- Status class matches: ${statusClass}`);
  lines.push(`- Top-level key matches: ${keyExact}`);
  lines.push(`- Shape signature matches: ${shapeExact}`);
  lines.push(`- Accepted known deviations: ${acceptedDeviations.length}`);
  lines.push("");
  lines.push("## Operation Results");
  lines.push("");
  for (const item of results) {
    lines.push(
      `- ${item.label} | ${item.method} ${item.endpoint} | old=${item.old.status} new=${item.newer.status} | oldKeys=[${item.old.topLevelKeys.join(",")}] newKeys=[${item.newer.topLevelKeys.join(",")}]`,
    );
  }

  lines.push("");
  lines.push("## Mismatch Focus");
  lines.push("");
  if (mismatches.length === 0) {
    lines.push("- None");
  } else {
    for (const item of mismatches) {
      lines.push(
        `- ${item.label} | old=${item.old.status} new=${item.newer.status} | oldShape=${item.old.shapeHash.slice(0, 10)} newShape=${item.newer.shapeHash.slice(0, 10)}`,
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
        `- ${item.label} | ${item.method} ${item.endpoint} | old=${item.old.status} new=${item.newer.status} | ${item.acceptedDeviation}`,
      );
    }
  }

  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push("- Local-only run with authenticated fixture token.");
  lines.push(
    `- Fixture selector: ${options.fixtureSubdomain ?? "latest active OWNER fixture"}.`,
  );
  lines.push("- Mutating calls use generated test resources and include cleanup.");
  lines.push(
    `- Dangerous settings endpoints (${"DELETE /api/settings/danger/reset-all"}, ${"DELETE /api/settings/danger/delete-account"}) are ${options.includeDangerousSettings ? "included via explicit opt-in" : "excluded by default"}.`,
  );
  lines.push("- Scope includes safe fixture operations for settings, categories, food items, combos, and time slots.");
  lines.push("- Scope also includes synthetic operation-domain mutating probes (owner/staff/tables/ads) routed to the new operations service.");

  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  const fixture = await loadOwnerFixture(databaseUrl, options.fixtureSubdomain);
  if (options.includeDangerousSettings && !isDisposableSubdomain(fixture.subdomain)) {
    throw new Error(
      `Dangerous settings execution is only allowed on disposable fixture subdomains. Resolved fixture '${fixture.subdomain ?? "null"}' is not disposable-like.`,
    );
  }
  const token = await issueToken(options.coreUrl, fixture);
  const subdomain = fixture.subdomain ?? "demo";

  const resources: ResourceTracker = {
    oldCategories: [],
    newCategories: [],
    oldFoodItems: [],
    newFoodItems: [],
    oldTimeSlots: [],
    newTimeSlots: [],
    oldCombos: [],
    newCombos: [],
  };

  const results: OperationResult[] = [];
  let reqIndex = 0;
  const nextIp = (): string => {
    reqIndex += 1;
    return `10.30.${Math.floor(reqIndex / 250)}.${(reqIndex % 250) + 1}`;
  };

  const unique = Date.now().toString(36);
  const settingsRestoreState: SettingsRestoreState = {};

  try {
    // Settings show-add-items toggle
    const [oldShowAddItemsGet, newShowAddItemsGet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "GET",
        "/api/settings/show-add-items",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "GET",
        "/api/settings/show-add-items",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    const oldShowAddItemsValue = extractShowAddItems(oldShowAddItemsGet) ?? true;
    const newShowAddItemsValue = extractShowAddItems(newShowAddItemsGet) ?? true;
    if (extractShowAddItems(oldShowAddItemsGet) === null || extractShowAddItems(newShowAddItemsGet) === null) {
      // eslint-disable-next-line no-console
      console.warn("Show-add-items snapshot unavailable in old/new services; using fallback defaults");
    }
    settingsRestoreState.oldShowAddItems = oldShowAddItemsValue;
    settingsRestoreState.newShowAddItems = newShowAddItemsValue;

    const [oldShowAddItemsSet, newShowAddItemsSet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/show-add-items",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: !oldShowAddItemsValue },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/show-add-items",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: !newShowAddItemsValue },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.show-add-items.toggle",
        "PUT",
        "/api/settings/show-add-items",
        oldShowAddItemsSet,
        newShowAddItemsSet,
      ),
    );

    // Settings takeaway toggle
    const [oldTakeawayGet, newTakeawayGet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "GET",
        "/api/settings/takeaway",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "GET",
        "/api/settings/takeaway",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    const oldTakeawayValue = extractTakeaway(oldTakeawayGet) ?? false;
    const newTakeawayValue = extractTakeaway(newTakeawayGet) ?? false;
    if (extractTakeaway(oldTakeawayGet) === null || extractTakeaway(newTakeawayGet) === null) {
      // eslint-disable-next-line no-console
      console.warn("Takeaway snapshot unavailable in old/new services; using fallback defaults");
    }
    settingsRestoreState.oldTakeaway = oldTakeawayValue;
    settingsRestoreState.newTakeaway = newTakeawayValue;

    const [oldTakeawaySet, newTakeawaySet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/takeaway",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: !oldTakeawayValue },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/takeaway",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: !newTakeawayValue },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.takeaway.toggle",
        "PUT",
        "/api/settings/takeaway",
        oldTakeawaySet,
        newTakeawaySet,
      ),
    );

    // Settings visibility toggle
    const [oldVisibilityGet, newVisibilityGet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "GET",
        "/api/settings/visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "GET",
        "/api/settings/visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    const oldVisibilityValue = extractVisibility(oldVisibilityGet) ?? {
      show_phone_number: true,
      show_whatsapp_number: true,
    };
    const newVisibilityValue = extractVisibility(newVisibilityGet) ?? {
      show_phone_number: true,
      show_whatsapp_number: true,
    };
    if (!extractVisibility(oldVisibilityGet) || !extractVisibility(newVisibilityGet)) {
      // eslint-disable-next-line no-console
      console.warn("Visibility snapshot unavailable in old/new services; using fallback defaults");
    }
    settingsRestoreState.oldVisibility = oldVisibilityValue;
    settingsRestoreState.newVisibility = newVisibilityValue;

    const [oldVisibilitySet, newVisibilitySet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          show_phone_number: !oldVisibilityValue.show_phone_number,
          show_whatsapp_number: oldVisibilityValue.show_whatsapp_number,
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          show_phone_number: !newVisibilityValue.show_phone_number,
          show_whatsapp_number: newVisibilityValue.show_whatsapp_number,
        },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.visibility.toggle",
        "PUT",
        "/api/settings/visibility",
        oldVisibilitySet,
        newVisibilitySet,
      ),
    );

    // Settings contact instagram update
    const [oldContactGet, newContactGet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "GET",
        "/api/settings/contact",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "GET",
        "/api/settings/contact",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    const oldInstagramLink = extractInstagramLink(oldContactGet) ?? "";
    const newInstagramLink = extractInstagramLink(newContactGet) ?? "";
    if (extractInstagramLink(oldContactGet) === null || extractInstagramLink(newContactGet) === null) {
      // eslint-disable-next-line no-console
      console.warn("Contact instagram snapshot unavailable in old/new services; using fallback defaults");
    }
    settingsRestoreState.oldInstagramLink = oldInstagramLink;
    settingsRestoreState.newInstagramLink = newInstagramLink;

    const nextOldInstagramLink = oldInstagramLink.trim().length > 0
      ? `${oldInstagramLink}#mut-${unique}`
      : `https://example.com/mut-old-${unique}`;
    const nextNewInstagramLink = newInstagramLink.trim().length > 0
      ? `${newInstagramLink}#mut-${unique}`
      : `https://example.com/mut-new-${unique}`;

    const [oldContactSet, newContactSet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/contact",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { instagramLink: nextOldInstagramLink },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/contact",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { instagramLink: nextNewInstagramLink },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.contact.instagram.update",
        "PUT",
        "/api/settings/contact",
        oldContactSet,
        newContactSet,
      ),
    );

    // Settings profile field snapshot
    const [oldProfileGet, newProfileGet] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "GET",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "GET",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    const fallbackProfileSnapshot: ProfileSettingsSnapshot = {
      hotel_name: null,
      business_type: null,
      cuisine_types: [],
      price_range: null,
      business_size: null,
      about_us: null,
      googlemaplink: null,
      use_cgst: false,
      cgst: null,
      use_sgst: false,
      sgst: null,
      use_ugst: false,
      ugst: null,
      use_fssai: false,
      fssai_number: null,
      use_gstin: false,
      gstin: null,
    };
    const oldProfileSnapshot = extractProfileSettings(oldProfileGet) ?? fallbackProfileSnapshot;
    const newProfileSnapshot = extractProfileSettings(newProfileGet) ?? fallbackProfileSnapshot;
    if (!extractProfileSettings(oldProfileGet) || !extractProfileSettings(newProfileGet)) {
      // eslint-disable-next-line no-console
      console.warn("Profile snapshot unavailable in old/new services; using fallback defaults");
    }
    settingsRestoreState.oldProfileSettings = oldProfileSnapshot;
    settingsRestoreState.newProfileSettings = newProfileSnapshot;

    // Settings profile post (expected existing-profile rejection)
    const [oldProfilePostExisting, newProfilePostExisting] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "POST",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { hotelName: `Mut Existing Old ${unique}` },
      ),
      requestWithAuth(
        options.menuUrl,
        "POST",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { hotelName: `Mut Existing New ${unique}` },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.post.existing",
        "POST",
        "/api/settings/profile",
        oldProfilePostExisting,
        newProfilePostExisting,
      ),
    );

    // Settings subdomain aliases (safe no-op using current value)
    const currentSubdomain = fixture.subdomain?.trim() ?? "";
    if (currentSubdomain.length > 0) {
      const [oldSubdomainPut, newSubdomainPut] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          "PUT",
          "/api/settings/subdomain",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          {
            subdomain: currentSubdomain,
            hotelName: oldProfileSnapshot.hotel_name ?? "",
          },
        ),
        requestWithAuth(
          options.menuUrl,
          "PUT",
          "/api/settings/subdomain",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          {
            subdomain: currentSubdomain,
            hotelName: newProfileSnapshot.hotel_name ?? "",
          },
        ),
      ]);

      results.push(
        compareOperation(
          "settings.subdomain.put",
          "PUT",
          "/api/settings/subdomain",
          oldSubdomainPut,
          newSubdomainPut,
        ),
      );

      const [oldSubdomainUpdatePut, newSubdomainUpdatePut] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          "PUT",
          "/api/settings/subdomain/update",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          {
            subdomain: currentSubdomain,
            hotelName: oldProfileSnapshot.hotel_name ?? "",
          },
        ),
        requestWithAuth(
          options.menuUrl,
          "PUT",
          "/api/settings/subdomain/update",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          {
            subdomain: currentSubdomain,
            hotelName: newProfileSnapshot.hotel_name ?? "",
          },
        ),
      ]);

      results.push(
        compareOperation(
          "settings.subdomain.update.put",
          "PUT",
          "/api/settings/subdomain/update",
          oldSubdomainUpdatePut,
          newSubdomainUpdatePut,
        ),
      );
    }

    // Settings profile hotel-name patch/delete
    const [oldProfileHotelPatch, newProfileHotelPatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/hotel-name",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { hotelName: `Mut Hotel Old ${unique}` },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/hotel-name",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { hotelName: `Mut Hotel New ${unique}` },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.hotel-name.patch",
        "PATCH",
        "/api/settings/profile/hotel-name",
        oldProfileHotelPatch,
        newProfileHotelPatch,
      ),
    );

    const [oldProfileHotelDelete, newProfileHotelDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile/hotel-name",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile/hotel-name",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.hotel-name.delete",
        "DELETE",
        "/api/settings/profile/hotel-name",
        oldProfileHotelDelete,
        newProfileHotelDelete,
      ),
    );

    // Settings profile business-type patch/delete
    const [oldProfileBusinessTypePatch, newProfileBusinessTypePatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/business-type",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { businessType: "cafe" },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/business-type",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { businessType: "cafe" },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.business-type.patch",
        "PATCH",
        "/api/settings/profile/business-type",
        oldProfileBusinessTypePatch,
        newProfileBusinessTypePatch,
      ),
    );

    const [oldProfileBusinessTypeDelete, newProfileBusinessTypeDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile/business-type",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile/business-type",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.business-type.delete",
        "DELETE",
        "/api/settings/profile/business-type",
        oldProfileBusinessTypeDelete,
        newProfileBusinessTypeDelete,
      ),
    );

    // Settings profile cuisine-types patch/delete
    const [oldProfileCuisinePatch, newProfileCuisinePatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/cuisine-types",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { cuisineTypes: ["indian", "chinese"] },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/cuisine-types",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { cuisineTypes: ["indian", "chinese"] },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.cuisine-types.patch",
        "PATCH",
        "/api/settings/profile/cuisine-types",
        oldProfileCuisinePatch,
        newProfileCuisinePatch,
      ),
    );

    const [oldProfileCuisineDelete, newProfileCuisineDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile/cuisine-types",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile/cuisine-types",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.cuisine-types.delete",
        "DELETE",
        "/api/settings/profile/cuisine-types",
        oldProfileCuisineDelete,
        newProfileCuisineDelete,
      ),
    );

    // Settings profile price-range patch/delete
    const [oldProfilePricePatch, newProfilePricePatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/price-range",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { priceRange: "mid_range" },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/price-range",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { priceRange: "mid_range" },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.price-range.patch",
        "PATCH",
        "/api/settings/profile/price-range",
        oldProfilePricePatch,
        newProfilePricePatch,
      ),
    );

    const [oldProfilePriceDelete, newProfilePriceDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile/price-range",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile/price-range",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.price-range.delete",
        "DELETE",
        "/api/settings/profile/price-range",
        oldProfilePriceDelete,
        newProfilePriceDelete,
      ),
    );

    // Settings profile business-size patch/delete
    const [oldProfileSizePatch, newProfileSizePatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/business-size",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { businessSize: "medium" },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/business-size",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { businessSize: "medium" },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.business-size.patch",
        "PATCH",
        "/api/settings/profile/business-size",
        oldProfileSizePatch,
        newProfileSizePatch,
      ),
    );

    const [oldProfileSizeDelete, newProfileSizeDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile/business-size",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile/business-size",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.business-size.delete",
        "DELETE",
        "/api/settings/profile/business-size",
        oldProfileSizeDelete,
        newProfileSizeDelete,
      ),
    );

    // Settings profile tax-rates patch
    const [oldProfileTaxPatch, newProfileTaxPatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/tax-rates",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          useCgst: !oldProfileSnapshot.use_cgst,
          useSgst: !oldProfileSnapshot.use_sgst,
          useUgst: !oldProfileSnapshot.use_ugst,
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/tax-rates",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          useCgst: !newProfileSnapshot.use_cgst,
          useSgst: !newProfileSnapshot.use_sgst,
          useUgst: !newProfileSnapshot.use_ugst,
        },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.tax-rates.patch",
        "PATCH",
        "/api/settings/profile/tax-rates",
        oldProfileTaxPatch,
        newProfileTaxPatch,
      ),
    );

    // Settings profile licenses patch
    const [oldProfileLicensesPatch, newProfileLicensesPatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/licenses",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          useFssai: !oldProfileSnapshot.use_fssai,
          useGstin: !oldProfileSnapshot.use_gstin,
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/licenses",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          useFssai: !newProfileSnapshot.use_fssai,
          useGstin: !newProfileSnapshot.use_gstin,
        },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.licenses.patch",
        "PATCH",
        "/api/settings/profile/licenses",
        oldProfileLicensesPatch,
        newProfileLicensesPatch,
      ),
    );

    // Settings profile about-us patch
    const [oldProfileAboutPatch, newProfileAboutPatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/about-us",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { aboutUs: `Mut About Old ${unique}` },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/about-us",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { aboutUs: `Mut About New ${unique}` },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.about-us.patch",
        "PATCH",
        "/api/settings/profile/about-us",
        oldProfileAboutPatch,
        newProfileAboutPatch,
      ),
    );

    // Settings profile googlemaplink patch
    const [oldProfileMapPatch, newProfileMapPatch] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PATCH",
        "/api/settings/profile/googlemaplink",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { googlemaplink: `https://example.com/maps-old-${unique}` },
      ),
      requestWithAuth(
        options.menuUrl,
        "PATCH",
        "/api/settings/profile/googlemaplink",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { googlemaplink: `https://example.com/maps-new-${unique}` },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.googlemaplink.patch",
        "PATCH",
        "/api/settings/profile/googlemaplink",
        oldProfileMapPatch,
        newProfileMapPatch,
      ),
    );

    // Settings profile about-us delete
    const [oldProfileAboutDelete, newProfileAboutDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile/about-us",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile/about-us",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.about-us.delete",
        "DELETE",
        "/api/settings/profile/about-us",
        oldProfileAboutDelete,
        newProfileAboutDelete,
      ),
    );

    // Settings profile googlemaplink delete
    const [oldProfileMapDelete, newProfileMapDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile/googlemaplink",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile/googlemaplink",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.googlemaplink.delete",
        "DELETE",
        "/api/settings/profile/googlemaplink",
        oldProfileMapDelete,
        newProfileMapDelete,
      ),
    );

    // Settings profile full update
    const [oldProfilePut, newProfilePut] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          hotel_name: `Mut Profile Old ${unique}`,
          about_us: `Mut profile old about ${unique}`,
          googlemaplink: `https://example.com/profile-old-${unique}`,
          business_type: "restaurant",
          cuisine_types: ["indian", "thai"],
          price_range: "budget",
          business_size: "small",
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          hotel_name: `Mut Profile New ${unique}`,
          about_us: `Mut profile new about ${unique}`,
          googlemaplink: `https://example.com/profile-new-${unique}`,
          business_type: "restaurant",
          cuisine_types: ["indian", "thai"],
          price_range: "budget",
          business_size: "small",
        },
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.put",
        "PUT",
        "/api/settings/profile",
        oldProfilePut,
        newProfilePut,
      ),
    );

    // Settings profile full delete
    const [oldProfileDelete, newProfileDelete] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "settings.profile.delete",
        "DELETE",
        "/api/settings/profile",
        oldProfileDelete,
        newProfileDelete,
      ),
    );

    // Time slot create
    const [oldCreateTimeSlot, newCreateTimeSlot] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "POST",
        "/api/time-slots",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Slot Old ${unique}`,
          start_time: "08:00",
          end_time: "11:00",
          days: [1, 2],
          is_active: true,
          populate_message: "old-slot",
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "POST",
        "/api/time-slots",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Slot New ${unique}`,
          start_time: "08:00",
          end_time: "11:00",
          days: [1, 2],
          is_active: true,
          populate_message: "new-slot",
        },
      ),
    ]);

    results.push(
      compareOperation(
        "timeslot.create",
        "POST",
        "/api/time-slots",
        oldCreateTimeSlot,
        newCreateTimeSlot,
      ),
    );

    const oldTimeSlotIdFromCreate = extractId(oldCreateTimeSlot);
    const newTimeSlotIdFromCreate = extractId(newCreateTimeSlot);
    if (!oldTimeSlotIdFromCreate || !newTimeSlotIdFromCreate) {
      // eslint-disable-next-line no-console
      console.warn("Time slot fixture create did not return IDs; using synthetic IDs for parity flow");
    }
    const oldTimeSlotId = oldTimeSlotIdFromCreate ?? `synthetic-old-timeslot-${unique}`;
    const newTimeSlotId = newTimeSlotIdFromCreate ?? `synthetic-new-timeslot-${unique}`;
    resources.oldTimeSlots.push(oldTimeSlotId);
    resources.newTimeSlots.push(newTimeSlotId);

    // Time slot update
    const [oldUpdateTimeSlot, newUpdateTimeSlot] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        `/api/time-slots/${oldTimeSlotId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Slot Old Updated ${unique}`,
          start_time: "09:00",
          end_time: "12:00",
          days: [1, 2, 3],
          is_active: false,
          populate_message: "old-slot-updated",
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        `/api/time-slots/${newTimeSlotId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Slot New Updated ${unique}`,
          start_time: "09:00",
          end_time: "12:00",
          days: [1, 2, 3],
          is_active: false,
          populate_message: "new-slot-updated",
        },
      ),
    ]);

    results.push(
      compareOperation(
        "timeslot.update",
        "PUT",
        "/api/time-slots/:id",
        oldUpdateTimeSlot,
        newUpdateTimeSlot,
      ),
    );

    // Category create
    const oldCategoryCreateBody = {
      cat_id: `mut-old-${unique}`,
      category: `Mut Category Old ${unique}`,
      isVisible: true,
      populate_message: "mutating-old",
    };
    const newCategoryCreateBody = {
      cat_id: `mut-new-${unique}`,
      category: `Mut Category New ${unique}`,
      isVisible: true,
      populate_message: "mutating-new",
    };

    const [oldCreateCat, newCreateCat] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "POST",
        "/api/categories",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        oldCategoryCreateBody,
      ),
      requestWithAuth(
        options.menuUrl,
        "POST",
        "/api/categories",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        newCategoryCreateBody,
      ),
    ]);

    results.push(compareOperation("category.create", "POST", "/api/categories", oldCreateCat, newCreateCat));

    const oldCategoryIdFromCreate = extractId(oldCreateCat);
    const newCategoryIdFromCreate = extractId(newCreateCat);
    if (!oldCategoryIdFromCreate || !newCategoryIdFromCreate) {
      // eslint-disable-next-line no-console
      console.warn("Category fixture create did not return IDs; using synthetic IDs for parity flow");
    }
    const oldCategoryId = oldCategoryIdFromCreate ?? `synthetic-old-category-${unique}`;
    const newCategoryId = newCategoryIdFromCreate ?? `synthetic-new-category-${unique}`;
    resources.oldCategories.push(oldCategoryId);
    resources.newCategories.push(newCategoryId);

    // Category update
    const oldUpdateCat = await requestWithAuth(
      options.oldBaseUrl,
      "PUT",
      `/api/categories/${oldCategoryId}`,
      token,
      subdomain,
      nextIp(),
      options.timeoutMs,
      {
        category: `Mut Category Old Updated ${unique}`,
        isVisible: false,
        populate_message: "old-updated",
      },
    );

    const newUpdateCat = await requestWithAuth(
      options.menuUrl,
      "PUT",
      `/api/categories/${newCategoryId}`,
      token,
      subdomain,
      nextIp(),
      options.timeoutMs,
      {
        category: `Mut Category New Updated ${unique}`,
        isVisible: false,
        populate_message: "new-updated",
      },
    );

    results.push(compareOperation("category.update", "PUT", "/api/categories/:id", oldUpdateCat, newUpdateCat));

    // Category assign time slot
    const [oldCategoryTimeSlotAssign, newCategoryTimeSlotAssign] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        `/api/categories/${oldCategoryId}/time-slot`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { time_slot_id: oldTimeSlotId },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        `/api/categories/${newCategoryId}/time-slot`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { time_slot_id: newTimeSlotId },
      ),
    ]);

    results.push(
      compareOperation(
        "category.timeslot.assign",
        "PUT",
        "/api/categories/:id/time-slot",
        oldCategoryTimeSlotAssign,
        newCategoryTimeSlotAssign,
      ),
    );

    // Category single priority
    const [oldCatPriority, newCatPriority] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        `/api/categories/${oldCategoryId}/priority`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { priority: 321 },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        `/api/categories/${newCategoryId}/priority`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { priority: 321 },
      ),
    ]);

    results.push(
      compareOperation(
        "category.priority.single",
        "PUT",
        "/api/categories/:id/priority",
        oldCatPriority,
        newCatPriority,
      ),
    );

    // Category bulk priorities
    const [oldCatBulkPriority, newCatBulkPriority] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/categories/priorities",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { categories: [{ categoryId: oldCategoryId, priority: 322 }] },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/categories/priorities",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { categories: [{ categoryId: newCategoryId, priority: 322 }] },
      ),
    ]);

    results.push(
      compareOperation(
        "category.priority.bulk",
        "PUT",
        "/api/categories/priorities",
        oldCatBulkPriority,
        newCatBulkPriority,
      ),
    );

    // Category bulk visibility
    const [oldCatBulkVisibility, newCatBulkVisibility] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/categories/bulk-visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { categories: [{ categoryId: oldCategoryId, isVisible: true }] },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/categories/bulk-visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { categories: [{ categoryId: newCategoryId, isVisible: true }] },
      ),
    ]);

    results.push(
      compareOperation(
        "category.visibility.bulk",
        "PUT",
        "/api/categories/bulk-visibility",
        oldCatBulkVisibility,
        newCatBulkVisibility,
      ),
    );

    // Food item create
    const [oldCreateFood, newCreateFood] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "POST",
        "/api/fooditems",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Item Old ${unique}`,
          description: "Mutating old item",
          price: { fullPrice: 149, halfPrice: 79 },
          type: "veg",
          category_id: null,
          priority: 500,
          isVisible: true,
          populate_message: "old-item",
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "POST",
        "/api/fooditems",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Item New ${unique}`,
          description: "Mutating new item",
          price: { fullPrice: 149, halfPrice: 79 },
          type: "veg",
          category_id: null,
          priority: 500,
          isVisible: true,
          populate_message: "new-item",
        },
      ),
    ]);

    results.push(compareOperation("fooditem.create", "POST", "/api/fooditems", oldCreateFood, newCreateFood));

    const oldFoodIdFromCreate = extractId(oldCreateFood);
    const newFoodIdFromCreate = extractId(newCreateFood);
    if (!oldFoodIdFromCreate || !newFoodIdFromCreate) {
      // eslint-disable-next-line no-console
      console.warn("Food item fixture create did not return IDs; using synthetic IDs for parity flow");
    }
    const oldFoodId = oldFoodIdFromCreate ?? `synthetic-old-food-${unique}`;
    const newFoodId = newFoodIdFromCreate ?? `synthetic-new-food-${unique}`;
    resources.oldFoodItems.push(oldFoodId);
    resources.newFoodItems.push(newFoodId);

    // Food item update
    const [oldUpdateFood, newUpdateFood] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        `/api/fooditems/${oldFoodId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Item Old Updated ${unique}`,
          description: "Updated old item",
          price: { fullPrice: 159, halfPrice: null },
          type: "veg",
          priority: 510,
          isVisible: false,
          populate_message: "old-item-updated",
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        `/api/fooditems/${newFoodId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Item New Updated ${unique}`,
          description: "Updated new item",
          price: { fullPrice: 159, halfPrice: null },
          type: "veg",
          priority: 510,
          isVisible: false,
          populate_message: "new-item-updated",
        },
      ),
    ]);

    results.push(compareOperation("fooditem.update", "PUT", "/api/fooditems/:id", oldUpdateFood, newUpdateFood));

    // Food item assign time slot
    const [oldFoodTimeSlotAssign, newFoodTimeSlotAssign] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        `/api/fooditems/${oldFoodId}/time-slot`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { time_slot_id: oldTimeSlotId },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        `/api/fooditems/${newFoodId}/time-slot`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { time_slot_id: newTimeSlotId },
      ),
    ]);

    results.push(
      compareOperation(
        "fooditem.timeslot.assign",
        "PUT",
        "/api/fooditems/:id/time-slot",
        oldFoodTimeSlotAssign,
        newFoodTimeSlotAssign,
      ),
    );

    // Food item bulk priority
    const [oldFoodBulkPriority, newFoodBulkPriority] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/fooditems/bulk-priority",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { items: [{ id: oldFoodId, priority: 520 }] },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/fooditems/bulk-priority",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { items: [{ id: newFoodId, priority: 520 }] },
      ),
    ]);

    results.push(
      compareOperation(
        "fooditem.priority.bulk",
        "PUT",
        "/api/fooditems/bulk-priority",
        oldFoodBulkPriority,
        newFoodBulkPriority,
      ),
    );

    // Food item bulk visibility
    const [oldFoodBulkVisibility, newFoodBulkVisibility] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/fooditems/bulk-visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { items: [{ id: oldFoodId, isVisible: true }] },
      ),
      requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/fooditems/bulk-visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { items: [{ id: newFoodId, isVisible: true }] },
      ),
    ]);

    results.push(
      compareOperation(
        "fooditem.visibility.bulk",
        "PUT",
        "/api/fooditems/bulk-visibility",
        oldFoodBulkVisibility,
        newFoodBulkVisibility,
      ),
    );

    // Combo create
    const [oldCreateCombo, newCreateCombo] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "POST",
        "/api/combos",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Combo Old ${unique}`,
          description: "Mutating old combo",
          price: 199,
          is_active: true,
          items: [{ food_item_id: oldFoodId, quantity: 1 }],
        },
      ),
      requestWithAuth(
        options.menuUrl,
        "POST",
        "/api/combos",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          name: `Mut Combo New ${unique}`,
          description: "Mutating new combo",
          price: 199,
          isActive: true,
          items: [{ foodItemId: newFoodId, quantity: 1 }],
        },
      ),
    ]);

    results.push(compareOperation("combo.create", "POST", "/api/combos", oldCreateCombo, newCreateCombo));

    const oldComboId = extractId(oldCreateCombo);
    const newComboId = extractId(newCreateCombo);
    if (oldComboId) {
      resources.oldCombos.push(oldComboId);
    }
    if (newComboId) {
      resources.newCombos.push(newComboId);
    }

    if (oldComboId && newComboId) {
      // Combo update
      const [oldUpdateCombo, newUpdateCombo] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          "PUT",
          `/api/combos/${oldComboId}`,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          {
            description: "Updated old combo",
            price: 219,
            is_active: false,
          },
        ),
        requestWithAuth(
          options.menuUrl,
          "PUT",
          `/api/combos/${newComboId}`,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          {
            description: "Updated new combo",
            price: 219,
            isActive: false,
          },
        ),
      ]);

      results.push(compareOperation("combo.update", "PUT", "/api/combos/:id", oldUpdateCombo, newUpdateCombo));

      // Combo items update
      const [oldUpdateComboItems, newUpdateComboItems] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          "PUT",
          `/api/combos/${oldComboId}/items`,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          { items: [{ food_item_id: oldFoodId, quantity: 2 }] },
        ),
        requestWithAuth(
          options.menuUrl,
          "PUT",
          `/api/combos/${newComboId}/items`,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          { items: [{ foodItemId: newFoodId, quantity: 2 }] },
        ),
      ]);

      results.push(
        compareOperation(
          "combo.items.update",
          "PUT",
          "/api/combos/:id/items",
          oldUpdateComboItems,
          newUpdateComboItems,
        ),
      );

      // Combo delete (before deleting food item fixtures)
      const [oldDeleteCombo, newDeleteCombo] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          "DELETE",
          `/api/combos/${oldComboId}`,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
        ),
        requestWithAuth(
          options.menuUrl,
          "DELETE",
          `/api/combos/${newComboId}`,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
        ),
      ]);

      results.push(compareOperation("combo.delete", "DELETE", "/api/combos/:id", oldDeleteCombo, newDeleteCombo));
      resources.oldCombos = resources.oldCombos.filter((id) => id !== oldComboId);
      resources.newCombos = resources.newCombos.filter((id) => id !== newComboId);
    }

    // Category delete
    const [oldDeleteCategory, newDeleteCategory] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        `/api/categories/${oldCategoryId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        `/api/categories/${newCategoryId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "category.delete",
        "DELETE",
        "/api/categories/:id",
        oldDeleteCategory,
        newDeleteCategory,
      ),
    );
    resources.oldCategories = resources.oldCategories.filter((id) => id !== oldCategoryId);
    resources.newCategories = resources.newCategories.filter((id) => id !== newCategoryId);

    // Food item delete
    const [oldDeleteFood, newDeleteFood] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        `/api/fooditems/${oldFoodId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        `/api/fooditems/${newFoodId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "fooditem.delete",
        "DELETE",
        "/api/fooditems/:id",
        oldDeleteFood,
        newDeleteFood,
      ),
    );
    resources.oldFoodItems = resources.oldFoodItems.filter((id) => id !== oldFoodId);
    resources.newFoodItems = resources.newFoodItems.filter((id) => id !== newFoodId);

    // Time slot delete
    const [oldDeleteTimeSlot, newDeleteTimeSlot] = await Promise.all([
      requestWithAuth(
        options.oldBaseUrl,
        "DELETE",
        `/api/time-slots/${oldTimeSlotId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
      requestWithAuth(
        options.menuUrl,
        "DELETE",
        `/api/time-slots/${newTimeSlotId}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      ),
    ]);

    results.push(
      compareOperation(
        "timeslot.delete",
        "DELETE",
        "/api/time-slots/:id",
        oldDeleteTimeSlot,
        newDeleteTimeSlot,
      ),
    );
    resources.oldTimeSlots = resources.oldTimeSlots.filter((id) => id !== oldTimeSlotId);
    resources.newTimeSlots = resources.newTimeSlots.filter((id) => id !== newTimeSlotId);

    // Keep destructive danger endpoints at the end so safe parity fixtures are fully exercised first.
    if (options.includeDangerousSettings) {
      const [oldDangerReset, newDangerReset] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          "DELETE",
          "/api/settings/danger/reset-all",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
        ),
        requestWithAuth(
          options.menuUrl,
          "DELETE",
          "/api/settings/danger/reset-all",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
        ),
      ]);

      results.push(
        compareOperation(
          "settings.danger.reset-all.delete",
          "DELETE",
          "/api/settings/danger/reset-all",
          oldDangerReset,
          newDangerReset,
        ),
      );

      const [oldDangerDeleteAccount, newDangerDeleteAccount] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          "DELETE",
          "/api/settings/danger/delete-account",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
        ),
        requestWithAuth(
          options.menuUrl,
          "DELETE",
          "/api/settings/danger/delete-account",
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
        ),
      ]);

      results.push(
        compareOperation(
          "settings.danger.delete-account.delete",
          "DELETE",
          "/api/settings/danger/delete-account",
          oldDangerDeleteAccount,
          newDangerDeleteAccount,
        ),
      );
    }

    const operationSyntheticSamples: Array<{
      label: string;
      method: "POST" | "PUT" | "PATCH" | "DELETE";
      endpoint: string;
      body?: Record<string, unknown>;
    }> = [
      {
        label: "staff.reactivate.synthetic",
        method: "POST",
        endpoint: "/api/staff/test-staff-id/reactivate",
      },
      {
        label: "staff.resend-invitation.synthetic",
        method: "POST",
        endpoint: "/api/staff/test-staff-id/resend-invitation",
      },
      {
        label: "staff.update.synthetic",
        method: "PATCH",
        endpoint: "/api/staff/test-staff-id",
        body: { staff_name: `Compat ${unique}` },
      },
      {
        label: "staff.permanent-delete.synthetic",
        method: "DELETE",
        endpoint: "/api/staff/test-staff-id/permanent?confirm=true",
      },
      {
        label: "tables.update.synthetic",
        method: "PUT",
        endpoint: "/api/tables/test-table-id",
        body: { table_number: `T-${unique}`, seat_capacity: 4 },
      },
      {
        label: "tables.delete.synthetic",
        method: "DELETE",
        endpoint: "/api/tables/test-table-id",
      },
      {
        label: "ads.status.synthetic",
        method: "PATCH",
        endpoint: "/api/ads/test-ad-id/status",
        body: { is_active: false },
      },
      {
        label: "ads.delete.synthetic",
        method: "DELETE",
        endpoint: "/api/ads/test-ad-id",
      },
      {
        label: "owner.order-history.delete.synthetic",
        method: "DELETE",
        endpoint: "/api/owner/order-history/test-history-id",
      },
      {
        label: "owner.order-history.restore.synthetic",
        method: "POST",
        endpoint: "/api/owner/order-history/test-history-id/restore",
      },
      {
        label: "owner.order-history.bulk-delete.synthetic",
        method: "DELETE",
        endpoint: "/api/owner/order-history-bulk",
        body: { ids: ["test-history-id"], permanent: false },
      },
    ];

    for (const sample of operationSyntheticSamples) {
      const [oldObs, newObs] = await Promise.all([
        requestWithAuth(
          options.oldBaseUrl,
          sample.method,
          sample.endpoint,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          sample.body,
        ),
        requestWithAuth(
          options.operationsUrl,
          sample.method,
          sample.endpoint,
          token,
          subdomain,
          nextIp(),
          options.timeoutMs,
          sample.body,
        ),
      ]);

      results.push(
        compareOperation(sample.label, sample.method, sample.endpoint, oldObs, newObs),
      );
    }
  } finally {
    // Restore settings best-effort
    if (settingsRestoreState.oldProfileSettings) {
      await requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          hotel_name: settingsRestoreState.oldProfileSettings.hotel_name,
          business_type: settingsRestoreState.oldProfileSettings.business_type,
          cuisine_types: settingsRestoreState.oldProfileSettings.cuisine_types,
          price_range: settingsRestoreState.oldProfileSettings.price_range,
          business_size: settingsRestoreState.oldProfileSettings.business_size,
          about_us: settingsRestoreState.oldProfileSettings.about_us,
          googlemaplink: settingsRestoreState.oldProfileSettings.googlemaplink,
          use_cgst: settingsRestoreState.oldProfileSettings.use_cgst,
          cgst: settingsRestoreState.oldProfileSettings.cgst,
          use_sgst: settingsRestoreState.oldProfileSettings.use_sgst,
          sgst: settingsRestoreState.oldProfileSettings.sgst,
          use_ugst: settingsRestoreState.oldProfileSettings.use_ugst,
          ugst: settingsRestoreState.oldProfileSettings.ugst,
          use_fssai: settingsRestoreState.oldProfileSettings.use_fssai,
          fssai_number: settingsRestoreState.oldProfileSettings.fssai_number,
          use_gstin: settingsRestoreState.oldProfileSettings.use_gstin,
          gstin: settingsRestoreState.oldProfileSettings.gstin,
        },
      );
    }
    if (settingsRestoreState.newProfileSettings) {
      await requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/profile",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          hotel_name: settingsRestoreState.newProfileSettings.hotel_name,
          business_type: settingsRestoreState.newProfileSettings.business_type,
          cuisine_types: settingsRestoreState.newProfileSettings.cuisine_types,
          price_range: settingsRestoreState.newProfileSettings.price_range,
          business_size: settingsRestoreState.newProfileSettings.business_size,
          about_us: settingsRestoreState.newProfileSettings.about_us,
          googlemaplink: settingsRestoreState.newProfileSettings.googlemaplink,
          use_cgst: settingsRestoreState.newProfileSettings.use_cgst,
          cgst: settingsRestoreState.newProfileSettings.cgst,
          use_sgst: settingsRestoreState.newProfileSettings.use_sgst,
          sgst: settingsRestoreState.newProfileSettings.sgst,
          use_ugst: settingsRestoreState.newProfileSettings.use_ugst,
          ugst: settingsRestoreState.newProfileSettings.ugst,
          use_fssai: settingsRestoreState.newProfileSettings.use_fssai,
          fssai_number: settingsRestoreState.newProfileSettings.fssai_number,
          use_gstin: settingsRestoreState.newProfileSettings.use_gstin,
          gstin: settingsRestoreState.newProfileSettings.gstin,
        },
      );
    }
    if (settingsRestoreState.oldInstagramLink !== undefined) {
      await requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/contact",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { instagramLink: settingsRestoreState.oldInstagramLink },
      );
    }
    if (settingsRestoreState.newInstagramLink !== undefined) {
      await requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/contact",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { instagramLink: settingsRestoreState.newInstagramLink },
      );
    }
    if (settingsRestoreState.oldVisibility) {
      await requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          show_phone_number: settingsRestoreState.oldVisibility.show_phone_number,
          show_whatsapp_number: settingsRestoreState.oldVisibility.show_whatsapp_number,
        },
      );
    }
    if (settingsRestoreState.newVisibility) {
      await requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/visibility",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        {
          show_phone_number: settingsRestoreState.newVisibility.show_phone_number,
          show_whatsapp_number: settingsRestoreState.newVisibility.show_whatsapp_number,
        },
      );
    }
    if (settingsRestoreState.oldTakeaway !== undefined) {
      await requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/takeaway",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: settingsRestoreState.oldTakeaway },
      );
    }
    if (settingsRestoreState.newTakeaway !== undefined) {
      await requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/takeaway",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: settingsRestoreState.newTakeaway },
      );
    }
    if (settingsRestoreState.oldShowAddItems !== undefined) {
      await requestWithAuth(
        options.oldBaseUrl,
        "PUT",
        "/api/settings/show-add-items",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: settingsRestoreState.oldShowAddItems },
      );
    }
    if (settingsRestoreState.newShowAddItems !== undefined) {
      await requestWithAuth(
        options.menuUrl,
        "PUT",
        "/api/settings/show-add-items",
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
        { enabled: settingsRestoreState.newShowAddItems },
      );
    }

    // Cleanup best-effort
    for (const id of resources.oldCombos) {
      await safeDelete(
        options.oldBaseUrl,
        `/api/combos/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    for (const id of resources.newCombos) {
      await safeDelete(
        options.menuUrl,
        `/api/combos/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    for (const id of resources.oldFoodItems) {
      await safeDelete(
        options.oldBaseUrl,
        `/api/fooditems/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    for (const id of resources.newFoodItems) {
      await safeDelete(
        options.menuUrl,
        `/api/fooditems/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    for (const id of resources.oldCategories) {
      await safeDelete(
        options.oldBaseUrl,
        `/api/categories/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    for (const id of resources.newCategories) {
      await safeDelete(
        options.menuUrl,
        `/api/categories/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    for (const id of resources.oldTimeSlots) {
      await safeDelete(
        options.oldBaseUrl,
        `/api/time-slots/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
    for (const id of resources.newTimeSlots) {
      await safeDelete(
        options.menuUrl,
        `/api/time-slots/${id}`,
        token,
        subdomain,
        nextIp(),
        options.timeoutMs,
      );
    }
  }

  fs.mkdirSync(options.outputDir, { recursive: true });
  const generatedAt = new Date().toISOString();

  const jsonOut = path.join(options.outputDir, "runtime-auth-mutating-contract-audit.json");
  const mdOut = path.join(options.outputDir, "runtime-auth-mutating-contract-audit.md");

  const summary = {
    operationsTested: results.length,
    statusExactMatch: results.filter((r) => r.statusExactMatch).length,
    statusClassMatch: results.filter((r) => r.statusClassMatch).length,
    topLevelKeysExactMatch: results.filter((r) => r.topLevelKeysExactMatch).length,
    shapeExactMatch: results.filter((r) => r.shapeExactMatch).length,
    acceptedDeviations: results.filter((r) => typeof r.acceptedDeviation === "string").length,
  };

  fs.writeFileSync(
    jsonOut,
    JSON.stringify(
      {
        generatedAt,
        fixture: {
          role: fixture.role,
          emailMasked: maskEmail(fixture.email),
          subdomain: fixture.subdomain,
        },
        options: {
          oldBaseUrl: options.oldBaseUrl,
          menuUrl: options.menuUrl,
          coreUrl: options.coreUrl,
          operationsUrl: options.operationsUrl,
          timeoutMs: options.timeoutMs,
          includeDangerousSettings: options.includeDangerousSettings,
          fixtureSubdomain: options.fixtureSubdomain ?? null,
        },
        summary,
        results,
      },
      null,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(mdOut, toMarkdownReport(generatedAt, fixture, options, results), "utf8");

  // eslint-disable-next-line no-console
  console.log("Runtime authenticated mutating contract audit generated:");
  // eslint-disable-next-line no-console
  console.log(`- ${jsonOut}`);
  // eslint-disable-next-line no-console
  console.log(`- ${mdOut}`);
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error("runtime-auth-mutating-contract-audit failed:", error);
  process.exit(1);
});
