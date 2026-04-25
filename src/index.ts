import compression from "compression";
import cors from "cors";
import dotenv from "dotenv";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import config from "./config/config";
import {
  checkDatabaseHealth,
  connectDatabase,
  disconnectDatabase,
  getLogger,
} from "./lib";
import authRoutes from "./routes/auth";
import settingsRoutes from "./routes/settings";
import subdomainRoutes from "./routes/subdomain";
import userProfilesRoutes from "./routes/user-profiles";
import userRoutes from "./routes/user";

dotenv.config();

const app = express();
const port = Number(process.env.PORT ?? config.port ?? 3010);
const logger = getLogger("server");

let server: ReturnType<typeof app.listen> | null = null;
let isShuttingDown = false;

app.use(helmet());
app.use(cors());
app.use(compression());
app.use(express.json());

app.use((req: Request, res: Response, next: NextFunction) => {
  if (isShuttingDown) {
    res.set("Connection", "close");
    return res.status(503).json({
      status: "shutting-down",
      service: "restronearme-core-platform-service",
    });
  }

  next();
});

app.get("/health/live", (_req: Request, res: Response) => {
  res.json({
    status: "alive",
    service: "restronearme-core-platform-service",
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

app.get("/health/ready", async (_req: Request, res: Response) => {
  const db = await checkDatabaseHealth();
  const ready = db.healthy;

  res.status(ready ? 200 : 503).json({
    status: ready ? "ready" : "not-ready",
    service: "restronearme-core-platform-service",
    timestamp: new Date().toISOString(),
    checks: {
      database: db,
    },
  });
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "healthy",
    service: "restronearme-core-platform-service",
    timestamp: new Date().toISOString(),
  });
});

// Canonical versioned health alias for frontend contract normalization.
app.get("/v1/core/health", (_req: Request, res: Response) => {
  res.json({
    status: "healthy",
    service: "restronearme-core-platform-service",
    timestamp: new Date().toISOString(),
  });
});

// Versioned core ownership routes
app.use("/v1/core/auth", authRoutes);
app.use("/v1/core/user", userRoutes);
app.use("/v1/core/user-profiles", userProfilesRoutes);
app.use("/v1/core/subdomain", subdomainRoutes);
app.use("/v1/core/settings", settingsRoutes);

app.use((_req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error: "Endpoint not found",
  });
});

async function startServer(): Promise<void> {
  try {
    await connectDatabase();

    server = app.listen(port, "0.0.0.0", () => {
      logger.info(`core-platform-service running on port ${port}`);
    });
  } catch (error) {
    logger.error("Failed to start core-platform-service", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  }
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }

  isShuttingDown = true;
  logger.info(`Received ${signal}, starting graceful shutdown`);

  if (server) {
    await new Promise<void>((resolve) => {
      server?.close(() => resolve());
    });
  }

  await disconnectDatabase();
  logger.info("Shutdown completed");
  process.exit(0);
}

process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM");
});

process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT");
});

void startServer();
