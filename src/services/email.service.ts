import { getLogger } from "../lib";

const logger = getLogger("email-service");

export async function sendOtpEmail(email: string, otp: string, purpose: string): Promise<void> {
  logger.info("OTP generated", { email, otp, purpose });
}
