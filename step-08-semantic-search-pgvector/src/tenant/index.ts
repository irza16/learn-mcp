import type { AuthInfo } from "@modelcontextprotocol/server";
import { roles, tiers, type TenantContext } from "./context";

export { hasRole, roles, tiers, type Role, type TenantContext, type Tier } from "./context";
export {
  parseRole,
  resolveTenant,
  type TenantResolution,
  type TenantRouteLookup,
  type TokenIdentity,
} from "./resolve";
export { tenantEnvelope, tenantKey, tenantObjectName, type TenantEnvelope } from "./keys";

// The /mcp gate resolves the tenant and puts it on authInfo.extra.tenant.
// createServer reads it back here, once per request, and hands it to every
// handler. If it is missing, the request never passed the gate, so fail closed.
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const tenant = authInfo?.extra?.tenant as Partial<TenantContext> | undefined;
  if (
    typeof tenant?.orgId !== "string" ||
    typeof tenant.userId !== "string" ||
    typeof tenant.requestId !== "string" ||
    !roles.includes(tenant.role as TenantContext["role"]) ||
    !tiers.includes(tenant.tier as TenantContext["tier"])
  ) {
    throw new Error("The request has no resolved tenant context.");
  }
  return tenant as TenantContext;
}
