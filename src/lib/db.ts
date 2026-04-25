import { PrismaClient } from "@prisma/client";
import config from "../config/config";
import { getLogger } from "./logger";

const logger = getLogger("database");

const TRANSIENT_DATABASE_ERROR_PATTERNS = [
  "timed out fetching a new connection from the connection pool",
  "can't reach database server",
  "connection terminated unexpectedly",
  "connection reset",
  "connection refused",
  "too many connections",
  "p1001",
  "p1008",
  "p1017",
];

const DEFAULT_RETRY_ATTEMPTS = 3;
const BASE_RETRY_DELAY_MS = 150;

let prisma: PrismaClient | null = null;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isTransientDatabaseError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  return TRANSIENT_DATABASE_ERROR_PATTERNS.some((pattern) => message.includes(pattern));
}

export async function withTransientDatabaseRetry<T>(
  operationName: string,
  operation: () => Promise<T>,
  attempts = DEFAULT_RETRY_ATTEMPTS,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!isTransientDatabaseError(error) || attempt >= attempts) {
        throw error;
      }

      const retryDelayMs = BASE_RETRY_DELAY_MS * 2 ** (attempt - 1);
      logger.warn("Transient DB error, retrying operation", {
        operationName,
        attempt,
        retryDelayMs,
        error: error instanceof Error ? error.message : String(error),
      });
      await sleep(retryDelayMs);
    }
  }

  throw (lastError instanceof Error ? lastError : new Error(`${operationName} failed`));
}

export function getPrismaClient(): PrismaClient {
  if (!prisma) {
    prisma = new PrismaClient(
      config.databaseUrl
        ? { datasources: { db: { url: config.databaseUrl } } }
        : undefined,
    );
  }
  return prisma;
}

export async function connectDatabase(): Promise<void> {
  await getPrismaClient().$connect();
  logger.info("Database connected");
}

export async function disconnectDatabase(): Promise<void> {
  if (!prisma) {
    return;
  }
  await prisma.$disconnect();
  prisma = null;
  logger.info("Database disconnected");
}

export async function checkDatabaseHealth(): Promise<{ healthy: boolean; error?: string }> {
  try {
    await getPrismaClient().$queryRawUnsafe("SELECT 1");
    return { healthy: true };
  } catch (error) {
    return {
      healthy: false,
      error: error instanceof Error ? error.message : "Unknown database error",
    };
  }
}
