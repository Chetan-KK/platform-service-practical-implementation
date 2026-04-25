import dotenv from "dotenv";

dotenv.config();

const config = {
  env: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 3010),
  jwtSecret: process.env.JWT_SECRET ?? "change-me-core-secret",
  otpExpiryMinutes: Number(process.env.OTP_EXPIRY_MINUTES ?? 10),
  databaseUrl: process.env.DATABASE_URL,
};

export default config;
