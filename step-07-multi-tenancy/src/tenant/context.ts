// The tenant context: who is calling, for which company, with which rights.
// It is resolved once per request by resolveTenant() and is the only place
// tools, resources and prompts get a company or user from.

export const roles = ["member", "admin", "owner"] as const;
export type Role = (typeof roles)[number];

export const tiers = ["shared", "enterprise"] as const;
export type Tier = (typeof tiers)[number];

export type TenantContext = {
  /** The company, taken only from the verified token. */
  readonly orgId: string;
  /** The user, taken only from the verified token. */
  readonly userId: string;
  /** Read fresh from the membership table on every request. */
  readonly role: Role;
  /** Read fresh from the organization row; the tenant router uses it later. */
  readonly tier: Tier;
  /** One ID per request, carried into logs and background work. */
  readonly requestId: string;
};

// Higher rank means more rights. Used by hasRole() so a check reads
// "at least admin" rather than listing every role that qualifies.
const roleRank: Record<Role, number> = { member: 0, admin: 1, owner: 2 };

export function hasRole(ctx: TenantContext, minimum: Role): boolean {
  return roleRank[ctx.role] >= roleRank[minimum];
}
