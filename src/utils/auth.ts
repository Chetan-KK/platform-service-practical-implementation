import crypto from "crypto";

export function sanitizeEmail(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  return raw.trim().toLowerCase();
}

export function validatePasswordStrength(password: unknown): { valid: boolean; message?: string } {
  if (typeof password !== "string" || password.length < 8) {
    return { valid: false, message: "Password must be at least 8 characters long" };
  }
  return { valid: true };
}

export function validatePhoneNumber(phone: unknown): { valid: boolean; sanitized?: string; message?: string } {
  if (typeof phone !== "string") {
    return { valid: false, message: "Phone number is required" };
  }
  const sanitized = phone.replace(/[^0-9]/g, "");
  if (sanitized.length < 10 || sanitized.length > 15) {
    return { valid: false, message: "Invalid phone number" };
  }
  return { valid: true, sanitized };
}

export function validateOtp(rawOtp: unknown): { valid: boolean; sanitized?: string; message?: string } {
  if (typeof rawOtp !== "string") {
    return { valid: false, message: "OTP is required" };
  }
  const otp = rawOtp.trim();
  if (!/^\d{6}$/.test(otp)) {
    return { valid: false, message: "OTP must be a 6-digit number" };
  }
  return { valid: true, sanitized: otp };
}

export function generateOtp(): string {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

export function generateTemporaryPassword(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function normalizeSubdomain(raw: string): string {
  return raw.trim().toLowerCase().replace(/[^a-z0-9-]/g, "");
}

export function isSubdomainFormatValid(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/.test(value);
}
