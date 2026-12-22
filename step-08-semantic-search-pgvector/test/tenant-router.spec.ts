import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import authMigration from "../migrations/0001_auth.sql?raw";
import { createWorkerAuth } from "../src/auth";
import { AUTH_ISSUER_URL, MCP_RESOURCE_URL } from "../src/auth-urls";
import {
  ENTERPRISE_DATABASE_BINDING,
  SHARED_DATABASE_BINDING,
  forTenant,
  lookupTenantRoute,
  selectTenantEndpoint,
  type PgLikeClient,
  type RouterBindings,
} from "../src/db/client";
import { resolveTenant, type TenantContext } from "../src/tenant";

const TEST_AUTH_SECRET = "test-only-secret-with-at-least-32-characters";
const SHARED_SAMPLE_ORG = "org-shared-sample";
const ENTERPRISE_SAMPLE_ORG = "org-enterprise-sample";

const hasLiveEnterpriseDatabase =
  (env as unknown as { ENTERPRISE_DB_CONFIGURED?: boolean })
    .ENTERPRISE_DB_CONFIGURED === true;

type RecordedQuery = {
  sql: string;
  values: unknown[] | undefined;
};

function createFakeStore(
  label: "shared" | "enterprise",
  rowsByOrg: Record<string, { order_id: string; total: string }[]>,
  tenantDirectory: Record<string, { tier: string; database_binding: string }> = {},
) {
  const queries: RecordedQuery[] = [];
  let activeTenant: string | null = null;
  let connections = 0;

  const makeClient = (): PgLikeClient => ({
    async connect() {
      connections += 1;
    },
    async end() {
      activeTenant = null;
    },
    async query<R = Record<string, unknown>>(sqlText: string, values?: unknown[]) {
      const sql = String(sqlText);
      queries.push({ sql, values });

      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        if (sql === "COMMIT" || sql === "ROLLBACK") {
          activeTenant = null;
        }
        return { rows: [] as R[], rowCount: 0 };
      }

      if (sql.includes("set_config('app.tenant_id'")) {
        activeTenant = typeof values?.[0] === "string" ? values[0] : null;
        return { rows: [{ set_config: activeTenant } as R], rowCount: 1 };
      }

      if (sql.includes("FROM public.tenants")) {
        const requestedOrg = typeof values?.[0] === "string" ? values[0] : null;
        // Enforce RLS: caller only sees the row matching activeTenant.
        const entry =
          requestedOrg && requestedOrg === activeTenant
            ? tenantDirectory[requestedOrg]
            : undefined;
        const rows = entry ? [entry as R] : ([] as R[]);
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("FROM sales.orders")) {
        // Enforce RLS on the simulated store using activeTenant.
        const visible = activeTenant ? (rowsByOrg[activeTenant] ?? []) : [];
        return {
          rows: visible.map((row) => ({ ...row, store: label }) as R),
          rowCount: visible.length,
        };
      }

      return { rows: [] as R[], rowCount: 0 };
    },
  });

  return {
    get connections() {
      return connections;
    },
    queries,
    makeClient,
  };
}

type ToolCallResult = {
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  error?: { message?: string };
};

async function createAccessToken(userId: string, orgId: string) {
  const auth = createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET);
  const now = Math.floor(Date.now() / 1000);
  const result = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        orgId,
        iss: AUTH_ISSUER_URL,
        aud: MCP_RESOURCE_URL,
        azp: "tenant-router-test",
        scope: "mcp:tools",
        iat: now,
        exp: now + 3600,
      },
    },
  });
  return result.token;
}

async function ensureAuthMembership(
  orgId: string,
  role = "admin",
  metadata: string | null = null,
) {
  const userId = `router-user-${crypto.randomUUID()}`;
  await env.AUTH_DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt", "metadata") VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?)',
  ).bind(orgId, `Company ${orgId}`, `slug-${orgId}`, metadata).run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
  ).bind(userId, `User ${userId}`, `${userId}@example.test`).run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(`member-${userId}`, orgId, userId, role).run();
  return userId;
}

async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<ToolCallResult> {
  const response = await exports.default!.fetch(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: { protocolVersion: "2026-07-28", capabilities: {} },
        },
      }),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const text = await response.text();
  const data = text.split(/\r?\n/).find((line) => line.startsWith("data: "));
  return JSON.parse(data === undefined ? text : data.slice("data: ".length)) as ToolCallResult;
}

beforeAll(async () => {
  const existing = await env.AUTH_DB
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member'")
    .first();
  if (existing === null) {
    await env.AUTH_DB.exec(authMigration);
  }
});

describe("tenant router tier dispatch and database isolation", () => {
  const fakeBindings: RouterBindings = {
    HYPERDRIVE: { connectionString: "postgres://shared-hyperdrive.internal/neondb" },
    HYPERDRIVE_ENTERPRISE: {
      connectionString: "postgres://enterprise-hyperdrive.internal/neondb",
    },
  };

  it("routes shared tenants to HYPERDRIVE and enterprise tenants to HYPERDRIVE_ENTERPRISE", async () => {
    const sharedStore = createFakeStore(
      "shared",
      {
        "org-shared": [{ order_id: "ord-shared-1", total: "100.00" }],
      },
      {
        "org-shared": { tier: "shared", database_binding: SHARED_DATABASE_BINDING },
        "org-ent": {
          tier: "enterprise",
          database_binding: ENTERPRISE_DATABASE_BINDING,
        },
      },
    );
    const enterpriseStore = createFakeStore("enterprise", {
      "org-ent": [{ order_id: "ord-ent-1", total: "950.00" }],
    });

    const createClient = (connectionString: string) =>
      connectionString === fakeBindings.HYPERDRIVE_ENTERPRISE.connectionString
        ? enterpriseStore.makeClient()
        : sharedStore.makeClient();

    const sharedCtx: TenantContext = {
      orgId: "org-shared",
      userId: "user-1",
      role: "member",
      tier: "shared",
      requestId: "req-shared",
    };
    const enterpriseCtx: TenantContext = {
      orgId: "org-ent",
      userId: "user-2",
      role: "member",
      tier: "enterprise",
      requestId: "req-ent",
    };

    const sharedSelection = await selectTenantEndpoint(sharedCtx, {
      bindings: fakeBindings,
      createClient,
    });
    expect(sharedSelection.route).toEqual({
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
    expect(sharedSelection.endpoint.connectionString).toBe(
      fakeBindings.HYPERDRIVE.connectionString,
    );

    const enterpriseSelection = await selectTenantEndpoint(enterpriseCtx, {
      bindings: fakeBindings,
      createClient,
    });
    expect(enterpriseSelection.route).toEqual({
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });
    expect(enterpriseSelection.endpoint.connectionString).toBe(
      fakeBindings.HYPERDRIVE_ENTERPRISE.connectionString,
    );

    const sharedOrders = await forTenant(
      sharedCtx,
      async (client) => {
        const res = await client.query("SELECT order_id, total FROM sales.orders");
        return res.rows;
      },
      { bindings: fakeBindings, createClient },
    );
    expect(sharedOrders).toEqual([
      { order_id: "ord-shared-1", total: "100.00", store: "shared" },
    ]);
    // The shared tenant's query never opened a connection to the enterprise database.
    expect(enterpriseStore.connections).toBe(0);

    const enterpriseOrders = await forTenant(
      enterpriseCtx,
      async (client) => {
        const res = await client.query("SELECT order_id, total FROM sales.orders");
        return res.rows;
      },
      { bindings: fakeBindings, createClient },
    );
    expect(enterpriseOrders).toEqual([
      { order_id: "ord-ent-1", total: "950.00", store: "enterprise" },
    ]);
    expect(enterpriseStore.connections).toBe(1);
    // Shared store never ran any sales.orders query for the enterprise tenant.
    expect(
      sharedStore.queries.filter((q) =>
        q.sql.includes("FROM sales.orders") &&
        q.values?.includes("org-ent")
      ),
    ).toEqual([]);
  });

  it("prevents a shared-tier tenant from reading the enterprise database even without a WHERE clause", async () => {
    const sharedStore = createFakeStore("shared", {
      "org-shared": [{ order_id: "ord-shared-only", total: "45.00" }],
      "org-other-shared": [{ order_id: "ord-other-shared", total: "70.00" }],
    });
    const enterpriseStore = createFakeStore("enterprise", {
      "org-ent": [{ order_id: "ord-ent-secret", total: "5000.00" }],
    });

    const createClient = (connectionString: string) =>
      connectionString === fakeBindings.HYPERDRIVE_ENTERPRISE.connectionString
        ? enterpriseStore.makeClient()
        : sharedStore.makeClient();

    const sharedCtx: TenantContext = {
      orgId: "org-shared",
      userId: "user-1",
      role: "admin",
      tier: "shared",
      requestId: "req-iso",
    };

    const rows = await forTenant(
      sharedCtx,
      async (client) => (await client.query("SELECT order_id FROM sales.orders")).rows,
      { bindings: fakeBindings, createClient },
    );

    expect(rows).toEqual([
      { order_id: "ord-shared-only", total: "45.00", store: "shared" },
    ]);
    expect(enterpriseStore.connections).toBe(0);
    expect(enterpriseStore.queries).toEqual([]);
  });

  it("fails closed when an enterprise context has no enterprise entry in public.tenants", async () => {
    const sharedStore = createFakeStore("shared", {}, {});
    const createClient = () => sharedStore.makeClient();

    await expect(
      selectTenantEndpoint(
        { orgId: "org-unlisted", tier: "enterprise" },
        { bindings: fakeBindings, createClient },
      ),
    ).rejects.toThrow(/not registered on the enterprise tier/);
  });
});

describe("public.tenants lookup and shared-tier MCP tools on Neon", () => {
  it("resolves shared and enterprise tiers from public.tenants on Neon and ignores organization.metadata", async () => {
    const sharedRoute = await lookupTenantRoute(SHARED_SAMPLE_ORG);
    expect(sharedRoute).toEqual({
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });

    const enterpriseRoute = await lookupTenantRoute(ENTERPRISE_SAMPLE_ORG);
    expect(enterpriseRoute).toEqual({
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });

    const unlistedOrg = `unlisted-${crypto.randomUUID()}`;
    const unlistedUser = await ensureAuthMembership(
      unlistedOrg,
      "admin",
      '{"tier":"enterprise"}',
    );
    const unlistedResolved = await resolveTenant(
      env.AUTH_DB,
      { orgId: unlistedOrg, userId: unlistedUser },
      "req-unlisted",
    );
    expect(unlistedResolved).toEqual({
      ok: true,
      tenant: {
        orgId: unlistedOrg,
        userId: unlistedUser,
        role: "admin",
        tier: "shared",
        requestId: "req-unlisted",
      },
    });

    const entUser = await ensureAuthMembership(ENTERPRISE_SAMPLE_ORG, "admin");
    const entResolved = await resolveTenant(
      env.AUTH_DB,
      { orgId: ENTERPRISE_SAMPLE_ORG, userId: entUser },
      "req-ent-live",
    );
    expect(entResolved).toEqual({
      ok: true,
      tenant: {
        orgId: ENTERPRISE_SAMPLE_ORG,
        userId: entUser,
        role: "admin",
        tier: "enterprise",
        requestId: "req-ent-live",
      },
    });
  });

  it("runs MCP sales tools unchanged for the seeded shared company and sees zero enterprise data", async () => {
    const sharedUser = await ensureAuthMembership(SHARED_SAMPLE_ORG, "member");
    const sharedToken = await createAccessToken(sharedUser, SHARED_SAMPLE_ORG);

    const listResult = await callMcpTool("list_orders", {}, sharedToken);
    expect(listResult.result?.isError).not.toBe(true);
    const orders = (listResult.result?.structuredContent?.orders ?? []) as {
      id: string;
      customer_name: string;
    }[];
    const orderIds = orders.map((o) => o.id);
    expect(orderIds).toEqual(
      expect.arrayContaining(["ord-shared-2026-001", "ord-shared-2026-002"]),
    );
    expect(orderIds).not.toContain("ord-ent-2026-001");
    expect(orderIds).not.toContain("ord-ent-2026-002");

    const summaryResult = await callMcpTool(
      "get_sales_summary",
      { group_by: "product" },
      sharedToken,
    );
    expect(summaryResult.result?.isError).not.toBe(true);
    const labels = (
      (summaryResult.result?.structuredContent?.rows ?? []) as { label: string }[]
    ).map((r) => r.label);
    expect(labels).toContain("Industrial Pallet Wrap");
    expect(labels).not.toContain("Insulated Thermal Crate");

    // Trying to order an enterprise customer/product as the shared tenant fails with not-found.
    const crossOrder = await callMcpTool(
      "create_order",
      {
        customer_id: "cust-ent-meridian",
        items: [{ product_id: "prod-ent-thermal-crate", quantity: 1 }],
      },
      sharedToken,
    );
    expect(crossOrder.result?.isError).toBe(true);
    expect(crossOrder.result?.content?.[0]?.text).toContain("Resource not found");
  });
});

describe.skipIf(!hasLiveEnterpriseDatabase)(
  "live dedicated enterprise database (step-08-enterprise) via HYPERDRIVE_ENTERPRISE",
  () => {
    it("runs the exact same MCP tools for the enterprise company on its dedicated database", async () => {
      const entUser = await ensureAuthMembership(ENTERPRISE_SAMPLE_ORG, "member");
      const entToken = await createAccessToken(entUser, ENTERPRISE_SAMPLE_ORG);

      const listResult = await callMcpTool("list_orders", {}, entToken);
      expect(listResult.result?.isError).not.toBe(true);
      const orders = (listResult.result?.structuredContent?.orders ?? []) as {
        id: string;
        customer_name: string;
      }[];
      expect(orders.map((o) => o.id)).toEqual(
        expect.arrayContaining(["ord-ent-2026-001", "ord-ent-2026-002"]),
      );
      expect(orders.map((o) => o.id)).not.toContain("ord-shared-2026-001");

      const summaryResult = await callMcpTool(
        "get_sales_summary",
        { group_by: "product" },
        entToken,
      );
      expect(summaryResult.result?.isError).not.toBe(true);
      const labels = (
        (summaryResult.result?.structuredContent?.rows ?? []) as { label: string }[]
      ).map((r) => r.label);
      expect(labels).toContain("Insulated Thermal Crate");
      expect(labels).not.toContain("Industrial Pallet Wrap");

      const createResult = await callMcpTool(
        "create_order",
        {
          customer_id: "cust-ent-meridian",
          items: [{ product_id: "prod-ent-thermal-crate", quantity: 2 }],
        },
        entToken,
      );
      expect(createResult.result?.isError).not.toBe(true);
      const newOrderId = createResult.result?.structuredContent?.order_id as string;
      expect(typeof newOrderId).toBe("string");

      // Confirm the new enterprise order does not exist on the shared database.
      const sharedCheckClient = new Client({
        connectionString: env.HYPERDRIVE.connectionString,
      });
      // Work around pg-cloudflare closing its reader during end(); src/db/router.ts already does the same.
      let sharedCheckEnding = false;
      const sharedCheckErrors: unknown[] = [];
      sharedCheckClient.on("error", (error) => {
        if (sharedCheckEnding && error.message === "This socket has been closed.") {
          return;
        }
        sharedCheckErrors.push(error);
      });
      await sharedCheckClient.connect();
      try {
        await sharedCheckClient.query("BEGIN");
        await sharedCheckClient.query(
          "SELECT set_config('app.tenant_id', $1, true)",
          [ENTERPRISE_SAMPLE_ORG],
        );
        const sharedRows = await sharedCheckClient.query(
          "SELECT order_id FROM sales.orders WHERE order_id = $1",
          [newOrderId],
        );
        await sharedCheckClient.query("COMMIT");
        expect(sharedRows.rows).toEqual([]);
      } finally {
        sharedCheckEnding = true;
        await sharedCheckClient.end();
      }
      expect(sharedCheckErrors).toEqual([]);
    });

    it("holds only the enterprise company's rows in the enterprise database and blocks shared-tier access", async () => {
      const entClient = new Client({
        connectionString: env.HYPERDRIVE_ENTERPRISE.connectionString,
      });
      // Work around pg-cloudflare closing its reader during end(); src/db/router.ts already does the same.
      let entEnding = false;
      const entErrors: unknown[] = [];
      entClient.on("error", (error) => {
        if (entEnding && error.message === "This socket has been closed.") {
          return;
        }
        entErrors.push(error);
      });
      await entClient.connect();
      try {
        await entClient.query("BEGIN");
        await entClient.query(
          "SELECT set_config('app.tenant_id', $1, true)",
          [SHARED_SAMPLE_ORG],
        );
        const asSharedOnEnterprise = await entClient.query(
          "SELECT order_id FROM sales.orders",
        );
        await entClient.query("COMMIT");
        expect(asSharedOnEnterprise.rows).toEqual([]);
      } finally {
        entEnding = true;
        await entClient.end();
      }
      expect(entErrors).toEqual([]);
    });
  },
);
