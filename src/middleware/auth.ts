import type { NextFunction, Request, Response } from "express";
import { getPrismaClient, isTransientDatabaseError, withTransientDatabaseRetry } from "../lib";
import { verifyAccessTokenDetailed } from "../utils/jwt";

export interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    user_id: string;
    userId: string;
    email: string;
    subdomain: string | null;
    role: string | null;
    restaurant_id: string | null;
    capabilities: string[];
  };
}

function normalizeCapabilities(input: unknown): string[] {
  if (Array.isArray(input)) {
    return input.filter((item): item is string => typeof item === "string");
  }

  if (input && typeof input === "object") {
    return Object.entries(input as Record<string, unknown>)
      .filter(([, value]) => value === true)
      .map(([key]) => key);
  }

  return [];
}

export async function resolveEffectiveSubdomainForUser(
  userId: string,
  role: string | null,
  subdomain: string | null,
  restaurantId: string | null,
): Promise<string | null> {
  if (role === "OWNER") {
    return subdomain;
  }

  if (!restaurantId) {
    return subdomain;
  }

  const prisma = getPrismaClient();
  const owners = (await withTransientDatabaseRetry(
    "auth.resolveEffectiveSubdomainForUser",
    () => prisma.$queryRawUnsafe("SELECT subdomain FROM users WHERE id = $1 LIMIT 1", restaurantId),
  )) as Array<{ subdomain: string | null }>;

  return owners[0]?.subdomain ?? subdomain;
}

export async function authenticate(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;

    if (!token) {
      res.status(401).json({
        success: false,
        error: "Authentication required",
        message: "No token provided",
        expired: false,
      });
      return;
    }

    const verification = verifyAccessTokenDetailed(token);
    if (!verification.payload?.userId) {
      res.status(401).json({
        success: false,
        error: "Invalid token",
        message: verification.expired ? "Token expired" : (verification.error ?? "Token validation failed"),
        expired: verification.expired,
      });
      return;
    }

    const payload = verification.payload;

    const prisma = getPrismaClient();
    const users = (await withTransientDatabaseRetry(
      "auth.authenticate.loadUser",
      () =>
        prisma.$queryRawUnsafe(
          "SELECT id, email, subdomain, role::text AS role, restaurant_id, is_active FROM users WHERE id = $1 LIMIT 1",
          payload.userId,
        ),
    )) as Array<{ id: string; email: string; subdomain: string | null; role: string | null; restaurant_id: string | null; is_active: boolean }>;

    const user = users[0];
    if (!user || !user.is_active) {
      res.status(401).json({
        success: false,
        error: "User not found or inactive",
        message: "User account no longer exists or is inactive",
        expired: false,
      });
      return;
    }

    const effectiveSubdomain = await resolveEffectiveSubdomainForUser(
      user.id,
      user.role,
      user.subdomain,
      user.restaurant_id,
    );

    req.user = {
      id: user.id,
      user_id: user.id,
      userId: user.id,
      email: user.email,
      subdomain: effectiveSubdomain,
      role: user.role,
      restaurant_id: user.restaurant_id,
      capabilities: normalizeCapabilities(payload.capabilities),
    };

    next();
  } catch (error) {
    const transient = isTransientDatabaseError(error);
    res.status(transient ? 503 : 500).json({
      success: false,
      error: transient ? "Authentication service unavailable" : "Authentication failed",
      message: error instanceof Error ? error.message : "Authentication failed",
      expired: false,
    });
  }
}
