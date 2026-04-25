import bcrypt from "bcryptjs";
import { randomUUID } from "crypto";
import { Router, type Request, type Response } from "express";
import jwt from "jsonwebtoken";
import config from "../config/config";
import { getPrismaClient, withTransientDatabaseRetry } from "../lib";
import { sendOtpEmail } from "../services/email.service";
import {
  generateOtp,
  generateTemporaryPassword,
  sanitizeEmail,
  validateOtp,
  validatePasswordStrength,
  validatePhoneNumber,
} from "../utils/auth";
import { authenticate, resolveEffectiveSubdomainForUser, type AuthenticatedRequest } from "../middleware/auth";
import {
  extractBearerToken,
  signAccessToken,
  signRefreshToken,
  verifyAccessToken,
  verifyRefreshToken,
} from "../utils/jwt";

const router = Router();

async function queryRawWithRetry<T>(operationName: string, query: string, ...params: unknown[]): Promise<T> {
  const prisma = getPrismaClient();
  return (await withTransientDatabaseRetry(operationName, () => prisma.$queryRawUnsafe(query, ...params))) as T;
}

async function executeRawWithRetry(operationName: string, query: string, ...params: unknown[]): Promise<number> {
  const prisma = getPrismaClient();
  return withTransientDatabaseRetry(operationName, () => prisma.$executeRawUnsafe(query, ...params));
}

function defaultCapabilitiesForRole(role: string | null): string[] {
  switch (role) {
    case "OWNER":
      return ["core.access", "catalog.read", "catalog.manage", "billing.access", "captain.access"];
    case "CAPTAIN":
      return ["core.access", "catalog.read", "billing.access", "captain.access"];
    default:
      return ["core.access"];
  }
}

function parseRequestedCapabilities(input: unknown): string[] | null {
  if (!Array.isArray(input)) {
    return null;
  }
  const caps = input.filter((value): value is string => typeof value === "string" && value.length > 0);
  return caps.length > 0 ? caps : null;
}

function resolveRefreshTokenFromRequest(req: Request): string | null {
  const fromHeader = extractBearerToken(req.headers.authorization);
  if (fromHeader) {
    return fromHeader;
  }

  const bodyToken = (req.body as Record<string, unknown>)?.refreshToken;
  if (typeof bodyToken === "string" && bodyToken.trim().length > 0) {
    return bodyToken.trim();
  }

  return null;
}

router.post("/register/request-otp", async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, password, confirmPassword, phoneNumber } = req.body as Record<string, unknown>;

    const email = sanitizeEmail(rawEmail);
    if (!email) {
      return res.status(400).json({ error: "Please provide a valid email address" });
    }

    if (password !== confirmPassword) {
      return res.status(400).json({ error: "Passwords do not match" });
    }

    const passwordValidation = validatePasswordStrength(password);
    if (!passwordValidation.valid) {
      return res.status(400).json({ error: passwordValidation.message });
    }

    const phoneValidation = validatePhoneNumber(phoneNumber);
    if (!phoneValidation.valid) {
      return res.status(400).json({ error: phoneValidation.message });
    }

    const existing = (await queryRawWithRetry<Array<{ id: string; isEmailVerified: boolean }>>(
      "auth.register.requestOtp.selectExistingUser",
      "SELECT id, \"isEmailVerified\" FROM users WHERE email = $1 LIMIT 1",
      email,
    ));

    const user = existing[0];
    if (user?.isEmailVerified) {
      return res.status(400).json({ error: "User with this email already exists" });
    }

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + config.otpExpiryMinutes * 60_000);
    const tempRegistrationData = JSON.stringify({
      password,
      phoneNumber: phoneValidation.sanitized,
    });

    const userId = user?.id ?? randomUUID();
    if (user) {
      await executeRawWithRetry(
        "auth.register.requestOtp.updateTempRegistration",
        'UPDATE users SET "tempRegistrationData" = $1::jsonb, "updatedAt" = NOW() WHERE id = $2',
        tempRegistrationData,
        userId,
      );
      await executeRawWithRetry(
        "auth.register.requestOtp.clearRegistrationOtps",
        "DELETE FROM otp_records WHERE user_id = $1 AND type = 'REGISTRATION'",
        userId,
      );
    } else {
      const tempPasswordHash = await bcrypt.hash(generateTemporaryPassword(), 10);
      await executeRawWithRetry(
        "auth.register.requestOtp.insertPendingUser",
        'INSERT INTO users (id, email, password, "isEmailVerified", "updatedAt", is_active, role, "tempRegistrationData") VALUES ($1, $2, $3, false, NOW(), true, $4::"StaffRole", $5::jsonb)',
        userId,
        email,
        tempPasswordHash,
        "OWNER",
        tempRegistrationData,
      );
    }

    await executeRawWithRetry(
      "auth.register.requestOtp.insertOtp",
      "INSERT INTO otp_records (id, type, otp, expires_at, verified, updated_at, user_id) VALUES ($1, 'REGISTRATION', $2, $3, false, NOW(), $4)",
      randomUUID(),
      otp,
      expiresAt,
      userId,
    );

    await sendOtpEmail(email, otp, "registration");

    return res.json({
      message: "Verification OTP sent to your email",
      email,
      expiresIn: `${config.otpExpiryMinutes} minutes`,
    });
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : "Failed to request registration OTP" });
  }
});

router.post("/register/verify-otp", async (req: Request, res: Response) => {
  try {
    const { email: rawEmail, otp: rawOtp } = req.body as Record<string, unknown>;
    const email = sanitizeEmail(rawEmail);
    const otpValidation = validateOtp(rawOtp);

    if (!email) {
      return res.status(400).json({ error: "Please provide a valid email address" });
    }
    if (!otpValidation.valid || !otpValidation.sanitized) {
      return res.status(400).json({ error: otpValidation.message });
    }

    const users = await queryRawWithRetry<Array<{ id: string; email: string; subdomain: string | null; role: string | null; tempRegistrationData: unknown }>>(
      "auth.register.verifyOtp.selectPendingUser",
      'SELECT id, email, subdomain, role::text AS role, "tempRegistrationData" FROM users WHERE email = $1 LIMIT 1',
      email,
    );
    const user = users[0];

    if (!user) {
      return res.status(404).json({ error: "Registration not found. Please request OTP again." });
    }

    const otpRows = await queryRawWithRetry<Array<{ id: string }>>(
      "auth.register.verifyOtp.selectOtp",
      "SELECT id FROM otp_records WHERE user_id = $1 AND type = 'REGISTRATION' AND otp = $2 AND verified = false AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1",
      user.id,
      otpValidation.sanitized,
    );
    if (!otpRows[0]) {
      return res.status(401).json({ error: "Invalid or expired OTP" });
    }

    const temp = user.tempRegistrationData as { password?: string; phoneNumber?: string } | null;
    if (!temp?.password) {
      return res.status(400).json({ error: "Registration data not found. Please start again." });
    }

    const passwordHash = await bcrypt.hash(temp.password, 10);

    await executeRawWithRetry(
      "auth.register.verifyOtp.activateUser",
      'UPDATE users SET password = $1, "isEmailVerified" = true, "tempRegistrationData" = NULL, "updatedAt" = NOW() WHERE id = $2',
      passwordHash,
      user.id,
    );

    if (temp.phoneNumber) {
      await executeRawWithRetry(
        "auth.register.verifyOtp.upsertContact",
        "INSERT INTO user_contacts (id, user_id, phone_number, updated_at) VALUES ($1, $2, $3, NOW()) ON CONFLICT (user_id) DO UPDATE SET phone_number = EXCLUDED.phone_number, updated_at = NOW()",
        randomUUID(),
        user.id,
        temp.phoneNumber,
      );
    }

    await executeRawWithRetry(
      "auth.register.verifyOtp.clearOtps",
      "DELETE FROM otp_records WHERE user_id = $1 AND type = 'REGISTRATION'",
      user.id,
    );

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      subdomain: user.subdomain,
      role: user.role,
      capabilities: defaultCapabilitiesForRole(user.role),
    });

    return res.status(201).json({
      message: "Registration successful! Email verified.",
      token,
      user: {
        id: user.id,
        email: user.email,
        subdomain: user.subdomain,
      },
    });
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : "Failed to verify registration OTP" });
  }
});

router.post("/login/request-otp", async (req: Request, res: Response) => {
  try {
    const email = sanitizeEmail((req.body as Record<string, unknown>).email);
    if (!email) {
      return res.status(400).json({ success: false, error: "Email is required" });
    }

    const users = await queryRawWithRetry<Array<{ id: string; email: string; is_active: boolean }>>(
      "auth.login.requestOtp.selectUser",
      'SELECT id, email, is_active FROM users WHERE email = $1 AND "isEmailVerified" = true LIMIT 1',
      email,
    );
    const user = users[0];

    if (!user || !user.is_active) {
      return res.status(400).json({ success: false, error: "Invalid email or account not verified" });
    }

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + config.otpExpiryMinutes * 60_000);
    await executeRawWithRetry(
      "auth.login.requestOtp.clearLoginOtps",
      "DELETE FROM otp_records WHERE user_id = $1 AND type = 'LOGIN'",
      user.id,
    );
    await executeRawWithRetry(
      "auth.login.requestOtp.insertOtp",
      "INSERT INTO otp_records (id, type, otp, expires_at, verified, updated_at, user_id) VALUES ($1, 'LOGIN', $2, $3, false, NOW(), $4)",
      randomUUID(),
      otp,
      expiresAt,
      user.id,
    );

    await sendOtpEmail(user.email, otp, "login");

    return res.json({ success: true, message: "OTP sent to your email", userId: user.id });
  } catch (error) {
    return res.status(500).json({ success: false, error: error instanceof Error ? error.message : "Failed to send login OTP" });
  }
});

router.post("/login/verify-otp", async (req: Request, res: Response) => {
  try {
    const { userId, otp: rawOtp, requestedCapabilities } = req.body as Record<string, unknown>;
    const otpValidation = validateOtp(rawOtp);
    if (typeof userId !== "string") {
      return res.status(400).json({ success: false, error: "User ID is required" });
    }
    if (!otpValidation.valid || !otpValidation.sanitized) {
      return res.status(400).json({ success: false, error: otpValidation.message });
    }

    const otpRows = await queryRawWithRetry<Array<{ id: string }>>(
      "auth.login.verifyOtp.selectOtp",
      "SELECT id FROM otp_records WHERE user_id = $1 AND type = 'LOGIN' AND otp = $2 AND verified = false AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1",
      userId,
      otpValidation.sanitized,
    );

    if (!otpRows[0]) {
      return res.status(401).json({ success: false, error: "Invalid or expired OTP" });
    }

    const users = await queryRawWithRetry<Array<{ id: string; email: string; subdomain: string | null; role: string | null }>>(
      "auth.login.verifyOtp.selectUser",
      "SELECT id, email, subdomain, role::text AS role FROM users WHERE id = $1 LIMIT 1",
      userId,
    );
    const user = users[0];
    if (!user) {
      return res.status(404).json({ success: false, error: "User not found" });
    }

    await executeRawWithRetry(
      "auth.login.verifyOtp.clearOtps",
      "DELETE FROM otp_records WHERE user_id = $1 AND type = 'LOGIN'",
      userId,
    );
    await executeRawWithRetry(
      "auth.login.verifyOtp.updateLastLogin",
      'UPDATE users SET "lastLogin" = NOW(), "updatedAt" = NOW() WHERE id = $1',
      userId,
    );

    let capabilities = defaultCapabilitiesForRole(user.role);
    if (config.env !== "production") {
      const parsed = parseRequestedCapabilities(requestedCapabilities);
      if (parsed) {
        capabilities = parsed;
      }
    }

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      subdomain: user.subdomain,
      role: user.role,
      capabilities,
    });

    return res.json({
      success: true,
      message: "Login successful",
      token,
      user: {
        id: user.id,
        email: user.email,
        subdomain: user.subdomain,
        capabilities,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error instanceof Error ? error.message : "Failed to verify login OTP" });
  }
});

router.post("/login", async (req: Request, res: Response) => {
  try {
    const email = sanitizeEmail((req.body as Record<string, unknown>).email);
    const password = (req.body as Record<string, unknown>).password;

    if (!email || typeof password !== "string" || password.length === 0) {
      return res.status(400).json({ success: false, error: "Email and password are required" });
    }

    const users = await queryRawWithRetry<Array<{
      id: string;
      email: string;
      password: string | null;
      subdomain: string | null;
      role: string | null;
      restaurant_id: string | null;
      is_active: boolean;
      is_email_verified: boolean;
    }>>(
      "auth.login.password.selectUser",
      'SELECT id, email, password, subdomain, role::text AS role, restaurant_id, is_active, "isEmailVerified" AS is_email_verified FROM users WHERE email = $1 LIMIT 1',
      email,
    );

    const user = users[0];
    if (!user || !user.is_active || !user.is_email_verified || !user.password) {
      return res.status(401).json({ success: false, error: "Invalid email or password" });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: "Invalid email or password" });
    }

    await executeRawWithRetry(
      "auth.login.password.updateLastLogin",
      'UPDATE users SET "lastLogin" = NOW(), "updatedAt" = NOW() WHERE id = $1',
      user.id,
    );

    const effectiveSubdomain = await resolveEffectiveSubdomainForUser(
      user.id,
      user.role,
      user.subdomain,
      user.restaurant_id,
    );
    const capabilities = defaultCapabilitiesForRole(user.role);

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      subdomain: effectiveSubdomain,
      role: user.role,
      restaurantId: user.restaurant_id,
      capabilities,
    });

    return res.json({
      success: true,
      message: "Login successful",
      token,
      user: {
        id: user.id,
        email: user.email,
        subdomain: effectiveSubdomain,
        capabilities,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Failed to login",
    });
  }
});

router.post("/forgot-password/request", async (req: Request, res: Response) => {
  try {
    const email = sanitizeEmail((req.body as Record<string, unknown>).email);
    if (!email) {
      return res.status(400).json({ success: false, error: "Email is required" });
    }

    const users = await queryRawWithRetry<Array<{ id: string; email: string; is_active: boolean }>>(
      "auth.passwordReset.request.selectUser",
      'SELECT id, email, is_active FROM users WHERE email = $1 AND "isEmailVerified" = true LIMIT 1',
      email,
    );

    const user = users[0];
    if (!user || !user.is_active) {
      return res.json({
        success: true,
        message: "If an account exists with this email, you will receive a password reset OTP",
      });
    }

    const otp = generateOtp();
    const expiresAt = new Date(Date.now() + config.otpExpiryMinutes * 60_000);

    await executeRawWithRetry(
      "auth.passwordReset.request.clearOtps",
      "DELETE FROM otp_records WHERE user_id = $1 AND type = 'PASSWORD_RESET'",
      user.id,
    );

    await executeRawWithRetry(
      "auth.passwordReset.request.insertOtp",
      "INSERT INTO otp_records (id, type, otp, expires_at, verified, updated_at, user_id) VALUES ($1, 'PASSWORD_RESET', $2, $3, false, NOW(), $4)",
      randomUUID(),
      otp,
      expiresAt,
      user.id,
    );

    await sendOtpEmail(user.email, otp, "password_reset");

    return res.json({
      success: true,
      message: "If an account exists with this email, you will receive a password reset OTP",
      userId: user.id,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Failed to request password reset",
    });
  }
});

router.post("/forgot-password/verify-otp", async (req: Request, res: Response) => {
  try {
    const { userId, email: rawEmail, otp: rawOtp } = req.body as Record<string, unknown>;

    const otpValidation = validateOtp(rawOtp);
    if (!otpValidation.valid || !otpValidation.sanitized) {
      return res.status(400).json({ success: false, error: otpValidation.message });
    }

    let resolvedUserId: string | null = null;

    if (typeof userId === "string" && userId.trim().length > 0) {
      resolvedUserId = userId;
    } else {
      const email = sanitizeEmail(rawEmail);
      if (!email) {
        return res.status(400).json({ success: false, error: "User ID or email is required" });
      }

      const users = await queryRawWithRetry<Array<{ id: string }>>(
        "auth.passwordReset.verifyOtp.selectUserByEmail",
        'SELECT id FROM users WHERE email = $1 AND "isEmailVerified" = true LIMIT 1',
        email,
      );

      resolvedUserId = users[0]?.id ?? null;
    }

    if (!resolvedUserId) {
      return res.status(400).json({ success: false, error: "User not found" });
    }

    const otpRows = await queryRawWithRetry<Array<{ id: string }>>(
      "auth.passwordReset.verifyOtp.selectOtp",
      "SELECT id FROM otp_records WHERE user_id = $1 AND type = 'PASSWORD_RESET' AND otp = $2 AND verified = false AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1",
      resolvedUserId,
      otpValidation.sanitized,
    );

    const record = otpRows[0];
    if (!record) {
      return res.status(400).json({ success: false, error: "Invalid or expired OTP" });
    }

    await executeRawWithRetry(
      "auth.passwordReset.verifyOtp.markVerified",
      "UPDATE otp_records SET verified = true, updated_at = NOW() WHERE id = $1",
      record.id,
    );

    const resetToken = jwt.sign(
      {
        userId: resolvedUserId,
        purpose: "password_reset",
      },
      config.jwtSecret,
      {
        expiresIn: "15m",
        issuer: "restronearme",
        audience: "restronearme-api",
      },
    );

    return res.json({
      success: true,
      message: "OTP verified successfully. You can now reset your password.",
      resetToken,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Failed to verify reset OTP",
    });
  }
});

router.post("/forgot-password/reset", async (req: Request, res: Response) => {
  try {
    const { resetToken, newPassword } = req.body as Record<string, unknown>;

    if (typeof resetToken !== "string" || typeof newPassword !== "string") {
      return res.status(400).json({ success: false, error: "Reset token and new password are required" });
    }

    const passwordValidation = validatePasswordStrength(newPassword);
    if (!passwordValidation.valid) {
      return res.status(400).json({ success: false, error: passwordValidation.message });
    }

    const decoded = jwt.verify(resetToken, config.jwtSecret, {
      issuer: "restronearme",
      audience: "restronearme-api",
    }) as jwt.JwtPayload;

    if (decoded.purpose !== "password_reset" || typeof decoded.userId !== "string") {
      return res.status(401).json({ success: false, error: "Invalid reset token" });
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);

    await executeRawWithRetry(
      "auth.passwordReset.reset.updatePassword",
      'UPDATE users SET password = $1, "updatedAt" = NOW() WHERE id = $2',
      passwordHash,
      decoded.userId,
    );

    await executeRawWithRetry(
      "auth.passwordReset.reset.clearOtps",
      "DELETE FROM otp_records WHERE user_id = $1 AND type = 'PASSWORD_RESET'",
      decoded.userId,
    );

    return res.json({
      success: true,
      message: "Password reset successful. You can now login with your new password.",
    });
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: error instanceof Error ? error.message : "Invalid or expired reset token",
    });
  }
});

router.post("/verify", async (req: Request, res: Response) => {
  const tokenFromHeader = extractBearerToken(req.headers.authorization);
  const token = tokenFromHeader ?? (typeof req.body?.token === "string" ? req.body.token : null);
  if (!token) {
    return res.status(400).json({ success: false, error: "Token is required" });
  }

  const decoded = verifyAccessToken(token);
  if (!decoded) {
    return res.status(401).json({ success: false, error: "Invalid token" });
  }

  return res.json({
    success: true,
    valid: true,
    user: {
      userId: decoded.userId,
      email: decoded.email,
      subdomain: decoded.subdomain ?? null,
      role: decoded.role ?? null,
      capabilities: decoded.capabilities ?? [],
    },
  });
});

router.get("/verify", authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user?.userId;
  if (!userId) {
    return res.status(401).json({ success: false, error: "Authentication required" });
  }

  try {
    const users = await queryRawWithRetry<Array<{
      id: string;
      email: string;
      role: string | null;
      subdomain: string | null;
      is_email_verified: boolean;
    }>>(
      "auth.verify.getCurrentUser",
      'SELECT id, email, role::text AS role, subdomain, "isEmailVerified" AS is_email_verified FROM users WHERE id = $1 LIMIT 1',
      userId,
    );

    const user = users[0];
    if (!user) {
      return res.status(404).json({ success: false, error: "User not found" });
    }

    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        subdomain: user.subdomain,
        subdomainName: user.subdomain,
        isEmailVerified: user.is_email_verified,
        capabilities: defaultCapabilitiesForRole(user.role),
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error instanceof Error ? error.message : "Failed to verify token",
    });
  }
});

router.post("/refresh", async (req: Request, res: Response) => {
  try {
    const refreshToken = resolveRefreshTokenFromRequest(req);
    if (!refreshToken) {
      return res.status(401).json({
        success: false,
        error: "Token required",
        message: "No refresh token provided",
      });
    }

    const decoded = verifyRefreshToken(refreshToken);
    if (!decoded?.userId) {
      return res.status(401).json({
        success: false,
        error: "Invalid refresh token",
        message: "Refresh token is invalid or expired",
      });
    }

    const users = await queryRawWithRetry<Array<{
      id: string;
      email: string;
      role: string | null;
      subdomain: string | null;
      restaurant_id: string | null;
      is_active: boolean;
    }>>(
      "auth.refresh.selectUser",
      "SELECT id, email, role::text AS role, subdomain, restaurant_id, is_active FROM users WHERE id = $1 LIMIT 1",
      decoded.userId,
    );

    const user = users[0];
    if (!user || !user.is_active) {
      return res.status(401).json({
        success: false,
        error: "User not found",
        message: "User account no longer exists",
      });
    }

    const effectiveSubdomain = await resolveEffectiveSubdomainForUser(
      user.id,
      user.role,
      user.subdomain,
      user.restaurant_id,
    );

    const capabilities = defaultCapabilitiesForRole(user.role);

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      subdomain: effectiveSubdomain,
      restaurantId: user.restaurant_id,
      capabilities,
    });

    return res.json({
      success: true,
      token,
      user: {
        id: user.id,
        email: user.email,
        subdomain: effectiveSubdomain,
        capabilities,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Token refresh failed",
      message: error instanceof Error ? error.message : "Internal server error",
    });
  }
});

router.post("/logout", authenticate, async (_req: Request, res: Response) => {
  return res.json({
    success: true,
    message: "Logged out successfully",
  });
});

router.post("/dev/login", async (req: Request, res: Response) => {
  if (config.env === "production") {
    return res.status(404).json({ success: false, error: "Not found" });
  }

  const {
    userId,
    email,
    role,
    subdomain,
    capabilities,
  } = req.body as {
    userId?: string;
    email?: string;
    role?: string;
    subdomain?: string | null;
    capabilities?: string[];
  };

  if (!email || !role) {
    return res.status(400).json({
      success: false,
      error: "email and role are required",
    });
  }

  const resolvedUserId = userId ?? randomUUID();
  const resolvedCapabilities = Array.isArray(capabilities)
    ? capabilities
    : defaultCapabilitiesForRole(role);

  const token = signAccessToken({
    userId: resolvedUserId,
    email,
    subdomain: subdomain ?? null,
    role,
    capabilities: resolvedCapabilities,
  });

  return res.json({
    success: true,
    message: "Dev login successful",
    token,
    user: {
      id: resolvedUserId,
      email,
      role,
      subdomain: subdomain ?? null,
      capabilities: resolvedCapabilities,
    },
  });
});

export default router;
