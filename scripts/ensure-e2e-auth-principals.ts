import { randomUUID } from "crypto";
import { PrismaClient } from "@prisma/client";

type Summary = {
  owner: {
    id: string;
    email: string;
    subdomain: string | null;
  };
  captain: {
    id: string;
    email: string;
    restaurant_id: string | null;
  };
};

function assertSafeIdentity(email: string, roleLabel: string): void {
  const allowAny = process.env.ALLOW_ANY_E2E_EMAIL === "true";
  const safeDomains = ["restronearme.dev", "example.com"];

  if (!allowAny) {
    const at = email.lastIndexOf("@");
    const domain = at >= 0 ? email.slice(at + 1).toLowerCase() : "";
    if (!safeDomains.includes(domain)) {
      throw new Error(
        `${roleLabel} email domain '${domain || "<invalid>"}' is blocked in safe mode. ` +
          "Set ALLOW_ANY_E2E_EMAIL=true only if you intentionally need another domain.",
      );
    }
  }
}

function assertSafeSubdomain(subdomain: string): void {
  if (!subdomain.startsWith("e2e")) {
    throw new Error("Safe mode requires E2E_SUBDOMAIN to start with 'e2e'.");
  }
}

async function main(): Promise<void> {
  const ownerEmail = (process.env.E2E_OWNER_EMAIL ?? "owner.e2e@restronearme.dev").trim().toLowerCase();
  const captainEmail = (process.env.E2E_CAPTAIN_EMAIL ?? "captain.e2e@restronearme.dev").trim().toLowerCase();
  const subdomain = (process.env.E2E_SUBDOMAIN ?? "e2e-demo").trim().toLowerCase();

  assertSafeIdentity(ownerEmail, "Owner");
  assertSafeIdentity(captainEmail, "Captain");
  assertSafeSubdomain(subdomain);

  const prisma = new PrismaClient();

  try {
    const owner = await prisma.users.upsert({
      where: { email: ownerEmail },
      create: {
        id: randomUUID(),
        email: ownerEmail,
        password: "x",
        isEmailVerified: true,
        is_active: true,
        role: "OWNER",
        subdomain,
        updatedAt: new Date(),
      },
      update: {
        isEmailVerified: true,
        is_active: true,
        role: "OWNER",
        subdomain,
        updatedAt: new Date(),
      },
    });

    const captain = await prisma.users.upsert({
      where: { email: captainEmail },
      create: {
        id: randomUUID(),
        email: captainEmail,
        password: "x",
        isEmailVerified: true,
        is_active: true,
        role: "CAPTAIN",
        restaurant_id: owner.id,
        updatedAt: new Date(),
      },
      update: {
        isEmailVerified: true,
        is_active: true,
        role: "CAPTAIN",
        restaurant_id: owner.id,
        subdomain: null,
        updatedAt: new Date(),
      },
    });

    await prisma.user_profiles.upsert({
      where: { user_id: owner.id },
      create: {
        id: owner.id,
        user_id: owner.id,
        show_add_items: true,
        is_takeaway: false,
        updated_at: new Date(),
      },
      update: {
        updated_at: new Date(),
      },
    });

    await prisma.user_contacts.upsert({
      where: { user_id: owner.id },
      create: {
        id: randomUUID(),
        user_id: owner.id,
        show_phone_number: true,
        show_whatsapp_number: true,
        updated_at: new Date(),
      },
      update: {
        updated_at: new Date(),
      },
    });

    const summary: Summary = {
      owner: {
        id: owner.id,
        email: owner.email,
        subdomain: owner.subdomain,
      },
      captain: {
        id: captain.id,
        email: captain.email,
        restaurant_id: captain.restaurant_id,
      },
    };

    // Output is intentionally minimal and secret-free for CI logs.
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  // eslint-disable-next-line no-console
  console.error("ensure-e2e-auth-principals failed:", error instanceof Error ? error.message : String(error));
  process.exit(1);
});
