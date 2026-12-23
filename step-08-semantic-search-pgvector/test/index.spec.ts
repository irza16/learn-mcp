import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createWorkerAuth } from "../src/auth";
import { AUTH_ISSUER_URL, AUTH_ORIGIN, MCP_RESOURCE_URL } from "../src/auth-urls";
import { businessQuestions } from "../src/queries";
import authMigration from "../migrations/0001_auth.sql?raw";

const TEST_AUTH_SECRET = "test-only-secret-with-at-least-32-characters";
const orgA = `integration-a-${crypto.randomUUID()}`;
const orgB = `integration-b-${crypto.randomUUID()}`;
const userA = `integration-user-a-${crypto.randomUUID()}`;
const userB = `integration-user-b-${crypto.randomUUID()}`;
const suffixA = crypto.randomUUID();
const suffixB = crypto.randomUUID();
let tokenA: string;
let tokenB: string;
let databaseClient: Client | undefined;
let salesSchemaReady = false;

type ToolCallResult = {
  result?: {
    content?: { text?: string }[];
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    tools?: {
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      };
    }[];
  };
  error?: { message?: string };
};

async function createAccessToken(userId: string, orgId: string) {
  const auth = createWorkerAuth(env.AUTH_DB, TEST_AUTH_SECRET);
  const result = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        orgId,
        iss: AUTH_ISSUER_URL,
        aud: MCP_RESOURCE_URL,
        azp: "database-integration-test",
        scope: "mcp:tools",
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 3600,
      },
    },
  });
  return result.token;
}

async function addMembership(orgId: string, userId: string, suffix: string) {
  await env.AUTH_DB.prepare(
    'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(orgId, `Integration ${suffix}`, `integration-${suffix}`).run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 1, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)',
  ).bind(userId, `Integration User ${suffix}`, `integration-${suffix}@example.test`).run();
  await env.AUTH_DB.prepare(
    'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)',
  ).bind(`membership-${suffix}`, orgId, userId, "admin").run();
}

async function withTestTenant<T>(
  orgId: string,
  callback: (client: Client) => Promise<T>,
): Promise<T> {
  const client = databaseClient;
  if (!client) throw new Error("The integration database is not connected.");

  await client.query("BEGIN");
  try {
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true)",
      [orgId],
    );
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch {
    try {
      await client.query("ROLLBACK");
    } catch {
      console.error("Could not roll back test tenant transaction.");
    }
    throw new Error("Test database operation failed.");
  }
}

async function addSalesFixture(
  orgId: string,
  suffix: string,
  customerId: string,
  email: string,
) {
  await withTestTenant(orgId, async (client) => {
    await client.query(
      `INSERT INTO sales.categories (org_id, category_id, name) VALUES ($1, $2, $3)`,
      [orgId, `category-${suffix}`, `Integration Category ${suffix}`],
    );
    await client.query(
      `INSERT INTO sales.products (org_id, product_id, category_id, name, unit_price)
       VALUES ($1, $2, $3, $4, 100), ($1, $5, $3, $6, 50)`,
      [
        orgId,
        `product-${suffix}`,
        `category-${suffix}`,
        `Integration Product ${suffix}`,
        `unsold-${suffix}`,
        `Unsold Product ${suffix}`,
      ],
    );
    await client.query(
      `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, customerId, `Customer ${suffix}`, email, `City ${suffix}`],
    );
    await client.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, DATE '2026-03-15'),
              ($1, $4, $3, DATE '2026-05-20')`,
      [orgId, `order-${suffix}-1`, customerId, `order-${suffix}-2`],
    );
    await client.query(
      `INSERT INTO sales.order_items
         (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, 1, $3, 2, 90),
              ($1, $4, 1, $3, 4, 110)`,
      [orgId, `order-${suffix}-1`, `product-${suffix}`, `order-${suffix}-2`],
    );
  });
}

beforeAll(async () => {
  await env.AUTH_DB.exec(authMigration);
  await addMembership(orgA, userA, suffixA);
  await addMembership(orgB, userB, suffixB);
  tokenA = await createAccessToken(userA, orgA);
  tokenB = await createAccessToken(userB, orgB);

  databaseClient = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
  });
  databaseClient.on("error", () => {
    console.error("Postgres integration test client error.");
  });
  await databaseClient.connect();

  const requiredTables = await withTestTenant(orgA, (client) =>
    client.query(
      `SELECT count(*)::integer AS count
       FROM information_schema.tables
       WHERE table_schema = 'sales'
         AND table_name IN ('customers', 'categories', 'products', 'orders', 'order_items')`,
    ),
  );
  if (requiredTables.rows[0].count !== 5) {
    throw new Error(
      "The test database is missing the sales schema; run npm run db:migrate against the dedicated test database.",
    );
  }
  salesSchemaReady = true;

  await addSalesFixture(orgA, suffixA, `customer-${suffixA}`, `customer-${suffixA}@example.test`);
  await addSalesFixture(orgB, suffixB, `customer-${suffixB}`, `customer-${suffixB}@example.test`);
}, 30000);

afterAll(async () => {
  if (!databaseClient) return;

  if (salesSchemaReady) {
    for (const orgId of [orgA, orgB]) {
      await withTestTenant(orgId, async (client) => {
        await client.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
        await client.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
      });
    }
  }
  await databaseClient.end();
});

async function fetchMcp(
  method: string,
  params: Record<string, unknown> = {},
  token?: string,
) {
  return exports.default!.fetch(
    new Request("https://worker.test/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            protocolVersion: "2026-07-28",
            capabilities: {},
          },
        },
      }),
    }),
  );
}

async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
  token = tokenA,
): Promise<ToolCallResult> {
  const response = await fetchMcp(method, params, token);
  expect(response.status, await response.clone().text()).toBe(200);
  const responseText = await response.text();
  const data = responseText
    .split(/\r?\n/)
    .find((line) => line.startsWith("data: "));
  return JSON.parse(
    data === undefined ? responseText : data.slice("data: ".length),
  ) as ToolCallResult;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  token = tokenA,
) {
  return callMcp("tools/call", { name, arguments: args }, token);
}

function getToolErrorMessage(response: ToolCallResult) {
  return [
    response.error?.message,
    ...(response.result?.content ?? []).map(({ text }) => text),
  ].filter((message): message is string => typeof message === "string")
    .join("\n");
}

async function getCustomerOrderCounts(customerId: string) {
  return withTestTenant(orgA, async (client) => {
    const result = await client.query<{
      order_count: number;
      item_count: number;
    }>(
      `SELECT
         (SELECT count(*)::integer FROM sales.orders
          WHERE org_id = $1 AND customer_id = $2) AS order_count,
         (SELECT count(*)::integer
          FROM sales.order_items AS items
          JOIN sales.orders AS orders
            ON orders.org_id = items.org_id
           AND orders.order_id = items.order_id
          WHERE orders.org_id = $1 AND orders.customer_id = $2) AS item_count`,
      [orgA, customerId],
    );
    return result.rows[0];
  });
}

describe("sales data tools", () => {
  it("registers the sales tools and no legacy note tools", async () => {
    const response = await callMcp("tools/list");
    const tools = response.result?.tools;

    expect(tools?.map(({ name }) => name)).toEqual(
      expect.arrayContaining([
        "describe_schema",
        "answer_business_question",
        "compare_designs",
        "list_orders",
        "get_sales_summary",
        "create_order",
        "search_sales_policy",
        "find_products",
        "add_policy_document",
      ]),
    );
    const names = tools?.map(({ name }) => name) ?? [];
    for (const obsoleteName of ["list_notes", "get_note", "create_note", "delete_note"]) {
      expect(names).not.toContain(obsoleteName);
    }
    const readOnlyTools = [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
      "search_sales_policy",
      "find_products",
    ];
    for (const tool of tools ?? []) {
      if (readOnlyTools.includes(tool.name)) {
        expect(tool.annotations?.readOnlyHint).toBe(true);
      }
    }
    expect(tools?.find(({ name }) => name === "create_order")?.annotations)
      .toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      });
    expect(tools?.find(({ name }) => name === "add_policy_document")?.annotations)
      .toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      });
  });

  it("describes only the five sales tables with their keys and relationships", async () => {
    const result = await callTool("describe_schema", {});
    expect(result.result?.isError).not.toBe(true);
    const tables = result.result?.structuredContent?.tables as
      | { table_name: string; columns: unknown[]; primary_key: string[]; foreign_keys: unknown[] }[]
      | undefined;
    expect(tables?.map(({ table_name }) => table_name).sort()).toEqual([
      "categories",
      "customers",
      "order_items",
      "orders",
      "products",
    ]);
    expect(tables?.every(({ columns, primary_key }) => columns.length > 0 && primary_key.length > 0)).toBe(true);
    expect(tables?.find(({ table_name }) => table_name === "order_items")?.foreign_keys.length).toBe(2);
    const productColumns = (
      tables?.find(({ table_name }) => table_name === "products")?.columns ?? []
    ) as { name: string }[];
    const productColumnNames = productColumns.map(({ name }) => name);
    expect(productColumnNames).toContain("description");
    expect(productColumnNames).not.toContain("description_embedding");
  });

  it("enables forced tenant policies on every business table", async () => {
    const result = await withTestTenant(orgA, (client) =>
      client.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        policyname: string | null;
        command: string | null;
        roles: string[] | null;
        using_expression: string | null;
        check_expression: string | null;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
                p.policyname, p.cmd AS command, p.roles::text[] AS roles,
                p.qual AS using_expression, p.with_check AS check_expression
         FROM pg_class AS c
         JOIN pg_namespace AS n ON n.oid = c.relnamespace
         LEFT JOIN pg_policies AS p
           ON p.schemaname = n.nspname
          AND p.tablename = c.relname
          AND p.policyname = 'tenant_isolation'
         WHERE n.nspname = 'sales'
           AND c.relname = ANY($1)
         ORDER BY c.relname`,
        [[
          "categories",
          "products",
          "customers",
          "orders",
          "order_items",
        ]],
      ),
    );

    expect(result.rows).toHaveLength(5);
    for (const table of result.rows) {
      expect(table.relrowsecurity).toBe(true);
      expect(table.relforcerowsecurity).toBe(true);
      expect(table.policyname).toBe("tenant_isolation");
      expect(table.command).toBe("ALL");
      expect(table.roles).toEqual(["public"]);
      expect(table.using_expression).toContain("org_id");
      expect(table.using_expression).toContain(
        "current_setting('app.tenant_id'",
      );
      expect(table.check_expression).toBe(table.using_expression);
    }
  });

  it.each(businessQuestions)(
    "returns rows for the fixed %s question against real Postgres",
    async (question) => {
      const result = await callTool("answer_business_question", { question });
      expect(result.result?.isError).not.toBe(true);
      expect(result.result?.structuredContent?.description).toEqual(expect.any(String));
      expect(result.result?.structuredContent?.rows).toEqual(
        expect.arrayContaining([expect.any(Object)]),
      );
    },
  );

  it("does not show one organization's products to another", async () => {
    const fromA = await callTool("answer_business_question", {
      question: "top_products",
    }, tokenA);
    const fromB = await callTool("answer_business_question", {
      question: "top_products",
    }, tokenB);
    const rowsA = fromA.result?.structuredContent?.rows as
      | { product_name: string }[]
      | undefined;
    const rowsB = fromB.result?.structuredContent?.rows as
      | { product_name: string }[]
      | undefined;

    expect(rowsA?.map(({ product_name }) => product_name)).toContain(
      `Integration Product ${suffixA}`,
    );
    expect(rowsA?.map(({ product_name }) => product_name)).not.toContain(
      `Integration Product ${suffixB}`,
    );
    expect(rowsB?.map(({ product_name }) => product_name)).toContain(
      `Integration Product ${suffixB}`,
    );
    expect(rowsB?.map(({ product_name }) => product_name)).not.toContain(
      `Integration Product ${suffixA}`,
    );
  });

  it("labels the normalized side of design comparisons as demo data", async () => {
    const result = await callTool("compare_designs", {
      question: "revenue_by_customer_city",
    });
    expect(result.result?.isError).not.toBe(true);
    expect(result.result?.structuredContent?.normalized_org_id).toBe(orgA);
    expect(result.result?.structuredContent?.description).toContain("your company");
  });

  it("pages through orders with filters and tenant isolation", async () => {
    const page1 = await callTool("list_orders", {
      customer: `Customer ${suffixA}`,
      limit: 1,
    }, tokenA);
    expect(page1.result?.isError).not.toBe(true);
    const orders1 = page1.result?.structuredContent?.orders as
      | { id: string; order_date: string; customer_name: string; total: string }[]
      | undefined;
    const nextCursor = page1.result?.structuredContent?.next_cursor as string | null | undefined;
    expect(orders1).toHaveLength(1);
    expect(orders1?.[0].id).toBe(`order-${suffixA}-2`);
    expect(typeof nextCursor).toBe("string");

    const page2 = await callTool("list_orders", {
      customer: `Customer ${suffixA}`,
      limit: 1,
      cursor: nextCursor ?? undefined,
    }, tokenA);
    expect(page2.result?.isError).not.toBe(true);
    const orders2 = page2.result?.structuredContent?.orders as
      | { id: string }[]
      | undefined;
    expect(orders2).toHaveLength(1);
    expect(orders2?.[0].id).toBe(`order-${suffixA}-1`);
    expect(page2.result?.structuredContent?.next_cursor).toBeNull();

    const foreignFilter = await callTool("list_orders", {
      customer: `Customer ${suffixB}`,
    }, tokenA);
    expect(foreignFilter.result?.isError).not.toBe(true);
    expect(foreignFilter.result?.structuredContent?.orders).toEqual([]);
  });

  it("summarizes sales by month, product, and customer", async () => {
    const monthly = await callTool("get_sales_summary", {
      group_by: "month",
      date_from: "2026-01-01",
      date_to: "2026-12-31",
    }, tokenA);
    expect(monthly.result?.isError).not.toBe(true);
    const monthRows = monthly.result?.structuredContent?.rows as
      | { key: string; label: string; revenue: string; order_count: number }[]
      | undefined;
    expect(monthRows?.map((r) => r.label)).toEqual(
      expect.arrayContaining(["2026-03", "2026-05"]),
    );

    const byProduct = await callTool("get_sales_summary", {
      group_by: "product",
    }, tokenA);
    expect(byProduct.result?.isError).not.toBe(true);
    expect(byProduct.result?.structuredContent?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: `Integration Product ${suffixA}` }),
      ]),
    );

    const byCustomer = await callTool("get_sales_summary", {
      group_by: "customer",
    }, tokenA);
    expect(byCustomer.result?.isError).not.toBe(true);
    expect(byCustomer.result?.structuredContent?.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ label: `Customer ${suffixA}` }),
      ]),
    );
  });
});

describe("create_order tool", () => {
  const customerId = `customer-${suffixA}`;
  const productId = `product-${suffixA}`;

  it("creates an order using the current product price", async () => {
    const result = await callTool("create_order", {
      customer_id: customerId,
      items: [{ product_id: productId, quantity: 3 }],
    });
    expect(result.error).toBeUndefined();
    expect(result.result?.isError).not.toBe(true);

    const orderId = result.result?.structuredContent?.order_id;
    expect(typeof orderId).toBe("string");
    if (typeof orderId !== "string") {
      throw new Error("create_order did not return an order_id.");
    }

    const savedItems = await withTestTenant(orgA, (client) =>
      client.query<{
        customer_id: string;
        product_id: string;
        quantity: number;
        unit_price: string;
      }>(
        `SELECT orders.customer_id, items.product_id, items.quantity,
                items.unit_price::text AS unit_price
         FROM sales.orders AS orders
         JOIN sales.order_items AS items
           ON items.org_id = orders.org_id
          AND items.order_id = orders.order_id
         WHERE orders.org_id = $1 AND orders.order_id = $2`,
        [orgA, orderId],
      ),
    );
    expect(savedItems.rows).toEqual([{
      customer_id: customerId,
      product_id: productId,
      quantity: 3,
      unit_price: "100.00",
    }]);
  });

  it("rejects a quantity outside the allowed range", async () => {
    const result = await callTool("create_order", {
      customer_id: customerId,
      items: [{ product_id: productId, quantity: 0 }],
    });

    expect(getToolErrorMessage(result)).toContain(
      "quantity must be an integer from 1 to 1000",
    );
  });

  it("reports an unknown product without creating an order", async () => {
    const before = await getCustomerOrderCounts(customerId);
    const result = await callTool("create_order", {
      customer_id: customerId,
      items: [{ product_id: `missing-${crypto.randomUUID()}`, quantity: 1 }],
    });
    const after = await getCustomerOrderCounts(customerId);

    expect(getToolErrorMessage(result)).toContain("Resource not found");
    expect(after.order_count).toBe(before.order_count);
  });

  it("uses the same not-found response for missing and foreign customers", async () => {
    const foreign = await callTool("create_order", {
      customer_id: `customer-${suffixB}`,
      items: [{ product_id: productId, quantity: 1 }],
    });
    const missing = await callTool("create_order", {
      customer_id: `missing-${crypto.randomUUID()}`,
      items: [{ product_id: productId, quantity: 1 }],
    });

    expect(foreign.result).toEqual(missing.result);
  });

  it("uses the same not-found response for missing and foreign products", async () => {
    const foreign = await callTool("create_order", {
      customer_id: customerId,
      items: [{ product_id: `product-${suffixB}`, quantity: 1 }],
    });
    const missing = await callTool("create_order", {
      customer_id: customerId,
      items: [{ product_id: `missing-${crypto.randomUUID()}`, quantity: 1 }],
    });

    expect(foreign.result).toEqual(missing.result);
  });

  it("rolls back the order header when a later item is invalid", async () => {
    const before = await getCustomerOrderCounts(customerId);
    const result = await callTool("create_order", {
      customer_id: customerId,
      items: [
        { product_id: productId, quantity: 1 },
        { product_id: `missing-${crypto.randomUUID()}`, quantity: 1 },
      ],
    });
    const after = await getCustomerOrderCounts(customerId);

    expect(getToolErrorMessage(result)).toContain("Resource not found");
    expect(after).toEqual(before);
  });
});

describe("MCP authentication and membership", () => {
  it("rejects calls without a bearer token", async () => {
    const response = await fetchMcp("tools/list");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("does not query sales data for a user who is no longer a member", async () => {
    const outsiderToken = await createAccessToken(userA, `unjoined-${crypto.randomUUID()}`);
    const response = await fetchMcp(
      "tools/call",
      { name: "answer_business_question", arguments: { question: "top_products" } },
      outsiderToken,
    );
    // The tenant gate refuses the request before any tool or query runs.
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("Forbidden (403)");
  });

  it("ignores or rejects sales tool arguments that name another company", async () => {
    const answer = await callTool("answer_business_question", {
      question: "top_products",
      org_id: orgB,
      user_id: userB,
    }, tokenA);
    if (answer.result?.isError !== true && answer.error === undefined) {
      const names = (answer.result?.structuredContent?.rows as { product_name: string }[])
        .map(({ product_name }) => product_name);
      expect(names).toContain(`Integration Product ${suffixA}`);
      expect(names).not.toContain(`Integration Product ${suffixB}`);
    }

    // create_order has a strict schema, so an extra company field is refused.
    const before = await getCustomerOrderCounts(`customer-${suffixA}`);
    const order = await callTool("create_order", {
      customer_id: `customer-${suffixA}`,
      items: [{ product_id: `product-${suffixA}`, quantity: 1 }],
      org_id: orgB,
    }, tokenA);
    expect(order.result?.isError === true || order.error !== undefined).toBe(true);
    expect(await getCustomerOrderCounts(`customer-${suffixA}`)).toEqual(before);
  });
});

describe("MCP OAuth pages", () => {
  it("serves the sign-in form", async () => {
    const response = await exports.default!.fetch(new Request(`${AUTH_ORIGIN}/sign-in`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('type="email"');
  });
});
