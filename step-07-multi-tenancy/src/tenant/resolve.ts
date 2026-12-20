import { roles, type Role, type TenantContext, type Tier } from "./context";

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

// The tier lives in the organization's metadata JSON ({"tier":"enterprise"}).
// Anything else, including missing or broken metadata, means the shared tier,
// which is still protected by row-level security.
export function parseTier(metadata: string | null): Tier {
  if (metadata === null) return "shared";
  try {
    const parsed: unknown = JSON.parse(metadata);
    if (
      typeof parsed === "object" && parsed !== null &&
      (parsed as { tier?: unknown }).tier === "enterprise"
    ) {
      return "enterprise";
    }
  } catch {
    // Broken metadata falls back to the shared tier.
  }
  return "shared";
}

/**
 * Turn a verified token identity into a tenant context.
 *
 * Membership is checked against the database on every request, so a member
 * who is removed, or an admin who is demoted, loses that access on the next
 * call instead of when the token expires. Membership decides which company's
 * data the call may touch; the role decides what it may do there.
 */
export async function resolveTenant(
  db: D1Database,
  identity: TokenIdentity,
  requestId: string,
): Promise<TenantResolution> {
  const row = await db
    .prepare(
      'SELECT "member"."role" AS "role", "organization"."metadata" AS "metadata" ' +
        'FROM "member" JOIN "organization" ON "organization"."id" = "member"."organizationId" ' +
        'WHERE "member"."organizationId" = ? AND "member"."userId" = ? LIMIT 1',
    )
    .bind(identity.orgId, identity.userId)
    .first<{ role: string; metadata: string | null }>();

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

  return {
    ok: true,
    tenant: {
      orgId: identity.orgId,
      userId: identity.userId,
      role,
      tier: parseTier(row.metadata),
      requestId,
    },
  };
}
