import type { TenantContext } from "./context";

// Every name that holds company data starts with the company, built here from
// the verified tenant context and never from tool input. ":" separates the
// segments, so no segment may contain one: otherwise two different lists of
// parts could produce the same key.

function checkSegment(label: string, value: string): string {
  if (value.length === 0) {
    throw new Error(`${label} must not be empty.`);
  }
  if (value.includes(":")) {
    throw new Error(`${label} must not contain ":".`);
  }
  return value;
}

/** A KV key (or cache key) scoped to the company: "org:<orgId>:<parts>". */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  if (parts.length === 0) {
    throw new Error("tenantKey needs at least one part after the company.");
  }
  const segments = parts.map((part, index) => checkSegment(`Key part ${index + 1}`, part));
  return ["org", checkSegment("orgId", ctx.orgId), ...segments].join(":");
}

/**
 * A Durable Object name. Per-user state (the default) is named
 * "org:<orgId>:user:<userId>"; company-wide state is "org:<orgId>".
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "company" = "user",
): string {
  const org = `org:${checkSegment("orgId", ctx.orgId)}`;
  return scope === "company" ? org : `${org}:user:${checkSegment("userId", ctx.userId)}`;
}

/**
 * What every queue message, Workflow run, task and event carries (steps 12
 * to 15). The handler re-resolves the tenant from it before touching data,
 * because the user may have been removed or demoted since the work began.
 */
export type TenantEnvelope = {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
};

export function tenantEnvelope(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}
