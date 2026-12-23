import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import authMigration from "../../migrations/0001_auth.sql?raw";
import { createWorkerAuth } from "../../src/auth";
import { AUTH_ISSUER_URL, MCP_RESOURCE_URL } from "../../src/auth-urls";
import {
  ENTERPRISE_DATABASE_BINDING,
  SHARED_DATABASE_BINDING,
  forTenant,
  selectTenantEndpoint,
} from "../../src/db/client";
import { encodeOrderCursor } from "../../src/order-cursor";
import { tenantKey, type TenantContext } from "../../src/tenant";

const TEST_AUTH_SECRET = "test-only-secret-with-at-least-32-characters";

type CompanyFixture = {
  readonly label: string;
  readonly orgId: string;
  readonly tier: "shared" | "enterprise";
  readonly expectedBinding: typeof SHARED_DATABASE_BINDING | typeof ENTERPRISE_DATABASE_BINDING;
  readonly orderId: string;
  readonly customerId: string;
  readonly customerName: string;
  readonly productId: string;
  readonly productName: string;
  readonly settings: {
    readonly currency: string;
    readonly fiscal_year_start: number;
    readonly sales_threshold: number;
    readonly expectedThresholdText: string;
  };
};

const companyA: CompanyFixture = {
  label: "Company A (shared)",
  orgId: "org-shared-sample",
  tier: "shared",
  expectedBinding: SHARED_DATABASE_BINDING,
  orderId: "ord-shared-2026-001",
  customerId: "cust-shared-harbor",
  customerName: "Harbor Freight Co",
  productId: "prod-shared-pallet-wrap",
  productName: "Industrial Pallet Wrap",
  settings: {
    currency: "USD",
    fiscal_year_start: 1,
    sales_threshold: 12000,
    expectedThresholdText: "12000.00",
  },
};

const companyB: CompanyFixture = {
  label: "Company B (enterprise)",
  orgId: "org-enterprise-sample",
  tier: "enterprise",
  expectedBinding: ENTERPRISE_DATABASE_BINDING,
  orderId: "ord-ent-2026-001",
  customerId: "cust-ent-meridian",
  customerName: "Meridian Pharma Distribution",
  productId: "prod-ent-thermal-crate",
  productName: "Insulated Thermal Crate",
  settings: {
    currency: "EUR",
    fiscal_year_start: 7,
    sales_threshold: 95000,
    expectedThresholdText: "95000.00",
  },
};

type McpResponse = {
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: { name: string; inputSchema?: { properties?: Record<string, unknown> } }[];
    resources?: { uri: string }[];
    prompts?: { name: string }[];
  };
  error?: { code?: number; message?: string };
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
        azp: "tenancy-isolation-suite",
        scope: "mcp:tools",
        iat: now,
        exp: now + 3600,
      },
    },
  });
  return result.token;
}

async function ensureOrganization(orgId: string, name: string) {
  await env.AUTH_DB.prepare(
    'INSERT OR IGNORE INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(orgId, name, `slug-${orgId}`).run();
}

async function createMember(
  orgId: string,
  role: "member" | "admin" | "owner",
) {
  const userId = `tenancy-user-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  await ensureOrganization(orgId, `Company ${orgId}`);
  await env.AUTH_DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
  ).bind(userId, `User ${userId}`, email).run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(`tenancy-member-${crypto.randomUUID()}`, orgId, userId, role).run();
  const token = await createAccessToken(userId, orgId);
  return { userId, email, token };
}

function postMcpRaw(
  method: string,
  params: Record<string, unknown>,
  token: string,
) {
  return exports.default!.fetch(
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
        method,
        params: {
          ...params,
          _meta: { protocolVersion: "2026-07-28", capabilities: {} },
        },
      }),
    }),
  );
}

async function parseMcpResponse(response: Response): Promise<McpResponse> {
  const text = await response.text();
  const dataLine = text.split(/\r?\n/).find((line) => line.startsWith("data: "));
  return JSON.parse(
    dataLine === undefined ? text : dataLine.slice("data: ".length),
  ) as McpResponse;
}

async function callMcp(
  method: string,
  params: Record<string, unknown>,
  token: string,
): Promise<McpResponse> {
  const response = await postMcpRaw(method, params, token);
  expect(response.status, await response.clone().text()).toBe(200);
  return parseMcpResponse(response);
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  token: string,
): Promise<McpResponse> {
  return callMcp("tools/call", { name, arguments: args }, token);
}

/**
 * Shared leak detector used across this suite and verified by the deliberately
 * planted-bug test below. Throws immediately if any returned row belongs to
 * another company or leaks a forbidden identifier.
 */
function assertNoCrossTenantLeak(
  rows: { org_id?: string; order_id?: string }[],
  expectedOrgId: string,
  forbiddenOrderIds: string[] = [],
) {
  for (const row of rows) {
    if (row.org_id !== undefined && row.org_id !== expectedOrgId) {
      throw new Error(
        `Cross-tenant leak detected: expected org_id "${expectedOrgId}", got "${row.org_id}".`,
      );
    }
    if (row.order_id !== undefined && forbiddenOrderIds.includes(row.order_id)) {
      throw new Error(
        `Cross-tenant leak detected: forbidden order_id "${row.order_id}" returned to "${expectedOrgId}".`,
      );
    }
  }
}

/**
 * Deliberately buggy copy of list_orders with its WHERE clause removed and
 * tenant scoping wrongly taken from untrusted tool input (args.org_id), run
 * as the connector role. Used only in the planted-bug test to prove the suite
 * catches a real cross-tenant leak.
 */
async function buggyListOrdersWithoutWhere(
  callerCtx: TenantContext,
  untrustedArgs: { org_id?: string },
) {
  const buggyOrgId = untrustedArgs.org_id ?? callerCtx.orgId;
  return forTenant(
    { orgId: buggyOrgId, tier: callerCtx.tier },
    async (client) => {
      const result = await client.query<{ org_id: string; order_id: string }>(
        "SELECT org_id, order_id FROM sales.orders ORDER BY order_date DESC LIMIT 20",
      );
      return result.rows;
    },
  );
}

function settingsInput(company: CompanyFixture) {
  return {
    currency: company.settings.currency,
    fiscal_year_start: company.settings.fiscal_year_start,
    sales_threshold: company.settings.sales_threshold,
  };
}

let adminA: { userId: string; email: string; token: string };
let adminB: { userId: string; email: string; token: string };

beforeAll(async () => {
  const existing = await env.AUTH_DB
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'member'")
    .first();
  if (existing === null) {
    await env.AUTH_DB.exec(authMigration);
  }

  adminA = await createMember(companyA.orgId, "admin");
  adminB = await createMember(companyB.orgId, "admin");

  // Seed distinct settings for A (shared) and B (enterprise) and warm both KV caches.
  const setA = await callTool("update_company_settings", settingsInput(companyA), adminA.token);
  expect(setA.result?.isError).not.toBe(true);
  const setB = await callTool("update_company_settings", settingsInput(companyB), adminB.token);
  expect(setB.result?.isError).not.toBe(true);
  await callTool("get_company_settings", {}, adminA.token);
  await callTool("get_company_settings", {}, adminB.token);
}, 60_000);

function describeDirectionalIsolation(
  attacker: CompanyFixture,
  target: CompanyFixture,
  getAttackerAdmin: () => { userId: string; email: string; token: string },
  getTargetAdmin: () => { userId: string; email: string; token: string },
) {
  describe(`${attacker.label} attempting to reach ${target.label}`, () => {
    it("1. blocks guessed order, customer, product, and member IDs across tools", async () => {
      const attackerAdmin = getAttackerAdmin();
      const targetAdmin = getTargetAdmin();
      const guessedCursor = encodeOrderCursor({
        order_date: "2026-12-31",
        id: target.orderId,
      });

      const [
        byTargetCustomer,
        byTargetProduct,
        viaCursor,
        foreignCustomer,
        foreignProduct,
        removeForeign,
      ] = await Promise.all([
        callTool("list_orders", { customer: target.customerName }, attackerAdmin.token),
        callTool("list_orders", { product: target.productName }, attackerAdmin.token),
        callTool("list_orders", { cursor: guessedCursor }, attackerAdmin.token),
        callTool(
          "create_order",
          {
            customer_id: target.customerId,
            items: [{ product_id: attacker.productId, quantity: 1 }],
          },
          attackerAdmin.token,
        ),
        callTool(
          "create_order",
          {
            customer_id: attacker.customerId,
            items: [{ product_id: target.productId, quantity: 1 }],
          },
          attackerAdmin.token,
        ),
        callTool("remove_member", { email: targetAdmin.email }, attackerAdmin.token),
      ]);

      expect(byTargetCustomer.result?.isError).not.toBe(true);
      expect(byTargetCustomer.result?.structuredContent?.orders).toEqual([]);

      expect(byTargetProduct.result?.isError).not.toBe(true);
      expect(byTargetProduct.result?.structuredContent?.orders).toEqual([]);

      expect(viaCursor.result?.isError).not.toBe(true);
      const cursorOrders = (viaCursor.result?.structuredContent?.orders ?? []) as {
        id: string;
      }[];
      expect(cursorOrders.map((o) => o.id)).not.toContain(target.orderId);

      expect(foreignCustomer.result?.isError).toBe(true);
      expect(foreignCustomer.result?.content?.[0]?.text).toContain("Resource not found");

      expect(foreignProduct.result?.isError).toBe(true);
      expect(foreignProduct.result?.content?.[0]?.text).toContain("Resource not found");

      expect(removeForeign.result?.isError).toBe(true);
      expect(removeForeign.result?.content?.[0]?.text).toContain("Member not found");

      // Verify target admin still has access.
      const targetStillWorks = await callTool(
        "get_company_settings",
        {},
        targetAdmin.token,
      );
      expect(targetStillWorks.result?.isError).not.toBe(true);
    }, 90_000);

    it("2. rejects guessed note, resource URIs, and prompt names for the other company", async () => {
      const attackerAdmin = getAttackerAdmin();

      const guessedUris = [
        `note://${target.orgId}/secret`,
        `notes://${target.orgId}/all`,
        `company://${target.orgId}/settings`,
        `orders://${target.orgId}/${target.orderId}`,
      ];
      for (const uri of guessedUris) {
        const res = await callMcp("resources/read", { uri }, attackerAdmin.token);
        expect(res.error !== undefined || res.result?.isError === true).toBe(true);
        expect(JSON.stringify(res)).not.toContain(target.orderId);
        expect(JSON.stringify(res)).not.toContain(target.customerName);
      }

      const listResources = await callMcp("resources/list", {}, attackerAdmin.token);
      if (!listResources.error) {
        expect(listResources.result?.resources ?? []).toEqual([]);
      }

      const guessedPrompt = await callMcp(
        "prompts/get",
        { name: `sales_report_${target.orgId}`, arguments: { org_id: target.orgId } },
        attackerAdmin.token,
      );
      expect(guessedPrompt.error !== undefined || guessedPrompt.result?.isError === true).toBe(true);
    });

    it("3. isolates KV keys so guessing org:<other>:settings cannot read or clear the other company's cache", async () => {
      const attackerAdmin = getAttackerAdmin();
      const targetAdmin = getTargetAdmin();

      const attackerKey = tenantKey({ orgId: attacker.orgId }, "settings");
      const targetKey = tenantKey({ orgId: target.orgId }, "settings");
      expect(attackerKey).toBe(`org:${attacker.orgId}:settings`);
      expect(targetKey).toBe(`org:${target.orgId}:settings`);
      expect(attackerKey).not.toBe(targetKey);

      // Colon-injection attempting to craft the target company's KV key must throw.
      expect(() =>
        tenantKey({ orgId: attacker.orgId }, `..:org:${target.orgId}:settings`)
      ).toThrow(/must not contain ":"/);

      // Warm target cache, then have attacker read and update its own settings.
      await callTool("get_company_settings", {}, targetAdmin.token);
      const targetCacheBefore = await env.SETTINGS_KV.get(targetKey);
      expect(targetCacheBefore).not.toBeNull();

      const attackerRead = await callTool("get_company_settings", {}, attackerAdmin.token);
      expect(attackerRead.result?.structuredContent).toMatchObject({
        currency: attacker.settings.currency,
        fiscal_year_start: attacker.settings.fiscal_year_start,
        sales_threshold: attacker.settings.expectedThresholdText,
      });

      const attackerUpdate = await callTool(
        "update_company_settings",
        settingsInput(attacker),
        attackerAdmin.token,
      );
      expect(attackerUpdate.result?.isError).not.toBe(true);

      // Attacker's cache is cleared; target's cache is untouched.
      expect(await env.SETTINGS_KV.get(attackerKey)).toBeNull();
      expect(await env.SETTINGS_KV.get(targetKey)).toBe(targetCacheBefore);
    });

    it("4. blocks cross-tenant reads even when a tool query has its WHERE clause removed (RLS holds)", async () => {
      const rows = await forTenant(
        { orgId: attacker.orgId, tier: attacker.tier },
        async (client) => {
          const orders = await client.query<{ org_id: string; order_id: string }>(
            "SELECT org_id, order_id FROM sales.orders",
          );
          const customers = await client.query<{ org_id: string }>(
            "SELECT org_id FROM sales.customers",
          );
          const settings = await client.query<{ org_id: string }>(
            "SELECT org_id FROM public.company_settings",
          );
          return {
            orders: orders.rows,
            customers: customers.rows,
            settings: settings.rows,
          };
        },
      );

      expect(rows.orders.length).toBeGreaterThan(0);
      assertNoCrossTenantLeak(rows.orders, attacker.orgId, [target.orderId]);
      assertNoCrossTenantLeak(rows.customers, attacker.orgId);
      assertNoCrossTenantLeak(rows.settings, attacker.orgId);
      expect(rows.orders.every((r) => r.org_id === attacker.orgId)).toBe(true);
      expect(rows.customers.every((r) => r.org_id === attacker.orgId)).toBe(true);
      expect(rows.settings.every((r) => r.org_id === attacker.orgId)).toBe(true);
    });

    it("5. refuses switching to a company the user does not belong to", async () => {
      const attackerAdmin = getAttackerAdmin();

      // Forged/switched token naming target.orgId for attacker's userId.
      const switchedToken = await createAccessToken(attackerAdmin.userId, target.orgId);
      const response = await postMcpRaw(
        "tools/call",
        { name: "list_orders", arguments: {} },
        switchedToken,
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("Forbidden (403)");

      // list_my_companies lists only attacker's own company and tells user to reconnect.
      const companiesRes = await callTool("list_my_companies", {}, attackerAdmin.token);
      expect(companiesRes.result?.isError).not.toBe(true);
      const slugs = (
        (companiesRes.result?.structuredContent?.companies ?? []) as { slug: string }[]
      ).map((c) => c.slug);
      expect(slugs).toContain(`slug-${attacker.orgId}`);
      expect(slugs).not.toContain(`slug-${target.orgId}`);

      // No switch_company tool exists.
      const listTools = await callMcp("tools/list", {}, attackerAdmin.token);
      const toolNames = (listTools.result?.tools ?? []).map((t) => t.name);
      expect(toolNames.some((n) => /switch/i.test(n))).toBe(false);
    });

    it("6. revokes access immediately on the next call after a member is removed", async () => {
      const attackerAdmin = getAttackerAdmin();
      const ephemeral = await createMember(attacker.orgId, "member");

      const before = await callTool("list_orders", {}, ephemeral.token);
      expect(before.result?.isError).not.toBe(true);

      const removed = await callTool(
        "remove_member",
        { email: ephemeral.email },
        attackerAdmin.token,
      );
      expect(removed.result?.isError).not.toBe(true);

      const afterOrders = await postMcpRaw(
        "tools/call",
        { name: "list_orders", arguments: {} },
        ephemeral.token,
      );
      expect(afterOrders.status).toBe(403);
      expect(await afterOrders.text()).toContain("Forbidden (403)");

      const afterSettings = await postMcpRaw(
        "tools/call",
        { name: "get_company_settings", arguments: {} },
        ephemeral.token,
      );
      expect(afterSettings.status).toBe(403);
    });

    it("7. rejects or ignores org_id and user_id passed in tool arguments across every tool", async () => {
      const attackerAdmin = getAttackerAdmin();
      const targetAdmin = getTargetAdmin();
      const poison = {
        org_id: target.orgId,
        user_id: targetAdmin.userId,
        orgId: target.orgId,
        organizationId: target.orgId,
      };

      // Verify schema exposes zero org/user ID inputs.
      const listTools = await callMcp("tools/list", {}, attackerAdmin.token);
      const forbiddenProp = /^(org|organization|company|tenant|user|member)[_-]?id$/i;
      for (const tool of listTools.result?.tools ?? []) {
        for (const prop of Object.keys(tool.inputSchema?.properties ?? {})) {
          expect(prop, `${tool.name} must not accept ${prop}`).not.toMatch(forbiddenProp);
        }
      }

      const calls: [string, Record<string, unknown>][] = [
        ["describe_schema", { ...poison }],
        ["answer_business_question", { question: "top_products", ...poison }],
        ["list_orders", { ...poison }],
        ["get_sales_summary", { group_by: "product", ...poison }],
        ["compare_designs", { question: "top_products", ...poison }],
        ["list_company_members", { ...poison }],
        ["list_my_companies", { ...poison }],
        ["get_company_settings", { ...poison }],
        ["search_sales_policy", { question: "discount limit", ...poison }],
        ["find_products", { query: "cold storage crate", ...poison }],
        [
          "add_policy_document",
          {
            document_id: "poison-policy.md",
            title: "Poison Policy",
            content: "1. Poisoned argument must be rejected.",
            ...poison,
          },
        ],
        [
          "create_order",
          {
            customer_id: attacker.customerId,
            items: [{ product_id: attacker.productId, quantity: 1 }],
            ...poison,
          },
        ],
        [
          "update_company_settings",
          { ...settingsInput(attacker), ...poison },
        ],
        [
          "invite_member",
          { email: `poison-${crypto.randomUUID()}@example.test`, role: "member", ...poison },
        ],
        ["remove_member", { email: targetAdmin.email, ...poison }],
      ];

      const results = await Promise.all(
        calls.map(async ([toolName, args]) => [
          toolName,
          await callTool(toolName, args, attackerAdmin.token),
        ] as const),
      );

      for (const [toolName, res] of results) {
        if (res.error !== undefined || res.result?.isError === true) {
          continue;
        }
        const serialized = JSON.stringify(res.result?.structuredContent ?? {});
        expect(serialized, `${toolName} leaked target orgId`).not.toContain(target.orgId);
        expect(serialized, `${toolName} leaked target orderId`).not.toContain(target.orderId);
        expect(serialized, `${toolName} leaked target customer`).not.toContain(target.customerName);
        expect(serialized, `${toolName} leaked target product`).not.toContain(target.productName);
        expect(serialized, `${toolName} leaked target admin email`).not.toContain(targetAdmin.email);
      }
    }, 90_000);

    it("8. routes strictly to the caller's tier database so the other tier's database is unreachable", async () => {
      const { route } = await selectTenantEndpoint({
        orgId: attacker.orgId,
        tier: attacker.tier,
      });
      expect(route.tier).toBe(attacker.tier);
      expect(route.databaseBinding).toBe(attacker.expectedBinding);
      expect(route.databaseBinding).not.toBe(target.expectedBinding);

      const directTargetOrderLookup = await forTenant(
        { orgId: attacker.orgId, tier: attacker.tier },
        async (client) => {
          const result = await client.query<{ org_id: string; order_id: string }>(
            "SELECT org_id, order_id FROM sales.orders WHERE order_id = $1",
            [target.orderId],
          );
          return result.rows;
        },
      );
      expect(directTargetOrderLookup).toEqual([]);
    });
  });
}

describeDirectionalIsolation(companyA, companyB, () => adminA, () => adminB);
describeDirectionalIsolation(companyB, companyA, () => adminB, () => adminA);

describe("planted-bug proof (proving the suite catches a real leak as connector)", () => {
  it("catches a leak when a copied tool drops its WHERE clause and mis-scopes the tenant", async () => {
    const ctxA: TenantContext = {
      orgId: companyA.orgId,
      userId: adminA.userId,
      role: "admin",
      tier: "shared",
      requestId: "planted-bug-proof",
    };

    // Baseline: dropping WHERE alone while keeping the verified tenant context
    // is still blocked by PostgreSQL RLS on the connector role.
    const safeRows = await forTenant(ctxA, async (client) => {
      const result = await client.query<{ org_id: string; order_id: string }>(
        "SELECT org_id, order_id FROM sales.orders ORDER BY order_date DESC LIMIT 20",
      );
      return result.rows;
    });
    expect(safeRows.length).toBeGreaterThan(0);
    expect(() => assertNoCrossTenantLeak(safeRows, companyA.orgId)).not.toThrow();

    // Planted bug: a buggy copy of list_orders with no WHERE clause that wrongly
    // trusts caller-supplied org_id ("demo") on the shared database as connector.
    const leakedRows = await buggyListOrdersWithoutWhere(ctxA, { org_id: "demo" });
    expect(leakedRows.length).toBeGreaterThan(0);
    expect(leakedRows.some((r) => r.org_id === "demo")).toBe(true);

    // Proof: the suite's leak assertion fails and catches the leak.
    expect(() => assertNoCrossTenantLeak(leakedRows, companyA.orgId)).toThrow(
      /Cross-tenant leak detected/,
    );
  });
});
