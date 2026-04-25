import jwt, { type JwtPayload } from "jsonwebtoken";
import config from "../config/config";

export interface AccessTokenPayload extends JwtPayload {
  userId: string;
  email: string;
  subdomain?: string | null;
  role?: string | null;
  restaurantId?: string | null;
  capabilities?: string[];
  type: "access";
}

export interface RefreshTokenPayload extends JwtPayload {
  userId: string;
  email: string;
  type: "refresh";
}

export interface AccessTokenVerificationResult {
  payload: AccessTokenPayload | null;
  expired: boolean;
  error?: string;
}

export function signAccessToken(payload: Omit<AccessTokenPayload, "type">): string {
  return jwt.sign({ ...payload, type: "access" }, config.jwtSecret, {
    expiresIn: "7d",
    issuer: "restronearme",
    audience: "restronearme-api",
  });
}

export function signRefreshToken(payload: Omit<RefreshTokenPayload, "type">): string {
  return jwt.sign({ ...payload, type: "refresh" }, config.jwtSecret, {
    expiresIn: "30d",
    issuer: "restronearme",
    audience: "restronearme-api",
  });
}

export function verifyRefreshToken(token: string): RefreshTokenPayload | null {
  try {
    const decoded = jwt.verify(token, config.jwtSecret, {
      issuer: "restronearme",
      audience: "restronearme-api",
    }) as RefreshTokenPayload;
    if (decoded.type !== "refresh") {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  return authHeader.slice(7).trim();
}

export function verifyAccessToken(token: string): AccessTokenPayload | null {
  try {
    const decoded = jwt.verify(token, config.jwtSecret, {
      issuer: "restronearme",
      audience: "restronearme-api",
    }) as AccessTokenPayload;
    if (decoded.type !== "access") {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

export function verifyAccessTokenDetailed(token: string): AccessTokenVerificationResult {
  try {
    const decoded = jwt.verify(token, config.jwtSecret, {
      issuer: "restronearme",
      audience: "restronearme-api",
    }) as AccessTokenPayload;

    if (decoded.type !== "access") {
      return {
        payload: null,
        expired: false,
        error: "Invalid token type",
      };
    }

    return {
      payload: decoded,
      expired: false,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const expired =
      error instanceof jwt.TokenExpiredError || message.toLowerCase().includes("expired");

    return {
      payload: null,
      expired,
      error: message,
    };
  }
}
