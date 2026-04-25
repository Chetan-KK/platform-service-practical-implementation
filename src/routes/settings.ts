import { Router, type Response } from "express";

import { authenticate, type AuthenticatedRequest } from "../middleware/auth";

const router = Router();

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

function hasCapability(capabilities: Set<string>, capability: string): boolean {
  return capabilities.has(capability);
}

router.get("/manifest", authenticate, (req: AuthenticatedRequest, res: Response) => {
  const role = req.user?.role ?? null;
  const resolvedCapabilities =
    req.user?.capabilities && req.user.capabilities.length > 0
      ? req.user.capabilities
      : defaultCapabilitiesForRole(role);

  const capabilitySet = new Set(resolvedCapabilities);

  const menuEnabled = hasCapability(capabilitySet, "menu.access");
  const billingEnabled = hasCapability(capabilitySet, "billing.access");
  const captainEnabled = billingEnabled && hasCapability(capabilitySet, "captain.access");
  const catalogRead = hasCapability(capabilitySet, "catalog.read");
  const catalogManage = hasCapability(capabilitySet, "catalog.manage");

  return res.json({
    success: true,
    capabilities: resolvedCapabilities,
    settings_manifest: {
      core: {
        profile: hasCapability(capabilitySet, "core.access"),
        contact: hasCapability(capabilitySet, "core.access"),
        subdomain: hasCapability(capabilitySet, "core.access"),
        danger: hasCapability(capabilitySet, "core.access"),
      },
      catalog: {
        categories: catalogRead,
        fooditems: catalogRead,
        manage: catalogManage,
      },
      menu: {
        visibility: menuEnabled,
        show_add_items: menuEnabled,
        takeaway: menuEnabled,
      },
      billing: {
        online_payment: billingEnabled,
        billing_profile: billingEnabled,
        tax_discount: billingEnabled,
      },
      captain: {
        captain_mode: captainEnabled,
        chef_mode: captainEnabled,
        table_number: captainEnabled,
      },
    },
  });
});

export default router;
