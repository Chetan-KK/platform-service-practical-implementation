import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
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
  generatedAt: string;
  oldEndpoints: Endpoint[];
  newEndpoints: Endpoint[];
};

type CliOptions = {
  auditJsonPath: string;
  outputDir: string;
  timeoutMs: number;
  coreUrl: string;
  catalogUrl: string;
  menuUrl: string;
  operationsUrl: string;
  liveSocketsUrl: string;
  outboxWorkerUrl: string;
  includeDangerous: boolean;
};

type SignupContext = {
  email: string;
  password: string;
  userId: string;
  subdomain: string;
  token: string;
  registrationOtp: string;
};

type ResourceContext = {
  categoryId: string;
  foodItemId: string;
  comboId: string;
  timeSlotId: string;
  galleryId: string;
  orderId: string;
  tableId: string;
  staffId: string;
};

type ProbeObservation = {
  status: number;
  contentType: string;
  isJson: boolean;
  topLevelKeys: string[];
  bodyPreview: string;
  error?: string;
};

type EndpointProbeResult = {
  method: string;
  endpointPath: string;
  concretePath: string;
  service: string;
  baseUrl: string;
  hasPathParams: boolean;
  usedPrimaryJwt: boolean;
  requestBodyPreview?: string;
  observation: ProbeObservation;
  outcome: "pass" | "fail";
  acceptedDeviation?: string;
  failureReason?:
    | "network_error"
    | "server_error"
    | "unexpected_404_non_param_route"
    | "expected_status_mismatch";
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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

  const timeoutMsRaw = options.get("timeout-ms") ?? "12000";
  const timeoutMs = Number(timeoutMsRaw);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid --timeout-ms value: ${timeoutMsRaw}`);
  }

  const includeDangerousRaw = (options.get("include-dangerous") ?? "false").toLowerCase();
  if (!["true", "false"].includes(includeDangerousRaw)) {
    throw new Error(`Invalid --include-dangerous value: ${includeDangerousRaw}`);
  }

  return {
    auditJsonPath:
      options.get("audit-json") ??
      "c:/development/new-restronearme-backend-implementation/reports/endpoint-migration-audit.json",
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
    includeDangerous: includeDangerousRaw === "true",
  };
}

function endpointKey(endpoint: Pick<Endpoint, "method" | "path">): string {
  return `${endpoint.method.toUpperCase()} ${endpoint.path}`;
}

function endpointServiceKey(endpoint: Pick<Endpoint, "service" | "method" | "path">): string {
  return `${endpoint.service}|${endpoint.method.toUpperCase()} ${endpoint.path}`;
}

function endpointSortWeight(endpoint: Endpoint): number {
  if (endpoint.path.includes("/api/settings/danger/")) {
    return 999;
  }
  if (endpoint.path.startsWith("/health") || endpoint.path === "/ready") {
    return 1;
  }
  return 100;
}

function getServiceBaseUrl(options: CliOptions, service: string): string {
  const map: Record<string, string> = {
    "new-core-platform": options.coreUrl,
    "new-catalog": options.catalogUrl,
    "new-menu-backend": options.menuUrl,
    "new-operations": options.operationsUrl,
    "new-live-sockets": options.liveSocketsUrl,
    "new-outbox-worker": options.outboxWorkerUrl,
  };

  const baseUrl = map[service];
  if (!baseUrl) {
    throw new Error(`No base URL mapping configured for service '${service}'`);
  }

  return baseUrl;
}

async function requestJson(params: {
  method: string;
  url: string;
  timeoutMs: number;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<ProbeObservation & { parsedBody: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const response = await fetch(params.url, {
      method: params.method,
      headers: {
        Accept: "application/json",
        ...(params.body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(params.headers ?? {}),
      },
      body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
      signal: controller.signal,
    });

    const text = await response.text();
    const contentType = response.headers.get("content-type") ?? "";
    const isJson = contentType.toLowerCase().includes("application/json");

    let parsedBody: unknown = null;
    let topLevelKeys: string[] = [];

    if (isJson && text.trim().length > 0) {
      try {
        parsedBody = JSON.parse(text) as unknown;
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
      bodyPreview: text.slice(0, 800),
      parsedBody,
    };
  } catch (error) {
    return {
      status: 0,
      contentType: "",
      isJson: false,
      topLevelKeys: [],
      bodyPreview: "",
      parsedBody: null,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function findUserAndRegistrationOtp(databaseUrl: string, email: string): Promise<{
  userId: string;
  otp: string;
}> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    const userRows = await client.query<{ id: string }>(
      `
      SELECT id
      FROM users
      WHERE email = $1
      ORDER BY "updatedAt" DESC NULLS LAST
      LIMIT 1
      `,
      [email],
    );

    if (userRows.rows.length === 0) {
      throw new Error(`Unable to find newly registered user for ${email}`);
    }

    const userId = userRows.rows[0].id;

    const otpRows = await client.query<{ otp: string }>(
      `
      SELECT otp
      FROM otp_records
      WHERE user_id = $1
        AND type = 'REGISTRATION'
        AND verified = false
        AND expires_at > NOW()
      ORDER BY created_at DESC
      LIMIT 1
      `,
      [userId],
    );

    if (otpRows.rows.length === 0) {
      throw new Error(`Unable to find registration OTP for ${email}`);
    }

    return {
      userId,
      otp: otpRows.rows[0].otp,
    };
  } finally {
    await client.end();
  }
}

async function setUserSubdomain(databaseUrl: string, userId: string, subdomain: string): Promise<void> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query(
      `
      UPDATE users
      SET subdomain = $1,
          "updatedAt" = NOW()
      WHERE id = $2
      `,
      [subdomain, userId],
    );
  } finally {
    await client.end();
  }
}

async function ensureUserProfileScaffolding(databaseUrl: string, userId: string): Promise<void> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();

  try {
    await client.query(
      `
      INSERT INTO user_profiles (id, user_id, show_add_items, is_takeaway, updated_at)
      VALUES ($1, $2, true, false, NOW())
      ON CONFLICT (user_id)
      DO UPDATE SET updated_at = NOW()
      `,
      [userId, userId],
    );

    await client.query(
      `
      INSERT INTO user_contacts (id, user_id, show_phone_number, show_whatsapp_number, updated_at)
      VALUES ($1, $2, true, true, NOW())
      ON CONFLICT (user_id)
      DO UPDATE SET updated_at = NOW()
      `,
      [userId, userId],
    );
  } finally {
    await client.end();
  }
}

function extractTokenFromBody(body: unknown): string {
  if (!body || typeof body !== "object") {
    throw new Error("Token response payload is not an object");
  }

  const token = (body as Record<string, unknown>).token;
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("Token response payload is missing token");
  }
  return token;
}

function toSafeSubdomain(seed: string): string {
  const compact = seed.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  const suffix = compact.slice(-6);
  return `e2e${suffix}`;
}

function isTransientProbeStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function performSignupFlow(
  options: CliOptions,
  databaseUrl: string,
): Promise<SignupContext> {
  const runSeed = Date.now().toString(36);
  const unique = randomUUID().slice(0, 8);
  const email = `endpoint.audit.${runSeed}.${unique}@restronearme.dev`;
  const password = `A1!${runSeed}z${unique}`;
  const subdomain = toSafeSubdomain(`${runSeed}${unique}`);

  const registerRequestOtpUrls = [
    `${options.coreUrl}/api/auth/register/request-otp`,
    `${options.coreUrl}/v1/core/auth/register/request-otp`,
    `${options.menuUrl}/api/auth/register/request-otp`,
  ];

  let requestOtp: Awaited<ReturnType<typeof requestJson>> | null = null;
  for (const url of registerRequestOtpUrls) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      requestOtp = await requestJson({
        method: "POST",
        url,
        timeoutMs: options.timeoutMs,
        body: {
          email,
          password,
          confirmPassword: password,
          phoneNumber: "9876543210",
        },
      });

      if (requestOtp.status >= 200 && requestOtp.status < 300) {
        break;
      }

      if (requestOtp.status === 404) {
        break;
      }

      if (isTransientProbeStatus(requestOtp.status) && attempt < 3) {
        await sleep(200 * attempt);
        continue;
      }

      break;
    }

    if (requestOtp.status >= 200 && requestOtp.status < 300) {
      break;
    }

    // Try next candidate only when route path is missing.
    if (requestOtp.status !== 404) {
      break;
    }
  }

  if (!requestOtp || requestOtp.status < 200 || requestOtp.status >= 300) {
    throw new Error(
      `Signup request OTP failed: ${requestOtp.status} ${requestOtp.bodyPreview}`,
    );
  }

  const { userId, otp } = await findUserAndRegistrationOtp(databaseUrl, email);
  await setUserSubdomain(databaseUrl, userId, subdomain);
  await ensureUserProfileScaffolding(databaseUrl, userId);

  const registerVerifyUrls = [
    `${options.coreUrl}/api/auth/register/verify-otp`,
    `${options.coreUrl}/v1/core/auth/register/verify-otp`,
    `${options.menuUrl}/api/auth/register/verify-otp`,
  ];

  let verify: Awaited<ReturnType<typeof requestJson>> | null = null;
  for (const url of registerVerifyUrls) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      verify = await requestJson({
        method: "POST",
        url,
        timeoutMs: options.timeoutMs,
        body: {
          email,
          otp,
        },
      });

      if (verify.status >= 200 && verify.status < 300) {
        break;
      }

      if (verify.status === 404) {
        break;
      }

      if (isTransientProbeStatus(verify.status) && attempt < 3) {
        await sleep(200 * attempt);
        continue;
      }

      break;
    }

    if (verify.status >= 200 && verify.status < 300) {
      break;
    }

    if (verify.status !== 404) {
      break;
    }
  }

  if (!verify || verify.status < 200 || verify.status >= 300) {
    throw new Error(`Signup verify OTP failed: ${verify.status} ${verify.bodyPreview}`);
  }

  const token = extractTokenFromBody(verify.parsedBody);

  return {
    email,
    password,
    userId,
    subdomain,
    token,
    registrationOtp: otp,
  };
}

function extractIdFromResponse(body: unknown): string | null {
  if (!body || typeof body !== "object") {
    return null;
  }

  const obj = body as Record<string, unknown>;

  const direct = obj.id;
  if (typeof direct === "string") {
    return direct;
  }

  for (const key of ["category", "foodItem", "food_item", "combo", "time_slot", "gallery", "item"]) {
    const nested = obj[key];
    if (nested && typeof nested === "object") {
      const nestedId = (nested as Record<string, unknown>).id;
      if (typeof nestedId === "string") {
        return nestedId;
      }
    }
  }

  return null;
}

async function seedMenuResources(
  options: CliOptions,
  signup: SignupContext,
): Promise<ResourceContext> {
  const tokenHeaders = {
    Authorization: `Bearer ${signup.token}`,
    "X-Restaurant-Subdomain": signup.subdomain,
    "X-Forwarded-For": "10.60.0.10",
  };

  const unique = Date.now().toString(36);

  let timeSlotId = `seed-timeslot-${unique}`;
  let categoryId = `seed-category-${unique}`;
  let foodItemId = `seed-food-${unique}`;
  let comboId = `seed-combo-${unique}`;
  let galleryId = `seed-gallery-${unique}`;

  const createTimeSlot = await requestJson({
    method: "POST",
    url: `${options.menuUrl}/api/time-slots`,
    timeoutMs: options.timeoutMs,
    headers: tokenHeaders,
    body: {
      name: `Seed Slot ${unique}`,
      start_time: "09:00",
      end_time: "11:00",
      days: [1, 2, 3],
      is_active: true,
      populate_message: "endpoint-audit",
    },
  });
  const createdTimeSlotId = extractIdFromResponse(createTimeSlot.parsedBody);
  if (createdTimeSlotId) {
    timeSlotId = createdTimeSlotId;
  }

  const createCategory = await requestJson({
    method: "POST",
    url: `${options.menuUrl}/api/categories`,
    timeoutMs: options.timeoutMs,
    headers: tokenHeaders,
    body: {
      cat_id: `seed-${unique}`,
      category: `Seed Category ${unique}`,
      isVisible: true,
      populate_message: "endpoint-audit",
    },
  });
  const createdCategoryId = extractIdFromResponse(createCategory.parsedBody);
  if (createdCategoryId) {
    categoryId = createdCategoryId;
  }

  const createFoodItem = await requestJson({
    method: "POST",
    url: `${options.menuUrl}/api/fooditems`,
    timeoutMs: options.timeoutMs,
    headers: tokenHeaders,
    body: {
      name: `Seed Item ${unique}`,
      description: "Endpoint audit fixture",
      price: { fullPrice: 129, halfPrice: 69 },
      type: "veg",
      category_id: categoryId,
      isVisible: true,
      priority: 100,
    },
  });
  const createdFoodItemId = extractIdFromResponse(createFoodItem.parsedBody);
  if (createdFoodItemId) {
    foodItemId = createdFoodItemId;
  }

  const createCombo = await requestJson({
    method: "POST",
    url: `${options.menuUrl}/api/combos`,
    timeoutMs: options.timeoutMs,
    headers: tokenHeaders,
    body: {
      name: `Seed Combo ${unique}`,
      description: "Endpoint audit fixture",
      price: 199,
      isActive: true,
      items: [{ foodItemId, quantity: 1 }],
    },
  });
  const createdComboId = extractIdFromResponse(createCombo.parsedBody);
  if (createdComboId) {
    comboId = createdComboId;
  }

  const createGallery = await requestJson({
    method: "POST",
    url: `${options.menuUrl}/api/gallery`,
    timeoutMs: options.timeoutMs,
    headers: tokenHeaders,
    body: {
      image_url: `https://example.com/audit-${unique}.jpg`,
      title: `Seed Gallery ${unique}`,
      description: "Endpoint audit fixture",
    },
  });
  const createdGalleryId = extractIdFromResponse(createGallery.parsedBody);
  if (createdGalleryId) {
    galleryId = createdGalleryId;
  }

  return {
    categoryId,
    foodItemId,
    comboId,
    timeSlotId,
    galleryId,
    orderId: `seed-order-${unique}`,
    tableId: `seed-table-${unique}`,
    staffId: `seed-staff-${unique}`,
  };
}

function resolvePathTemplate(
  endpointPath: string,
  signup: SignupContext,
  resources: ResourceContext,
): string {
  const byParamName: Record<string, string> = {
    subdomain: signup.subdomain,
    session_id: "seed-session",
    daily_number: "1",
    order_id: resources.orderId,
    tableId: resources.tableId,
    table_id: resources.tableId,
    publicId: "seed-public-id",
    folderName: "seed-folder",
    folderPath: "seed-folder",
    gateway: "razorpay",
  };

  let concrete = endpointPath;
  for (const [name, value] of Object.entries(byParamName)) {
    concrete = concrete.replace(new RegExp(`:${name}\\b`, "g"), value);
  }

  if (concrete.includes(":id")) {
    if (endpointPath.includes("/categories/:id")) {
      concrete = concrete.replace(/:id\b/g, resources.categoryId);
    } else if (endpointPath.includes("/fooditems/:id")) {
      concrete = concrete.replace(/:id\b/g, resources.foodItemId);
    } else if (endpointPath.includes("/combos/:id")) {
      concrete = concrete.replace(/:id\b/g, resources.comboId);
    } else if (endpointPath.includes("/time-slots/:id")) {
      concrete = concrete.replace(/:id\b/g, resources.timeSlotId);
    } else if (endpointPath.includes("/gallery/:id")) {
      concrete = concrete.replace(/:id\b/g, resources.galleryId);
    } else if (endpointPath.includes("/staff/:id")) {
      concrete = concrete.replace(/:id\b/g, resources.staffId);
    } else if (endpointPath.includes("/orders/:id")) {
      concrete = concrete.replace(/:id\b/g, resources.orderId);
    } else {
      concrete = concrete.replace(/:id\b/g, "seed-id");
    }
  }

  concrete = concrete.replace(/:[A-Za-z_][A-Za-z0-9_]*\b/g, "seed");
  return concrete;
}

function buildRequestBody(
  endpoint: Endpoint,
  signup: SignupContext,
  resources: ResourceContext,
): unknown {
  const method = endpoint.method.toUpperCase();
  if (!["POST", "PUT", "PATCH"].includes(method)) {
    return undefined;
  }

  const unique = Date.now().toString(36);

  if (endpoint.path.endsWith("/api/auth/register/request-otp") || endpoint.path.endsWith("/v1/core/auth/register/request-otp")) {
    const email = `endpoint.audit.extra.${unique}@restronearme.dev`;
    return {
      email,
      password: `A1!${unique}xZ`,
      confirmPassword: `A1!${unique}xZ`,
      phoneNumber: "9876543210",
    };
  }

  if (endpoint.path.endsWith("/api/auth/register/verify-otp") || endpoint.path.endsWith("/v1/core/auth/register/verify-otp")) {
    return {
      email: signup.email,
      otp: signup.registrationOtp,
    };
  }

  if (endpoint.path.endsWith("/api/auth/login") || endpoint.path.endsWith("/v1/core/auth/login")) {
    return {
      email: signup.email,
      password: signup.password,
    };
  }

  if (endpoint.path.endsWith("/api/auth/login/request-otp") || endpoint.path.endsWith("/v1/core/auth/login/request-otp")) {
    return { email: signup.email };
  }

  if (endpoint.path.endsWith("/api/auth/login/verify-otp") || endpoint.path.endsWith("/v1/core/auth/login/verify-otp")) {
    return {
      userId: signup.userId,
      otp: "000000",
    };
  }

  if (endpoint.path.endsWith("/api/auth/verify") || endpoint.path.endsWith("/v1/core/auth/verify")) {
    return { token: signup.token };
  }

  if (endpoint.path.endsWith("/api/auth/refresh") || endpoint.path.endsWith("/v1/core/auth/refresh")) {
    return { refreshToken: signup.token };
  }

  if (endpoint.path.endsWith("/api/auth/forgot-password/request") || endpoint.path.endsWith("/v1/core/auth/forgot-password/request")) {
    return { email: signup.email };
  }

  if (endpoint.path.endsWith("/api/auth/forgot-password/verify-otp") || endpoint.path.endsWith("/v1/core/auth/forgot-password/verify-otp")) {
    return {
      email: signup.email,
      otp: "000000",
    };
  }

  if (endpoint.path.endsWith("/api/auth/forgot-password/reset") || endpoint.path.endsWith("/v1/core/auth/forgot-password/reset")) {
    return {
      email: signup.email,
      otp: "000000",
      password: `A1!reset${unique}`,
      confirmPassword: `A1!reset${unique}`,
    };
  }

  if (endpoint.path.endsWith("/api/auth/dev/login") || endpoint.path.endsWith("/v1/core/auth/dev/login")) {
    return {
      userId: signup.userId,
      email: signup.email,
      role: "OWNER",
      subdomain: signup.subdomain,
      capabilities: ["core.access", "catalog.manage", "menu.access", "billing.access", "captain.access"],
    };
  }

  if (endpoint.path.includes("/subdomain/check") || endpoint.path.includes("/subdomain/validate") || endpoint.path.includes("/subdomain/suggestions")) {
    return { subdomain: `${signup.subdomain}x` };
  }

  if (endpoint.path.endsWith("/api/subdomain/bulk-check") || endpoint.path.endsWith("/v1/core/subdomain/bulk-check")) {
    return { subdomains: [`${signup.subdomain}x`, `${signup.subdomain}y`] };
  }

  if (endpoint.path.endsWith("/api/subdomain/update") || endpoint.path.endsWith("/v1/core/subdomain/update")) {
    return { subdomain: signup.subdomain };
  }

  if (endpoint.path.includes("/settings/show-add-items")) {
    return { enabled: true };
  }

  if (endpoint.path.includes("/settings/takeaway")) {
    return { enabled: true };
  }

  if (endpoint.path.includes("/settings/visibility") || endpoint.path.includes("/user/visibility-settings")) {
    return {
      show_phone_number: true,
      show_whatsapp_number: true,
    };
  }

  if (endpoint.path.includes("/settings/contact") || endpoint.path.includes("/user/contact-info")) {
    return {
      whatsappNumber: "9876543210",
      instagramLink: `https://example.com/${unique}`,
    };
  }

  if (endpoint.path.endsWith("/api/settings/profile") || endpoint.path.endsWith("/v1/core/settings/profile")) {
    return {
      hotel_name: `Endpoint Audit ${unique}`,
      business_type: "restaurant",
      cuisine_types: ["indian"],
      price_range: "budget",
      business_size: "small",
      about_us: "endpoint audit",
    };
  }

  if (endpoint.path.includes("/profile/hotel-name")) {
    return { hotelName: `Endpoint Hotel ${unique}` };
  }

  if (endpoint.path.includes("/profile/business-type")) {
    return { businessType: "cafe" };
  }

  if (endpoint.path.includes("/profile/cuisine-types")) {
    return { cuisineTypes: ["indian", "chinese"] };
  }

  if (endpoint.path.includes("/profile/price-range")) {
    return { priceRange: "mid_range" };
  }

  if (endpoint.path.includes("/profile/business-size")) {
    return { businessSize: "medium" };
  }

  if (endpoint.path.includes("/profile/about-us")) {
    return { aboutUs: `About ${unique}` };
  }

  if (endpoint.path.includes("/profile/googlemaplink")) {
    return { googlemaplink: `https://maps.example/${unique}` };
  }

  if (endpoint.path.includes("/profile/tax-rates")) {
    return { useCgst: true, useSgst: true, cgst: 2.5, sgst: 2.5 };
  }

  if (endpoint.path.includes("/profile/licenses")) {
    return { useFssai: false, useGstin: false };
  }

  if (endpoint.path.endsWith("/api/categories") || endpoint.path.endsWith("/v1/catalog/categories")) {
    return {
      cat_id: `cat-${unique}`,
      category: `Category ${unique}`,
      isVisible: true,
    };
  }

  if (endpoint.path.includes("/categories/bulk")) {
    return { ids: [resources.categoryId] };
  }

  if (endpoint.path.includes("/categories/priorities")) {
    return { categories: [{ categoryId: resources.categoryId, priority: 1 }] };
  }

  if (endpoint.path.includes("/categories/bulk-visibility")) {
    return { categories: [{ categoryId: resources.categoryId, isVisible: true }] };
  }

  if (endpoint.path.includes("/categories/") && endpoint.path.includes("/time-slot")) {
    return { time_slot_id: resources.timeSlotId };
  }

  if (endpoint.path.includes("/categories/") && endpoint.path.includes("/priority")) {
    return { priority: 1 };
  }

  if (endpoint.path.endsWith("/api/fooditems") || endpoint.path.endsWith("/v1/catalog/fooditems")) {
    return {
      name: `Food ${unique}`,
      description: "endpoint audit",
      price: { fullPrice: 99, halfPrice: 59 },
      type: "veg",
      category_id: resources.categoryId,
      isVisible: true,
    };
  }

  if (endpoint.path.includes("/fooditems/bulk-create") || endpoint.path.includes("/fooditems/bulk")) {
    return {
      items: [
        {
          name: `Bulk Food ${unique}`,
          description: "endpoint audit",
          price: { fullPrice: 129 },
          type: "veg",
          category_id: resources.categoryId,
          isVisible: true,
        },
      ],
    };
  }

  if (endpoint.path.includes("/fooditems/bulk-delete")) {
    return { ids: [resources.foodItemId] };
  }

  if (endpoint.path.includes("/fooditems/bulk-priority")) {
    return { items: [{ id: resources.foodItemId, priority: 2 }] };
  }

  if (endpoint.path.includes("/fooditems/bulk-visibility")) {
    return { items: [{ id: resources.foodItemId, isVisible: true }] };
  }

  if (endpoint.path.includes("/fooditems/") && endpoint.path.includes("/time-slot")) {
    return { time_slot_id: resources.timeSlotId };
  }

  if (endpoint.path.endsWith("/api/combos")) {
    return {
      name: `Combo ${unique}`,
      description: "endpoint audit",
      price: 189,
      isActive: true,
      items: [{ foodItemId: resources.foodItemId, quantity: 1 }],
    };
  }

  if (endpoint.path.includes("/combos/") && endpoint.path.endsWith("/items")) {
    return {
      items: [{ foodItemId: resources.foodItemId, quantity: 1 }],
    };
  }

  if (endpoint.path.includes("/time-slots") && method === "POST") {
    return {
      name: `Slot ${unique}`,
      start_time: "10:00",
      end_time: "12:00",
      days: [1, 2],
      is_active: true,
    };
  }

  if (endpoint.path.includes("/time-slots/") && method === "PUT") {
    return {
      name: `Slot Updated ${unique}`,
      start_time: "11:00",
      end_time: "13:00",
      days: [1, 2, 3],
      is_active: true,
    };
  }

  if (endpoint.path.endsWith("/api/gallery")) {
    return {
      image_url: `https://example.com/gallery-${unique}.jpg`,
      title: `Gallery ${unique}`,
    };
  }

  if (endpoint.path.includes("/images/upload")) {
    return {
      image: "base64-placeholder",
      folder: "endpoint-audit",
    };
  }

  if (endpoint.path.includes("/billing-sync/upload")) {
    return {
      session_id: `session-${unique}`,
      billed_orders: [],
    };
  }

  if (endpoint.path.includes("/billing-sync/retry") || endpoint.path.includes("/billing-sync/recover")) {
    return { limit: 5 };
  }

  if (endpoint.path.includes("/payments/verify")) {
    return {
      orderId: resources.orderId,
      paymentId: `pay-${unique}`,
      signature: `sig-${unique}`,
    };
  }

  if (endpoint.path.includes("/payments/webhook")) {
    return {
      event: "payment.captured",
      payload: {},
    };
  }

  if (endpoint.path.includes("/customer/orders") && method === "POST") {
    return {
      table_id: resources.tableId,
      items: [{ food_item_id: resources.foodItemId, quantity: 1 }],
    };
  }

  if (endpoint.path.endsWith("/api/staff") && method === "POST") {
    return {
      email: `staff.${unique}@restronearme.dev`,
      role: "CAPTAIN",
      staff_name: `Staff ${unique}`,
    };
  }

  if (endpoint.path.includes("/api/staff/setup")) {
    return {
      token: `setup-${unique}`,
      password: `A1!setup${unique}`,
      confirmPassword: `A1!setup${unique}`,
      staffName: `Staff ${unique}`,
    };
  }

  if (endpoint.path.includes("/api/staff/") && method === "PATCH") {
    return { staff_name: `Updated Staff ${unique}` };
  }

  if (endpoint.path.includes("/api/settings/table-number") || endpoint.path.includes("/api/tables")) {
    return {
      table_number: `T-${unique}`,
      seat_capacity: 4,
    };
  }

  if (endpoint.path.includes("/api/settings/captain-mode") || endpoint.path.includes("/api/settings/chef-mode")) {
    return { enabled: true };
  }

  if (endpoint.path.includes("/api/ads") && (method === "POST" || method === "PUT" || method === "PATCH")) {
    return {
      title: `Ad ${unique}`,
      description: "endpoint audit",
      is_active: true,
    };
  }

  if (endpoint.path.includes("/api/owner/order-history-bulk")) {
    return {
      ids: [resources.orderId],
      permanent: false,
    };
  }

  if (endpoint.path.includes("/api/owner/orders") && method === "POST") {
    return {
      table_id: resources.tableId,
      items: [{ food_item_id: resources.foodItemId, quantity: 1 }],
    };
  }

  if (endpoint.path.includes("/api/owner/orders/") && endpoint.path.endsWith("/bill")) {
    return {
      payment_method: "cash",
      amount_paid: 100,
    };
  }

  if (endpoint.path.includes("/api/owner/orders/") && endpoint.path.endsWith("/items")) {
    return {
      items: [{ food_item_id: resources.foodItemId, quantity: 1 }],
    };
  }

  if (endpoint.path.includes("/api/captain/orders/") && endpoint.path.endsWith("/table")) {
    return {
      table_id: resources.tableId,
    };
  }

  if (endpoint.path.includes("/api/captain/orders/") && endpoint.path.endsWith("/bill")) {
    return {
      payment_method: "cash",
      amount_paid: 100,
    };
  }

  return {};
}

function expectedFixedStatus(endpoint: Endpoint): number | null {
  if (endpoint.path.startsWith("/health") || endpoint.path === "/ready") {
    return 200;
  }

  if (endpoint.path === "/api/health") {
    return 200;
  }

  return null;
}

function shouldUsePrimaryJwt(endpoint: Endpoint): boolean {
  if (endpoint.path.startsWith("/health") || endpoint.path === "/ready") {
    return false;
  }

  return true;
}

function resolveAcceptedDeviation(
  endpointPath: string,
  observation: ProbeObservation,
): string | null {
  const body = observation.bodyPreview.toLowerCase();
  const isImageEndpoint =
    endpointPath.startsWith("/api/images") || endpointPath.startsWith("/v1/menu/images");
  const isFoodGalleryEndpoint =
    endpointPath === "/api/images/food-gallery" || endpointPath === "/v1/menu/images/food-gallery";

  if (
    isImageEndpoint &&
    observation.status === 500 &&
    (body.includes("must supply cloud_name") || body.includes("must supply api_key"))
  ) {
    return "Accepted local deviation: Cloudinary credentials are not configured in local run.";
  }

  if (
    isFoodGalleryEndpoint &&
    observation.status === 404 &&
    body.includes("no images found in food-gallery folder")
  ) {
    return "Accepted local deviation: food-gallery folder is empty for local fixture subdomain.";
  }

  return null;
}

async function runEndpointProbe(params: {
  endpoint: Endpoint;
  options: CliOptions;
  signup: SignupContext;
  resources: ResourceContext;
  requestIndex: number;
}): Promise<EndpointProbeResult> {
  const baseUrl = getServiceBaseUrl(params.options, params.endpoint.service);
  const concretePath = resolvePathTemplate(params.endpoint.path, params.signup, params.resources);
  const body = buildRequestBody(params.endpoint, params.signup, params.resources);
  const useJwt = shouldUsePrimaryJwt(params.endpoint);

  const headers: Record<string, string> = {
    "X-Forwarded-For": `10.70.${Math.floor(params.requestIndex / 250)}.${(params.requestIndex % 250) + 1}`,
  };

  if (useJwt) {
    headers.Authorization = `Bearer ${params.signup.token}`;
    headers["X-Restaurant-Subdomain"] = params.signup.subdomain;
  }

  let observation = await requestJson({
    method: params.endpoint.method,
    url: `${baseUrl}${concretePath}`,
    timeoutMs: params.options.timeoutMs,
    headers,
    body,
  });

  if (observation.status === 0) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await sleep(350 * attempt);
      const retried = await requestJson({
        method: params.endpoint.method,
        url: `${baseUrl}${concretePath}`,
        timeoutMs: params.options.timeoutMs,
        headers,
        body,
      });
      observation = retried;
      if (observation.status !== 0) {
        break;
      }
    }
  }

  const hasPathParams = params.endpoint.path.includes(":");
  const acceptedDeviation = resolveAcceptedDeviation(params.endpoint.path, observation);

  let outcome: "pass" | "fail" = "pass";
  let failureReason: EndpointProbeResult["failureReason"];

  if (acceptedDeviation) {
    outcome = "pass";
  } else if (observation.status === 0) {
    outcome = "fail";
    failureReason = "network_error";
  } else if (observation.status >= 500) {
    outcome = "fail";
    failureReason = "server_error";
  } else if (!hasPathParams && observation.status === 404) {
    outcome = "fail";
    failureReason = "unexpected_404_non_param_route";
  } else {
    const expectedStatus = expectedFixedStatus(params.endpoint);
    if (expectedStatus !== null && observation.status !== expectedStatus) {
      outcome = "fail";
      failureReason = "expected_status_mismatch";
    }
  }

  return {
    method: params.endpoint.method,
    endpointPath: params.endpoint.path,
    concretePath,
    service: params.endpoint.service,
    baseUrl,
    hasPathParams,
    usedPrimaryJwt: useJwt,
    requestBodyPreview: body !== undefined ? JSON.stringify(body).slice(0, 400) : undefined,
    observation,
    outcome,
    acceptedDeviation: acceptedDeviation ?? undefined,
    failureReason,
  };
}

function maybeRefreshResourceIds(
  result: EndpointProbeResult,
  resources: ResourceContext,
): void {
  if (result.outcome === "fail") {
    return;
  }

  if (result.observation.status < 200 || result.observation.status >= 300) {
    return;
  }

  let parsed: unknown = null;
  if (result.observation.isJson && result.observation.bodyPreview.trim().length > 0) {
    try {
      parsed = JSON.parse(result.observation.bodyPreview) as unknown;
    } catch {
      parsed = null;
    }
  }
  const id = extractIdFromResponse(parsed);
  if (!id) {
    return;
  }

  if (result.endpointPath.endsWith("/api/categories") || result.endpointPath.endsWith("/v1/catalog/categories")) {
    resources.categoryId = id;
  } else if (result.endpointPath.endsWith("/api/fooditems") || result.endpointPath.endsWith("/v1/catalog/fooditems")) {
    resources.foodItemId = id;
  } else if (result.endpointPath.endsWith("/api/combos")) {
    resources.comboId = id;
  } else if (result.endpointPath.endsWith("/api/time-slots")) {
    resources.timeSlotId = id;
  } else if (result.endpointPath.endsWith("/api/gallery")) {
    resources.galleryId = id;
  }
}

async function cleanupResources(
  options: CliOptions,
  signup: SignupContext,
  resources: ResourceContext,
): Promise<void> {
  const headers = {
    Authorization: `Bearer ${signup.token}`,
    "X-Restaurant-Subdomain": signup.subdomain,
    "X-Forwarded-For": "10.80.0.1",
  };

  const cleanupTargets = [
    `${options.menuUrl}/api/combos/${resources.comboId}`,
    `${options.menuUrl}/api/fooditems/${resources.foodItemId}`,
    `${options.menuUrl}/api/categories/${resources.categoryId}`,
    `${options.menuUrl}/api/time-slots/${resources.timeSlotId}`,
    `${options.menuUrl}/api/gallery/${resources.galleryId}`,
  ];

  for (const url of cleanupTargets) {
    await requestJson({
      method: "DELETE",
      url,
      timeoutMs: options.timeoutMs,
      headers,
    });
  }
}

function toMarkdownReport(params: {
  generatedAt: string;
  options: CliOptions;
  signup: SignupContext;
  total: number;
  passCount: number;
  failCount: number;
  results: EndpointProbeResult[];
}): string {
  const failures = params.results.filter((item) => item.outcome === "fail");
  const accepted = params.results.filter((item) => Boolean(item.acceptedDeviation));
  const failuresByReason: Record<string, number> = {};
  for (const failure of failures) {
    const reason = failure.failureReason ?? "unknown";
    failuresByReason[reason] = (failuresByReason[reason] ?? 0) + 1;
  }

  const byService: Record<string, { total: number; pass: number; fail: number }> = {};
  for (const item of params.results) {
    if (!byService[item.service]) {
      byService[item.service] = { total: 0, pass: 0, fail: 0 };
    }
    byService[item.service].total += 1;
    if (item.outcome === "pass") {
      byService[item.service].pass += 1;
    } else {
      byService[item.service].fail += 1;
    }
  }

  const lines: string[] = [];
  lines.push("# Runtime New Endpoint Exhaustive Audit");
  lines.push("");
  lines.push(`Generated At: ${params.generatedAt}`);
  lines.push(`Total endpoints tested: ${params.total}`);
  lines.push(`Pass: ${params.passCount}`);
  lines.push(`Fail: ${params.failCount}`);
  lines.push("");
  lines.push("## Auth Flow");
  lines.push("");
  lines.push(`- Signup user email: ${params.signup.email}`);
  lines.push(`- Signup subdomain: ${params.signup.subdomain}`);
  lines.push(`- Primary JWT reuse: yes (used on all non-health endpoint probes)`);
  lines.push("");
  lines.push("## Service Coverage");
  lines.push("");
  for (const [service, stats] of Object.entries(byService).sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`- ${service}: total=${stats.total}, pass=${stats.pass}, fail=${stats.fail}`);
  }
  lines.push("");
  lines.push("## Failure Breakdown");
  lines.push("");
  if (failures.length === 0) {
    lines.push("- None");
  } else {
    for (const [reason, count] of Object.entries(failuresByReason).sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`- ${reason}: ${count}`);
    }
  }
  lines.push("");
  lines.push("## Accepted Deviations");
  lines.push("");
  if (accepted.length === 0) {
    lines.push("- None");
  } else {
    for (const item of accepted.slice(0, 100)) {
      lines.push(
        `- ${item.method} ${item.endpointPath} | status=${item.observation.status} | ${item.acceptedDeviation}`,
      );
    }
  }
  lines.push("");
  lines.push("## Failure Details (first 200)");
  lines.push("");
  if (failures.length === 0) {
    lines.push("- None");
  } else {
    for (const item of failures.slice(0, 200)) {
      lines.push(
        `- ${item.method} ${item.endpointPath} | concrete=${item.concretePath} | service=${item.service} | status=${item.observation.status} | reason=${item.failureReason} | body=${item.observation.bodyPreview.replace(/\s+/g, " ").slice(0, 250)}`,
      );
    }
  }
  lines.push("");
  lines.push("## Notes");
  lines.push("");
  lines.push("- Route-level success criteria: no network failures, no 5xx, no unexpected 404 for non-param routes.");
  lines.push("- Health/readiness endpoints are strictly asserted as 200.");
  lines.push("- Dangerous settings endpoints run last and only when --include-dangerous=true.");

  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required");
  }

  const rawAudit = fs.readFileSync(options.auditJsonPath, "utf8");
  const audit = JSON.parse(rawAudit) as AuditJson;

  const uniqueNewEndpoints = new Map<string, Endpoint>();
  for (const endpoint of audit.newEndpoints) {
    uniqueNewEndpoints.set(endpointServiceKey(endpoint), endpoint);
  }

  const allEndpoints = [...uniqueNewEndpoints.values()]
    .sort((a, b) => {
      const wA = endpointSortWeight(a);
      const wB = endpointSortWeight(b);
      if (wA !== wB) {
        return wA - wB;
      }
      return endpointKey(a).localeCompare(endpointKey(b));
    })
    .filter((endpoint) => options.includeDangerous || !endpoint.path.includes("/api/settings/danger/"));

  const signup = await performSignupFlow(options, databaseUrl);
  const resources = await seedMenuResources(options, signup);

  const results: EndpointProbeResult[] = [];

  try {
    let index = 0;
    for (const endpoint of allEndpoints) {
      index += 1;
      const result = await runEndpointProbe({
        endpoint,
        options,
        signup,
        resources,
        requestIndex: index,
      });

      results.push(result);
      maybeRefreshResourceIds(result, resources);

      if (index % 40 === 0 || index === allEndpoints.length) {
        // eslint-disable-next-line no-console
        console.log(`Progress: ${index}/${allEndpoints.length}`);
      }
    }
  } finally {
    await cleanupResources(options, signup, resources);
  }

  fs.mkdirSync(options.outputDir, { recursive: true });

  const generatedAt = new Date().toISOString();
  const passCount = results.filter((item) => item.outcome === "pass").length;
  const failCount = results.length - passCount;

  const jsonOut = path.join(options.outputDir, "runtime-new-endpoint-exhaustive-audit.json");
  const mdOut = path.join(options.outputDir, "runtime-new-endpoint-exhaustive-audit.md");

  fs.writeFileSync(
    jsonOut,
    JSON.stringify(
      {
        generatedAt,
        options: {
          auditJsonPath: options.auditJsonPath,
          outputDir: options.outputDir,
          timeoutMs: options.timeoutMs,
          coreUrl: options.coreUrl,
          catalogUrl: options.catalogUrl,
          menuUrl: options.menuUrl,
          operationsUrl: options.operationsUrl,
          liveSocketsUrl: options.liveSocketsUrl,
          outboxWorkerUrl: options.outboxWorkerUrl,
          includeDangerous: options.includeDangerous,
        },
        signupFlow: {
          email: signup.email,
          userId: signup.userId,
          subdomain: signup.subdomain,
          primaryJwtReused: true,
        },
        summary: {
          endpointsTested: results.length,
          passCount,
          failCount,
        },
        results,
      },
      null,
      2,
    ),
    "utf8",
  );

  fs.writeFileSync(
    mdOut,
    toMarkdownReport({
      generatedAt,
      options,
      signup,
      total: results.length,
      passCount,
      failCount,
      results,
    }),
    "utf8",
  );

  // eslint-disable-next-line no-console
  console.log("Runtime new endpoint exhaustive audit generated:");
  // eslint-disable-next-line no-console
  console.log(`- ${jsonOut}`);
  // eslint-disable-next-line no-console
  console.log(`- ${mdOut}`);

  if (failCount > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error("runtime-new-endpoint-exhaustive-audit failed:", error);
  process.exit(1);
});
