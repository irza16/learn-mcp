import {
  bindTenantRoute,
  lookupTenantRoute,
  type TenantRoute,
} from "../db/client";
import { roles, type Role, type TenantContext } from "./context";

// The identity a verified access token carries. A token speaks for one
// company for its whole life: the company is chosen when the user connects,
// and there is no way to switch it afterwards.
export type TokenIdentity = {
  orgId: string;
  userId: string;
};

export type TenantResolution =
  | { ok: true; tenant: TenantContext }
  | { ok: false; reason: string };

export type TenantRouteLookup = (orgId: string) => Promise<TenantRoute>;

// Better Auth stores several roles as a comma-separated list ("admin,member").
// Take the strongest role we know; ignore names we don't, so an unknown role
// never grants more than the known ones beside it.
export function parseRole(stored: string): Role | null {
  const names = stored.split(",").map((name) => name.trim());
  for (const role of [...roles].reverse()) {
    if (names.includes(role)) return role;
  }
  return null;
}

/**
 * Turn a verified token identity into a tenant context.
 *
 * Membership is checked against the D1 auth database on every request, so a
 * member who is removed, or an admin who is demoted, loses that access on the
 * next call instead of when the token expires. The isolation tier and database
 * binding come from the Postgres public.tenants table, never from organization
 * metadata or tool input.
 */
export async function resolveTenant(
  db: D1Database,
  identity: TokenIdentity,
  requestId: string,
  lookupRoute: TenantRouteLookup = (orgId) => lookupTenantRoute(orgId),
): Promise<TenantResolution> {
  const row = await db
    .prepare(
      'SELECT "member"."role" AS "role" ' +
        'FROM "member" JOIN "organization" ON "organization"."id" = "member"."organizationId" ' +
        'WHERE "member"."organizationId" = ? AND "member"."userId" = ? LIMIT 1',
    )
    .bind(identity.orgId, identity.userId)
    .first<{ role: string }>();

  if (row === null) {
    return {
      ok: false,
      reason: "you are no longer a member of the company this connection was made for. Reconnect and choose a company you belong to.",
    };
  }

  const role = parseRole(row.role);
  if (role === null) {
    return {
      ok: false,
      reason: "your role in this company is not recognised by this server. Ask a company admin to check it.",
    };
  }

  const route = await lookupRoute(identity.orgId);
  const tenant: TenantContext = bindTenantRoute(
    {
      orgId: identity.orgId,
      userId: identity.userId,
      role,
      tier: route.tier,
      requestId,
    },
    route,
  );

  return {
    ok: true,
    tenant,
  };
}
