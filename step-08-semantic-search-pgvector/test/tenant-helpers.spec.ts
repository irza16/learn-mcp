import { describe, expect, it } from "vitest";
import { parseTenantRouteRow } from "../src/db/client";
import {
  hasRole,
  parseRole,
  tenantEnvelope,
  tenantFromAuthInfo,
  tenantKey,
  tenantObjectName,
  type TenantContext,
  type TenantEnvelope,
} from "../src/tenant";

const ctx: TenantContext = {
  orgId: "org_123",
  userId: "user_456",
  role: "admin",
  tier: "shared",
  requestId: "req_789",
};

describe("tenantKey", () => {
  it("prefixes the parts with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org_123:settings");
    expect(tenantKey(ctx, "cache", "top_products", "2026")).toBe(
      "org:org_123:cache:top_products:2026",
    );
  });

  it("gives two companies different keys for the same parts", () => {
    const other = { ...ctx, orgId: "org_999" };
    expect(tenantKey(ctx, "settings")).not.toBe(tenantKey(other, "settings"));
  });

  it("refuses a key with no parts after the company", () => {
    expect(() => tenantKey(ctx)).toThrow(/at least one part/);
  });

  it("refuses empty parts and parts containing the separator", () => {
    expect(() => tenantKey(ctx, "")).toThrow(/must not be empty/);
    // "a:b" as one part would collide with the two parts "a", "b".
    expect(() => tenantKey(ctx, "a:b")).toThrow(/must not contain ":"/);
    expect(() => tenantKey({ orgId: "org:evil" }, "x")).toThrow(/orgId/);
  });
});

describe("tenantObjectName", () => {
  it("names per-user objects by company and user", () => {
    expect(tenantObjectName(ctx)).toBe("org:org_123:user:user_456");
    expect(tenantObjectName(ctx, "user")).toBe("org:org_123:user:user_456");
  });

  it("names company-wide objects by company alone", () => {
    expect(tenantObjectName(ctx, "company")).toBe("org:org_123");
  });

  it("gives the same user in two companies two different objects", () => {
    const other = { ...ctx, orgId: "org_999" };
    expect(tenantObjectName(ctx)).not.toBe(tenantObjectName(other));
  });

  it("refuses IDs that contain the separator or are empty", () => {
    expect(() => tenantObjectName({ ...ctx, userId: "u:1" })).toThrow(/userId/);
    expect(() => tenantObjectName({ ...ctx, orgId: "" })).toThrow(/orgId/);
  });
});

describe("TenantEnvelope", () => {
  it("carries exactly the company, user and request, not the role or tier", () => {
    const envelope: TenantEnvelope = tenantEnvelope(ctx);
    // Role and tier are left out on purpose: background handlers must read
    // them fresh, because they can change after the work was queued.
    expect(envelope).toEqual({
      orgId: "org_123",
      userId: "user_456",
      requestId: "req_789",
    });
    expect(Object.keys(envelope).sort()).toEqual(["orgId", "requestId", "userId"]);
  });

  it("survives a JSON round trip, as a queue message does", () => {
    const envelope = tenantEnvelope(ctx);
    expect(JSON.parse(JSON.stringify(envelope))).toEqual(envelope);
  });
});

describe("roles and tiers", () => {
  it("reads the strongest known role from Better Auth's role list", () => {
    expect(parseRole("member")).toBe("member");
    expect(parseRole("admin")).toBe("admin");
    expect(parseRole("member,owner")).toBe("owner");
    expect(parseRole(" admin , member ")).toBe("admin");
    expect(parseRole("superuser")).toBeNull();
    expect(parseRole("")).toBeNull();
  });

  it("ranks roles so admin checks accept owners but not members", () => {
    expect(hasRole({ ...ctx, role: "owner" }, "admin")).toBe(true);
    expect(hasRole({ ...ctx, role: "admin" }, "admin")).toBe(true);
    expect(hasRole({ ...ctx, role: "member" }, "admin")).toBe(false);
  });

  it("parses tenant routes from public.tenants rows and defaults unlisted companies to shared", () => {
    expect(parseTenantRouteRow(null)).toEqual({
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
    expect(
      parseTenantRouteRow({ tier: "shared", database_binding: "HYPERDRIVE" }),
    ).toEqual({
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
    expect(
      parseTenantRouteRow({
        tier: "enterprise",
        database_binding: "HYPERDRIVE_ENTERPRISE",
      }),
    ).toEqual({
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });
    expect(() =>
      parseTenantRouteRow({ tier: "enterprise", database_binding: "HYPERDRIVE" }),
    ).toThrow(/dedicated database binding/);
    expect(() =>
      parseTenantRouteRow({
        tier: "shared",
        database_binding: "HYPERDRIVE_ENTERPRISE",
      }),
    ).toThrow(/shared HYPERDRIVE binding/);
    expect(() =>
      parseTenantRouteRow({ tier: "platinum", database_binding: "HYPERDRIVE" }),
    ).toThrow(/Unrecognised tenant tier/);
  });
});

describe("tenantFromAuthInfo", () => {
  const authInfo = (extra: Record<string, unknown> | undefined) => ({
    token: "t",
    clientId: "c",
    scopes: [],
    extra,
  });

  it("returns the context the gate resolved", () => {
    expect(tenantFromAuthInfo(authInfo({ tenant: ctx }))).toEqual(ctx);
  });

  it("fails closed when the gate did not resolve a tenant", () => {
    expect(() => tenantFromAuthInfo(undefined)).toThrow();
    // The step 6 shape (raw token claims) is no longer accepted on its own.
    expect(() => tenantFromAuthInfo(authInfo({ orgId: "o", userId: "u" }))).toThrow();
    expect(() =>
      tenantFromAuthInfo(authInfo({ tenant: { ...ctx, role: "superuser" } }))
    ).toThrow();
  });
});
