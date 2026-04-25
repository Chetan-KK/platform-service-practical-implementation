import { randomUUID } from "crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { getPrismaClient } from "../lib";
import { authenticate, type AuthenticatedRequest } from "../middleware/auth";
import { isSubdomainFormatValid, normalizeSubdomain } from "../utils/auth";

const router = Router();

type RouteHandler = (req: Request, res: Response, next: NextFunction) => unknown;

function isTransientDatabaseError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  if (code === "P1001") {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error ?? "");
  return (
    message.includes("Can't reach database server") ||
    message.includes("Connection reset") ||
    message.includes("forcibly closed by the remote host")
  );
}

function withRouteSafety(handler: RouteHandler): RouteHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(handler(req, res, next)).catch((error: unknown) => {
      if (res.headersSent) {
        next(error);
        return;
      }

      if (isTransientDatabaseError(error)) {
        res.status(503).json({
          success: false,
          error: "Database temporarily unavailable. Please retry.",
        });
        return;
      }

      next(error);
    });
  };
}

function hardenAsyncRoutes(targetRouter: Router): void {
  const methods: Array<"get" | "post" | "put" | "patch" | "delete"> = [
    "get",
    "post",
    "put",
    "patch",
    "delete",
  ];

  for (const method of methods) {
    const original = (targetRouter as any)[method].bind(targetRouter);
    (targetRouter as any)[method] = (routePath: unknown, ...handlers: unknown[]) => {
      const wrappedHandlers = handlers.map((handler) => {
        if (typeof handler !== "function") {
          return handler;
        }
        return withRouteSafety(handler as RouteHandler);
      });

      return original(routePath, ...wrappedHandlers);
    };
  }
}

hardenAsyncRoutes(router);

function calculateProfileCompletion(businessProfile: Record<string, unknown> | null | undefined): number {
  if (!businessProfile) {
    return 0;
  }

  const weights: Record<string, number> = {
    businessName: 10,
    businessType: 10,
    cuisineTypes: 8,
    foodTypes: 8,
    priceRange: 6,
    operatingHours: 6,
    servicesOffered: 5,
    seatingCapacity: 4,
    businessSize: 4,
    targetCustomers: 5,
    establishedYear: 3,
    certifications: 3,
    socialMedia: 5,
  };

  const maxScore = Object.values(weights).reduce((sum, weight) => sum + weight, 0);
  let score = 0;

  for (const [field, weight] of Object.entries(weights)) {
    const value = businessProfile[field];
    const hasValue = Array.isArray(value) ? value.length > 0 : Boolean(value);
    if (hasValue) {
      score += weight;
    }
  }

  return Math.round((score / maxScore) * 100);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractStoredBusinessProfile(profileCompletion: unknown): Record<string, unknown> {
  if (!isPlainRecord(profileCompletion)) {
    return {};
  }

  const nestedCamel = profileCompletion.businessProfile;
  if (isPlainRecord(nestedCamel)) {
    return nestedCamel;
  }

  const nestedSnake = profileCompletion.business_profile;
  if (isPlainRecord(nestedSnake)) {
    return nestedSnake;
  }

  const metadataKeys = ["percentage", "profile_completion", "lastUpdated", "last_updated"];
  const hasMetadata = metadataKeys.some((key) => key in profileCompletion);
  if (hasMetadata) {
    return {};
  }

  return profileCompletion;
}

function extractStoredCompletionPercentage(
  profileCompletion: unknown,
  businessProfile: Record<string, unknown>,
): number {
  if (isPlainRecord(profileCompletion)) {
    const percentage = profileCompletion.percentage;
    if (typeof percentage === "number" && Number.isFinite(percentage)) {
      return Math.max(0, Math.min(100, Math.round(percentage)));
    }

    const legacy = profileCompletion.profile_completion;
    if (typeof legacy === "number" && Number.isFinite(legacy)) {
      return Math.max(0, Math.min(100, Math.round(legacy)));
    }
  }

  return calculateProfileCompletion(businessProfile);
}

function extractStoredLastUpdated(profileCompletion: unknown, fallback: Date): Date {
  if (isPlainRecord(profileCompletion)) {
    const raw = profileCompletion.lastUpdated ?? profileCompletion.last_updated;
    if (typeof raw === "string" || raw instanceof Date) {
      const parsed = new Date(raw);
      if (!Number.isNaN(parsed.getTime())) {
        return parsed;
      }
    }
  }

  return fallback;
}

router.get("/check-subdomain/:subdomain", async (req, res: Response) => {
  const subdomain = normalizeSubdomain(req.params.subdomain);
  if (!isSubdomainFormatValid(subdomain)) {
    return res.status(400).json({ success: false, error: "Invalid subdomain format" });
  }

  const prisma = getPrismaClient();
  const rows = (await prisma.$queryRawUnsafe(
    "SELECT id FROM users WHERE subdomain = $1 LIMIT 1",
    subdomain,
  )) as Array<{ id: string }>;

  return res.json({ success: true, exists: Boolean(rows[0]), subdomain });
});

router.get("/hotel-info/:subdomain", async (req, res: Response) => {
  const subdomain = normalizeSubdomain(req.params.subdomain);
  if (!isSubdomainFormatValid(subdomain)) {
    return res.status(400).json({ success: false, error: "Invalid subdomain format" });
  }

  const prisma = getPrismaClient();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT u.subdomain, up.hotel_name, up.address, up.about_us, up.googlemaplink, up.show_add_items, up.is_takeaway,
            uc.instagram_link, uc.show_phone_number, uc.phone_number, uc.show_whatsapp_number, uc.whatsapp_number
       FROM users u
       LEFT JOIN user_profiles up ON up.user_id = u.id
       LEFT JOIN user_contacts uc ON uc.user_id = u.id
      WHERE u.subdomain = $1
      LIMIT 1`,
    subdomain,
  )) as Array<{
    subdomain: string;
    hotel_name: string | null;
    address: string | null;
    about_us: string | null;
    googlemaplink: string | null;
    show_add_items: boolean | null;
    is_takeaway: boolean | null;
    instagram_link: string | null;
    show_phone_number: boolean | null;
    phone_number: string | null;
    show_whatsapp_number: boolean | null;
    whatsapp_number: string | null;
  }>;

  const info = rows[0];
  if (!info) {
    return res.status(404).json({ success: false, error: "Hotel not found" });
  }

  const response: Record<string, unknown> = {
    success: true,
    hotel_name: info.hotel_name ?? "",
    subdomain: info.subdomain,
    address: info.address ?? "",
    about_us: info.about_us ?? "",
    googlemaplink: info.googlemaplink ?? "",
    instagram_link: info.instagram_link ?? "",
    show_add_items: info.show_add_items ?? true,
    is_takeaway: info.is_takeaway ?? false,
  };

  if (info.show_phone_number && info.phone_number) {
    response.phone_number = info.phone_number;
  }
  if (info.show_whatsapp_number && info.whatsapp_number) {
    response.whatsapp_number = info.whatsapp_number;
  }

  return res.json(response);
});

router.put("/subdomain", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const subdomain = normalizeSubdomain(String(req.body?.subdomain ?? ""));
  const hotelName = typeof req.body?.hotelName === "string" ? req.body.hotelName.trim() : "";

  if (!req.user?.userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }
  if (!isSubdomainFormatValid(subdomain)) {
    return res.status(400).json({ success: false, error: "Invalid subdomain format" });
  }

  const prisma = getPrismaClient();
  const existing = (await prisma.$queryRawUnsafe(
    "SELECT id FROM users WHERE subdomain = $1 AND id <> $2 LIMIT 1",
    subdomain,
    req.user.userId,
  )) as Array<{ id: string }>;
  if (existing[0]) {
    return res.status(400).json({ success: false, error: "Subdomain is already taken" });
  }

  await prisma.$executeRawUnsafe('UPDATE users SET subdomain = $1, "updatedAt" = NOW() WHERE id = $2', subdomain, req.user.userId);

  if (hotelName) {
    await prisma.$executeRawUnsafe(
      "INSERT INTO user_profiles (id, user_id, hotel_name, updated_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (user_id) DO UPDATE SET hotel_name = EXCLUDED.hotel_name, updated_at = NOW()",
      req.user.userId,
      req.user.userId,
      hotelName,
    );
  }

  return res.json({ success: true, message: "Subdomain updated successfully" });
});

router.get("/contact-info", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT uc.phone_number, uc.whatsapp_number, uc.instagram_link,
            up.hotel_name, up.address,
            uc.show_phone_number, uc.show_whatsapp_number
       FROM users u
       LEFT JOIN user_contacts uc ON uc.user_id = u.id
       LEFT JOIN user_profiles up ON up.user_id = u.id
      WHERE u.id = $1
      LIMIT 1`,
    userId,
  )) as Array<{
    phone_number: string | null;
    whatsapp_number: string | null;
    instagram_link: string | null;
    hotel_name: string | null;
    address: string | null;
    show_phone_number: boolean | null;
    show_whatsapp_number: boolean | null;
  }>;

  const row = rows[0];
  return res.json({
    success: true,
    contact_info: {
      phone_number: row?.phone_number ?? "",
      whatsapp_number: row?.whatsapp_number ?? "",
      instagram_link: row?.instagram_link ?? "",
      hotel_name: row?.hotel_name ?? "",
      address: row?.address ?? "",
    },
    visibility_settings: {
      show_phone_number: row?.show_phone_number ?? true,
      show_whatsapp_number: row?.show_whatsapp_number ?? true,
    },
  });
});

router.put("/contact-info", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const phoneNumber = typeof req.body?.phoneNumber === "string" ? req.body.phoneNumber.trim() : undefined;
  const whatsappNumber = typeof req.body?.whatsappNumber === "string" ? req.body.whatsappNumber.trim() : undefined;
  const instagramLink = typeof req.body?.instagramLink === "string" ? req.body.instagramLink.trim() : undefined;
  const hotelName = typeof req.body?.hotelName === "string" ? req.body.hotelName.trim() : undefined;
  const address = typeof req.body?.address === "string" ? req.body.address.trim() : undefined;

  const prisma = getPrismaClient();
  await prisma.$executeRawUnsafe(
    `INSERT INTO user_contacts (id, user_id, phone_number, whatsapp_number, instagram_link, updated_at)
     VALUES ($1, $2, $3, $4, $5, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET phone_number = COALESCE($3, user_contacts.phone_number),
                   whatsapp_number = COALESCE($4, user_contacts.whatsapp_number),
                   instagram_link = COALESCE($5, user_contacts.instagram_link),
                   updated_at = NOW()`,
    randomUUID(),
    userId,
    phoneNumber ?? null,
    whatsappNumber ?? null,
    instagramLink ?? null,
  );

  await prisma.$executeRawUnsafe(
    `INSERT INTO user_profiles (id, user_id, hotel_name, address, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET hotel_name = COALESCE($3, user_profiles.hotel_name),
                   address = COALESCE($4, user_profiles.address),
                   updated_at = NOW()`,
    userId,
    userId,
    hotelName ?? null,
    address ?? null,
  );

  return res.json({ success: true, message: "Contact information updated successfully" });
});

router.get("/visibility-settings", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const rows = (await prisma.$queryRawUnsafe(
    "SELECT show_phone_number, show_whatsapp_number FROM user_contacts WHERE user_id = $1 LIMIT 1",
    userId,
  )) as Array<{ show_phone_number: boolean | null; show_whatsapp_number: boolean | null }>;

  return res.json({
    success: true,
    visibility_settings: {
      show_phone_number: rows[0]?.show_phone_number ?? true,
      show_whatsapp_number: rows[0]?.show_whatsapp_number ?? true,
    },
  });
});

router.put("/visibility-settings", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const showPhoneNumber = typeof req.body?.showPhoneNumber === "boolean" ? req.body.showPhoneNumber : undefined;
  const showWhatsappNumber = typeof req.body?.showWhatsappNumber === "boolean" ? req.body.showWhatsappNumber : undefined;

  if (showPhoneNumber === undefined && showWhatsappNumber === undefined) {
    return res.status(400).json({ success: false, error: "At least one visibility setting must be provided" });
  }

  const prisma = getPrismaClient();
  await prisma.$executeRawUnsafe(
    `INSERT INTO user_contacts (id, user_id, show_phone_number, show_whatsapp_number, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET show_phone_number = COALESCE($3, user_contacts.show_phone_number),
                   show_whatsapp_number = COALESCE($4, user_contacts.show_whatsapp_number),
                   updated_at = NOW()`,
    randomUUID(),
    userId,
    showPhoneNumber ?? null,
    showWhatsappNumber ?? null,
  );

  return res.json({ success: true, message: "Visibility settings updated successfully" });
});

router.get("/address", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const rows = (await prisma.$queryRawUnsafe(
    "SELECT address FROM user_profiles WHERE user_id = $1 LIMIT 1",
    userId,
  )) as Array<{ address: string | null }>;

  return res.json({ success: true, address: rows[0]?.address ?? "" });
});

router.put("/address", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  if (typeof req.body?.address !== "string") {
    return res.status(400).json({ success: false, error: "Address field is required" });
  }

  const sanitized = req.body.address.trim();
  if (sanitized.length > 500) {
    return res.status(400).json({ success: false, error: "Address is too long (maximum 500 characters)" });
  }

  const prisma = getPrismaClient();
  await prisma.$executeRawUnsafe(
    `INSERT INTO user_profiles (id, user_id, address, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET address = EXCLUDED.address, updated_at = NOW()`,
    userId,
    userId,
    sanitized,
  );

  return res.json({ success: true, message: "Address updated successfully", address: sanitized });
});

router.delete("/address", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  await prisma.$executeRawUnsafe(
    `INSERT INTO user_profiles (id, user_id, address, updated_at)
     VALUES ($1, $2, '', NOW())
     ON CONFLICT (user_id)
     DO UPDATE SET address = '', updated_at = NOW()`,
    userId,
    userId,
  );

  return res.json({ success: true, message: "Address cleared successfully", address: "" });
});

router.get("/my-hotel-info", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const rows = (await prisma.$queryRawUnsafe(
    `SELECT u.subdomain, up.hotel_name, up.address, up.about_us, up.googlemaplink,
            uc.instagram_link, uc.phone_number, uc.whatsapp_number,
            uc.show_phone_number, uc.show_whatsapp_number
       FROM users u
       LEFT JOIN user_profiles up ON up.user_id = u.id
       LEFT JOIN user_contacts uc ON uc.user_id = u.id
      WHERE u.id = $1
      LIMIT 1`,
    userId,
  )) as Array<{
    subdomain: string | null;
    hotel_name: string | null;
    address: string | null;
    about_us: string | null;
    googlemaplink: string | null;
    instagram_link: string | null;
    phone_number: string | null;
    whatsapp_number: string | null;
    show_phone_number: boolean | null;
    show_whatsapp_number: boolean | null;
  }>;

  const row = rows[0];
  if (!row) {
    return res.status(404).json({ success: false, error: "User not found" });
  }

  return res.json({
    success: true,
    hotel_name: row.hotel_name ?? "",
    subdomain: row.subdomain ?? "",
    address: row.address ?? "",
    about_us: row.about_us ?? "",
    googlemaplink: row.googlemaplink ?? "",
    instagram_link: row.instagram_link ?? "",
    phone_number: row.phone_number ?? "",
    whatsapp_number: row.whatsapp_number ?? "",
    visibility_settings: {
      show_phone_number: row.show_phone_number ?? true,
      show_whatsapp_number: row.show_whatsapp_number ?? true,
    },
  });
});

router.delete("/reset-hotel-data", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const confirmationCode = req.body?.confirmationCode;
  if (confirmationCode !== "DELETE_ALL_DATA") {
    return res.status(400).json({
      success: false,
      error: 'Confirmation required. Please provide confirmationCode: "DELETE_ALL_DATA"',
    });
  }

  const prisma = getPrismaClient();
  await prisma.$executeRawUnsafe(
    `UPDATE user_profiles
        SET hotel_name = NULL,
            address = NULL,
            about_us = NULL,
            googlemaplink = NULL,
            updated_at = NOW()
      WHERE user_id = $1`,
    userId,
  );

  await prisma.$executeRawUnsafe(
    `UPDATE user_contacts
        SET whatsapp_number = NULL,
            instagram_link = NULL,
            updated_at = NOW()
      WHERE user_id = $1`,
    userId,
  );

  return res.json({
    success: true,
    message: "Hotel data reset successfully",
    deletedData: {
      foodItems: 0,
      categories: 0,
    },
  });
});

router.delete("/delete-account", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const confirmationCode = req.body?.confirmationCode;
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";

  if (confirmationCode !== "PERMANENTLY_DELETE_MY_ACCOUNT") {
    return res.status(400).json({
      success: false,
      error:
        'Confirmation required. Please provide confirmationCode: "PERMANENTLY_DELETE_MY_ACCOUNT" in request body.',
    });
  }

  if (!email) {
    return res.status(400).json({
      success: false,
      error: "Email verification is required.",
    });
  }

  const prisma = getPrismaClient();
  const user = await prisma.users.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      subdomain: true,
    },
  });

  if (!user) {
    return res.status(404).json({ success: false, error: "User not found" });
  }

  if (user.email.toLowerCase() !== email) {
    return res.status(400).json({
      success: false,
      error: "Email verification failed. Please provide your registered email address.",
    });
  }

  await prisma.users.delete({ where: { id: userId } });

  return res.json({
    success: true,
    message: "Account permanently deleted. All your data has been removed from our system.",
    deletionSummary: {
      accountEmail: user.email,
      subdomain: user.subdomain ?? "N/A",
      deletedAt: new Date().toISOString(),
    },
    note: "You will need to register again if you want to use this platform.",
  });
});

router.get("/business-profile", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  try {
    const prisma = getPrismaClient();
    const user = await prisma.users.findUnique({
      where: { id: userId },
      select: {
        profileCompletion: true,
        updatedAt: true,
      },
    });

    const stored = user?.profileCompletion;
    const businessProfile = extractStoredBusinessProfile(stored);
    const percentage = extractStoredCompletionPercentage(stored, businessProfile);
    const fallbackLastUpdated = user?.updatedAt ?? new Date();
    const lastUpdated = extractStoredLastUpdated(stored, fallbackLastUpdated);

    return res.json({
      success: true,
      business_profile: businessProfile,
      profile_completion: {
        percentage,
        last_updated: lastUpdated,
      },
    });
  } catch {
    return res.status(500).json({ success: false, error: "Failed to get business profile" });
  }
});

router.put("/business-profile", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const input = req.body?.businessProfile ?? req.body?.business_profile;
  if (!isPlainRecord(input)) {
    return res.status(400).json({ success: false, error: "Business profile data is required" });
  }

  try {
    const completionScore = calculateProfileCompletion(input);
    const now = new Date();
    const storedBusinessProfile = JSON.parse(JSON.stringify(input));

    const prisma = getPrismaClient();
    await prisma.users.update({
      where: { id: userId },
      data: {
        profileCompletion: {
          businessProfile: storedBusinessProfile,
          percentage: completionScore,
          lastUpdated: now.toISOString(),
        } as any,
        updatedAt: now,
      },
    });

    return res.json({
      success: true,
      message: "Business profile updated successfully",
      profile_completion: {
        percentage: completionScore,
        last_updated: now,
      },
    });
  } catch {
    return res.status(500).json({ success: false, error: "Failed to update business profile" });
  }
});

export default router;
