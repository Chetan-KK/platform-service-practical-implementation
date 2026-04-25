import { Router, type Response } from "express";

import { getPrismaClient } from "../lib";
import { authenticate, type AuthenticatedRequest } from "../middleware/auth";

const router = Router();

type FieldConfig = {
  path: string;
  bodyKey: string;
  dbField: string;
  defaultValue: unknown;
};

const FIELD_CONFIG: FieldConfig[] = [
  { path: "hotel-name", bodyKey: "hotel_name", dbField: "hotel_name", defaultValue: "" },
  { path: "business-type", bodyKey: "business_type", dbField: "business_type", defaultValue: null },
  { path: "cuisine-types", bodyKey: "cuisine_types", dbField: "cuisine_types", defaultValue: [] },
  { path: "price-range", bodyKey: "price_range", dbField: "price_range", defaultValue: null },
  { path: "business-size", bodyKey: "business_size", dbField: "business_size", defaultValue: null },
  { path: "about-us", bodyKey: "about_us", dbField: "about_us", defaultValue: "" },
  { path: "googlemaplink", bodyKey: "googlemaplink", dbField: "googlemaplink", defaultValue: "" },
];

function getUserId(req: AuthenticatedRequest): string | null {
  return req.user?.userId ?? null;
}

function toOptionalNumber(value: unknown): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (typeof value === "object" && value !== null && "toNumber" in value) {
    const candidate = value as { toNumber?: () => number };
    if (typeof candidate.toNumber === "function") {
      const parsed = candidate.toNumber();
      return Number.isFinite(parsed) ? parsed : null;
    }
  }

  return null;
}

function toProfileResponse(profile: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!profile) {
    return null;
  }

  return {
    id: profile.id,
    hotel_name: profile.hotel_name,
    address: profile.address,
    about_us: profile.about_us,
    googlemaplink: profile.googlemaplink,
    business_type: profile.business_type,
    cuisine_types: profile.cuisine_types,
    price_range: profile.price_range,
    business_size: profile.business_size,
    use_cgst: Boolean(profile.use_cgst),
    cgst: toOptionalNumber(profile.cgst),
    use_sgst: Boolean(profile.use_sgst),
    sgst: toOptionalNumber(profile.sgst),
    use_ugst: Boolean(profile.use_ugst),
    ugst: toOptionalNumber(profile.ugst),
    use_fssai: Boolean(profile.use_fssai),
    fssai_number: typeof profile.fssai_number === "string" ? profile.fssai_number : null,
    use_gstin: Boolean(profile.use_gstin),
    gstin: typeof profile.gstin === "string" ? profile.gstin : null,
    created_at: profile.created_at,
    updated_at: profile.updated_at,
  };
}

router.get("/", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const profile = await prisma.user_profiles.findUnique({
    where: { user_id: userId },
  });

  if (!profile) {
    return res.json({
      profile: null,
      message: "Profile not created yet. Use POST /v1/core/user-profiles to create one.",
    });
  }

  return res.json({ profile: toProfileResponse(profile as unknown as Record<string, unknown>) });
});

router.post("/", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const now = new Date();

  const data: Record<string, unknown> = {
    hotel_name:
      typeof req.body?.hotel_name === "string"
        ? req.body.hotel_name.trim()
        : typeof req.body?.hotelName === "string"
          ? req.body.hotelName.trim()
          : null,
    address: typeof req.body?.address === "string" ? req.body.address.trim() : null,
    about_us:
      typeof req.body?.about_us === "string"
        ? req.body.about_us.trim()
        : typeof req.body?.aboutUs === "string"
          ? req.body.aboutUs.trim()
          : null,
    googlemaplink: typeof req.body?.googlemaplink === "string" ? req.body.googlemaplink.trim() : null,
    business_type:
      typeof req.body?.business_type === "string"
        ? req.body.business_type
        : typeof req.body?.businessType === "string"
          ? req.body.businessType
          : null,
    cuisine_types: Array.isArray(req.body?.cuisine_types)
      ? req.body.cuisine_types
      : Array.isArray(req.body?.cuisineTypes)
        ? req.body.cuisineTypes
        : [],
    price_range:
      typeof req.body?.price_range === "string"
        ? req.body.price_range
        : typeof req.body?.priceRange === "string"
          ? req.body.priceRange
          : null,
    business_size:
      typeof req.body?.business_size === "string"
        ? req.body.business_size
        : typeof req.body?.businessSize === "string"
          ? req.body.businessSize
          : null,
    updated_at: now,
  };

  const created = await prisma.user_profiles.upsert({
    where: { user_id: userId },
    update: data as never,
    create: {
      id: userId,
      user_id: userId,
      cuisine_types: [],
      updated_at: now,
      ...(data as Record<string, unknown>),
    } as never,
  });

  return res.status(201).json({
    success: true,
    message: "Profile created successfully",
    profile: toProfileResponse(created as unknown as Record<string, unknown>),
  });
});

router.put("/", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const now = new Date();
  const updateData: Record<string, unknown> = { updated_at: now };

  if (req.body?.hotel_name !== undefined) {
    updateData.hotel_name = typeof req.body.hotel_name === "string" ? req.body.hotel_name.trim() : null;
  }
  if (req.body?.address !== undefined) {
    updateData.address = typeof req.body.address === "string" ? req.body.address.trim() : null;
  }
  if (req.body?.about_us !== undefined) {
    updateData.about_us = typeof req.body.about_us === "string" ? req.body.about_us.trim() : null;
  }
  if (req.body?.googlemaplink !== undefined) {
    updateData.googlemaplink = typeof req.body.googlemaplink === "string" ? req.body.googlemaplink.trim() : null;
  }
  if (req.body?.business_type !== undefined) {
    updateData.business_type = req.body.business_type;
  }
  if (req.body?.cuisine_types !== undefined) {
    updateData.cuisine_types = Array.isArray(req.body.cuisine_types) ? req.body.cuisine_types : [];
  }
  if (req.body?.price_range !== undefined) {
    updateData.price_range = req.body.price_range;
  }
  if (req.body?.business_size !== undefined) {
    updateData.business_size = req.body.business_size;
  }

  const updated = await prisma.user_profiles.upsert({
    where: { user_id: userId },
    update: updateData as never,
    create: {
      id: userId,
      user_id: userId,
      cuisine_types: [],
      updated_at: now,
      ...(updateData as Record<string, unknown>),
    } as never,
  });

  return res.json({
    success: true,
    message: "Profile updated successfully",
    profile: toProfileResponse(updated as unknown as Record<string, unknown>),
  });
});

router.delete("/", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  await prisma.user_profiles.upsert({
    where: { user_id: userId },
    update: {
      hotel_name: null,
      address: null,
      about_us: null,
      googlemaplink: null,
      business_type: null,
      cuisine_types: [],
      price_range: null,
      business_size: null,
      updated_at: new Date(),
    } as never,
    create: {
      id: userId,
      user_id: userId,
      hotel_name: null,
      address: null,
      about_us: null,
      googlemaplink: null,
      business_type: null,
      cuisine_types: [],
      price_range: null,
      business_size: null,
      updated_at: new Date(),
    } as never,
  });

  return res.json({ success: true, message: "Profile deleted successfully" });
});

for (const field of FIELD_CONFIG) {
  router.get(`/${field.path}`, authenticate, async (req: AuthenticatedRequest, res: Response) => {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: "Authentication required" });
    }

    const prisma = getPrismaClient();
    const profile = await prisma.user_profiles.findUnique({
      where: { user_id: userId },
      select: {
        [field.dbField]: true,
      } as never,
    });

    const value = profile ? (profile as Record<string, unknown>)[field.dbField] : field.defaultValue;
    return res.json({ [field.bodyKey]: value ?? field.defaultValue });
  });

  router.patch(`/${field.path}`, authenticate, async (req: AuthenticatedRequest, res: Response) => {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: "Authentication required" });
    }

    if (!(field.bodyKey in (req.body as Record<string, unknown>))) {
      return res.status(400).json({ success: false, error: `${field.bodyKey} is required` });
    }

    let value = (req.body as Record<string, unknown>)[field.bodyKey];
    if (typeof value === "string") {
      value = value.trim();
    }

    const prisma = getPrismaClient();
    await prisma.user_profiles.upsert({
      where: { user_id: userId },
      update: {
        [field.dbField]: value,
        updated_at: new Date(),
      } as never,
      create: {
        id: userId,
        user_id: userId,
        cuisine_types: [],
        [field.dbField]: value,
        updated_at: new Date(),
      } as never,
    });

    return res.json({
      success: true,
      message: `${field.path.replace(/-/g, " ")} updated`,
      [field.dbField]: value,
    });
  });

  router.delete(`/${field.path}`, authenticate, async (req: AuthenticatedRequest, res: Response) => {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ success: false, error: "Authentication required" });
    }

    const prisma = getPrismaClient();
    await prisma.user_profiles.upsert({
      where: { user_id: userId },
      update: {
        [field.dbField]: field.defaultValue,
        updated_at: new Date(),
      } as never,
      create: {
        id: userId,
        user_id: userId,
        cuisine_types: [],
        [field.dbField]: field.defaultValue,
        updated_at: new Date(),
      } as never,
    });

    return res.json({
      success: true,
      message: `${field.path.replace(/-/g, " ")} cleared`,
    });
  });
}

router.get("/tax-rates", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const profile = await prisma.user_profiles.findUnique({
    where: { user_id: userId },
    select: {
      use_cgst: true,
      cgst: true,
      use_sgst: true,
      sgst: true,
      use_ugst: true,
      ugst: true,
    },
  });

  if (!profile) {
    return res.status(404).json({ error: "Profile not found" });
  }

  return res.json({
    use_cgst: Boolean(profile.use_cgst),
    cgst: toOptionalNumber(profile.cgst),
    use_sgst: Boolean(profile.use_sgst),
    sgst: toOptionalNumber(profile.sgst),
    use_ugst: Boolean(profile.use_ugst),
    ugst: toOptionalNumber(profile.ugst),
  });
});

router.patch("/tax-rates", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const body = req.body as Record<string, unknown>;
  const useCgst = body.useCgst ?? body.use_cgst;
  const cgst = body.cgst;
  const useSgst = body.useSgst ?? body.use_sgst;
  const sgst = body.sgst;
  const useUgst = body.useUgst ?? body.use_ugst;
  const ugst = body.ugst;

  const hasAny = [useCgst, cgst, useSgst, sgst, useUgst, ugst].some((value) => value !== undefined);
  if (!hasAny) {
    return res.status(400).json({
      error:
        "At least one field (useCgst, cgst, useSgst, sgst, useUgst, ugst) must be provided",
    });
  }

  if (useCgst !== undefined && typeof useCgst !== "boolean") {
    return res.status(400).json({ error: "useCgst must be a boolean" });
  }
  if (
    cgst !== undefined &&
    cgst !== null &&
    (typeof cgst !== "number" || !Number.isFinite(cgst) || cgst < 0 || cgst > 100)
  ) {
    return res.status(400).json({ error: "CGST must be a number between 0 and 100 or null" });
  }
  if (useSgst !== undefined && typeof useSgst !== "boolean") {
    return res.status(400).json({ error: "useSgst must be a boolean" });
  }
  if (
    sgst !== undefined &&
    sgst !== null &&
    (typeof sgst !== "number" || !Number.isFinite(sgst) || sgst < 0 || sgst > 100)
  ) {
    return res.status(400).json({ error: "SGST must be a number between 0 and 100 or null" });
  }
  if (useUgst !== undefined && typeof useUgst !== "boolean") {
    return res.status(400).json({ error: "useUgst must be a boolean" });
  }
  if (
    ugst !== undefined &&
    ugst !== null &&
    (typeof ugst !== "number" || !Number.isFinite(ugst) || ugst < 0 || ugst > 100)
  ) {
    return res.status(400).json({ error: "UGST must be a number between 0 and 100 or null" });
  }

  const updateData: Record<string, unknown> = {
    updated_at: new Date(),
  };

  if (useCgst !== undefined) {
    updateData.use_cgst = useCgst;
  }
  if (cgst !== undefined) {
    updateData.cgst = cgst;
  }
  if (useSgst !== undefined) {
    updateData.use_sgst = useSgst;
  }
  if (sgst !== undefined) {
    updateData.sgst = sgst;
  }
  if (useUgst !== undefined) {
    updateData.use_ugst = useUgst;
  }
  if (ugst !== undefined) {
    updateData.ugst = ugst;
  }

  const prisma = getPrismaClient();
  const updated = await prisma.user_profiles.upsert({
    where: { user_id: userId },
    update: updateData as never,
    create: {
      id: userId,
      user_id: userId,
      cuisine_types: [],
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
      updated_at: new Date(),
      ...(updateData as Record<string, unknown>),
    } as never,
  });

  return res.json({
    message: "Tax rates updated successfully",
    use_cgst: Boolean(updated.use_cgst),
    cgst: toOptionalNumber(updated.cgst),
    use_sgst: Boolean(updated.use_sgst),
    sgst: toOptionalNumber(updated.sgst),
    use_ugst: Boolean(updated.use_ugst),
    ugst: toOptionalNumber(updated.ugst),
  });
});

router.get("/licenses", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const prisma = getPrismaClient();
  const profile = await prisma.user_profiles.findUnique({
    where: { user_id: userId },
    select: {
      use_fssai: true,
      fssai_number: true,
      use_gstin: true,
      gstin: true,
    },
  });

  if (!profile) {
    return res.status(404).json({ error: "Profile not found" });
  }

  return res.json({
    use_fssai: Boolean(profile.use_fssai),
    fssai_number: profile.fssai_number,
    use_gstin: Boolean(profile.use_gstin),
    gstin: profile.gstin,
  });
});

router.patch("/licenses", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = getUserId(req);
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  const body = req.body as Record<string, unknown>;
  const useFssai = body.useFssai ?? body.use_fssai;
  const fssaiNumber = body.fssaiNumber ?? body.fssai_number;
  const useGstin = body.useGstin ?? body.use_gstin;
  const gstin = body.gstin;

  const hasAny = [useFssai, fssaiNumber, useGstin, gstin].some((value) => value !== undefined);
  if (!hasAny) {
    return res.status(400).json({
      error: "At least one field (useFssai, fssaiNumber, useGstin, gstin) must be provided",
    });
  }

  if (useFssai !== undefined && typeof useFssai !== "boolean") {
    return res.status(400).json({ error: "useFssai must be a boolean" });
  }
  if (fssaiNumber !== undefined && fssaiNumber !== null && typeof fssaiNumber !== "string") {
    return res.status(400).json({ error: "FSSAI number must be a string or null" });
  }
  if (useGstin !== undefined && typeof useGstin !== "boolean") {
    return res.status(400).json({ error: "useGstin must be a boolean" });
  }
  if (gstin !== undefined && gstin !== null && typeof gstin !== "string") {
    return res.status(400).json({ error: "GSTIN must be a string or null" });
  }

  const normalizedGstin = typeof gstin === "string" ? gstin.trim().toUpperCase() : gstin;
  if (typeof normalizedGstin === "string" && normalizedGstin.length > 0 && !/^[0-9A-Z]{15}$/.test(normalizedGstin)) {
    return res.status(400).json({ error: "GSTIN must be 15 alphanumeric characters" });
  }

  const updateData: Record<string, unknown> = {
    updated_at: new Date(),
  };

  if (useFssai !== undefined) {
    updateData.use_fssai = useFssai;
  }
  if (fssaiNumber !== undefined) {
    updateData.fssai_number = typeof fssaiNumber === "string" ? fssaiNumber.trim() : fssaiNumber;
  }
  if (useGstin !== undefined) {
    updateData.use_gstin = useGstin;
  }
  if (normalizedGstin !== undefined) {
    updateData.gstin = normalizedGstin;
  }

  const prisma = getPrismaClient();
  const updated = await prisma.user_profiles.upsert({
    where: { user_id: userId },
    update: updateData as never,
    create: {
      id: userId,
      user_id: userId,
      cuisine_types: [],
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
      updated_at: new Date(),
      ...(updateData as Record<string, unknown>),
    } as never,
  });

  return res.json({
    message: "License numbers updated successfully",
    use_fssai: Boolean(updated.use_fssai),
    fssai_number: updated.fssai_number,
    use_gstin: Boolean(updated.use_gstin),
    gstin: updated.gstin,
  });
});

export default router;
