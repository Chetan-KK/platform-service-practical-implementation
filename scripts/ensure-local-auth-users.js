const { PrismaClient } = require("@prisma/client");
const { randomUUID } = require("crypto");

async function main() {
  const prisma = new PrismaClient();

  const ownerEmail = "owner.local@restronearme.dev";
  const captainEmail = "captain.local@restronearme.dev";

  let owner = await prisma.users.findUnique({ where: { email: ownerEmail } });
  if (!owner) {
    owner = await prisma.users.create({
      data: {
        id: randomUUID(),
        email: ownerEmail,
        password: "x",
        isEmailVerified: true,
        is_active: true,
        role: "OWNER",
        subdomain: "demo",
        updatedAt: new Date(),
      },
    });
  } else {
    owner = await prisma.users.update({
      where: { id: owner.id },
      data: {
        isEmailVerified: true,
        is_active: true,
        role: "OWNER",
        subdomain: owner.subdomain ?? "demo",
        updatedAt: new Date(),
      },
    });
  }

  let captain = await prisma.users.findUnique({ where: { email: captainEmail } });
  if (!captain) {
    captain = await prisma.users.create({
      data: {
        id: randomUUID(),
        email: captainEmail,
        password: "x",
        isEmailVerified: true,
        is_active: true,
        role: "CAPTAIN",
        restaurant_id: owner.id,
        updatedAt: new Date(),
      },
    });
  } else {
    captain = await prisma.users.update({
      where: { id: captain.id },
      data: {
        isEmailVerified: true,
        is_active: true,
        role: "CAPTAIN",
        restaurant_id: owner.id,
        subdomain: null,
        updatedAt: new Date(),
      },
    });
  }

  console.log(
    JSON.stringify({
      ownerId: owner.id,
      ownerEmail,
      captainId: captain.id,
      captainEmail,
      subdomain: owner.subdomain,
    }),
  );

  await prisma.$disconnect();
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
