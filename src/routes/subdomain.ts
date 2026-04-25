import { Router } from "express";
import { getPrismaClient, withTransientDatabaseRetry } from "../lib";
import { authenticate, type AuthenticatedRequest } from "../middleware/auth";
import { isSubdomainFormatValid, normalizeSubdomain } from "../utils/auth";

const RESERVED = new Set(["www", "api", "admin", "auth", "billing", "captain", "catalog", "core", "settings"]);

const router = Router();

function validateSubdomain(value: string): { valid: boolean; reason?: string } {
  if (!isSubdomainFormatValid(value)) {
    return { valid: false, reason: "invalid_format" };
  }
  if (RESERVED.has(value)) {
    return { valid: false, reason: "subdomain_reserved" };
  }
  return { valid: true };
}

async function checkAvailabilityRaw(subdomain: string): Promise<{ available: boolean; reason?: string }> {
  const normalized = normalizeSubdomain(subdomain);
  const validation = validateSubdomain(normalized);
  if (!validation.valid) {
    return { available: false, reason: validation.reason };
  }

  const prisma = getPrismaClient();
  const rows = (await withTransientDatabaseRetry(
    "subdomain.checkAvailabilityRaw",
    () => prisma.$queryRawUnsafe("SELECT id FROM users WHERE subdomain = $1 LIMIT 1", normalized),
  )) as Array<{ id: string }>;

  if (rows[0]) {
    return { available: false, reason: "subdomain_taken" };
  }

  return { available: true };
}

router.get("/check/:subdomain", authenticate, async (req, res) => {
  const subdomain = normalizeSubdomain(req.params.subdomain);
  const result = await checkAvailabilityRaw(subdomain);
  return res.json({
    success: true,
    subdomain,
    available: result.available,
    reason: result.reason,
  });
});

router.post("/check", authenticate, async (req, res) => {
  const subdomain = normalizeSubdomain(String(req.body?.subdomain ?? ""));
  const result = await checkAvailabilityRaw(subdomain);
  return res.json({ success: true, subdomain, available: result.available, reason: result.reason });
});

router.post("/bulk-check", authenticate, async (req, res) => {
  const subdomains = Array.isArray(req.body?.subdomains) ? req.body.subdomains : null;
  if (!subdomains || subdomains.length === 0) {
    return res.status(400).json({ success: false, error: "Subdomains array is required" });
  }

  if (subdomains.length > 50) {
    return res.status(400).json({ success: false, error: "Maximum 50 subdomains allowed" });
  }

  const results: Record<string, { available: boolean; reason?: string }> = {};
  for (const entry of subdomains) {
    const candidate = normalizeSubdomain(String(entry));
    results[candidate] = await checkAvailabilityRaw(candidate);
  }

  return res.json({ success: true, count: Object.keys(results).length, results });
});

router.get("/suggestions/:subdomain", authenticate, async (req, res) => {
  const input = normalizeSubdomain(req.params.subdomain);
  const limit = Math.min(Number(req.query.limit ?? 10), 20);

  const availability = await checkAvailabilityRaw(input);
  if (availability.available) {
    return res.json({ success: true, subdomain: input, available: true, suggestions: [] });
  }

  const suffixes = ["menu", "kitchen", "food", "cafe", "official", "online", "hq", "2026", "123"];
  const suggestions: Array<{ subdomain: string; quality: string }> = [];

  for (const suffix of suffixes) {
    if (suggestions.length >= limit) {
      break;
    }
    const candidate = normalizeSubdomain(`${input}${suffix}`);
    const check = await checkAvailabilityRaw(candidate);
    if (check.available) {
      suggestions.push({ subdomain: candidate, quality: "good" });
    }
  }

  return res.json({ success: true, subdomain: input, available: false, suggestions });
});

router.get("/validate/:subdomain", async (req, res) => {
  const subdomain = normalizeSubdomain(req.params.subdomain);
  const validation = validateSubdomain(subdomain);
  return res.json({
    success: true,
    subdomain,
    valid: validation.valid,
    reason: validation.reason ?? null,
  });
});

router.get("/cache/stats", authenticate, async (_req, res) => {
  return res.json({
    success: true,
    cache: {
      enabled: false,
      provider: "none",
      note: "Core subdomain service currently performs direct checks without local cache.",
    },
  });
});

router.put("/update", authenticate, async (req: AuthenticatedRequest, res) => {
  const userId = req.user?.userId;
  const subdomain = normalizeSubdomain(String(req.body?.subdomain ?? ""));

  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const availability = await checkAvailabilityRaw(subdomain);
  if (!availability.available) {
    return res.status(400).json({ success: false, error: availability.reason, available: false });
  }

  const prisma = getPrismaClient();
  await withTransientDatabaseRetry(
    "subdomain.update",
    () => prisma.$executeRawUnsafe('UPDATE users SET subdomain = $1, "updatedAt" = NOW() WHERE id = $2', subdomain, userId),
  );

  return res.json({ success: true, message: "Subdomain updated successfully", data: { new_subdomain: subdomain } });
});

export default router;
