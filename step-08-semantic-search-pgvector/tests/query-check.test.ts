import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { createOrderQueries } from "../src/order-queries";
import {
  businessQueries,
  businessQuestions,
  comparisonQueries,
  comparisonQuestions,
  listOrdersSql,
} from "../src/queries";

const runId = crypto.randomUUID();
const orgA = `qcheck-org-a-${runId}`;
const orgB = `qcheck-org-b-${runId}`;
const suffixA = `qa-${runId}`;
const suffixB = `qb-${runId}`;

const fixtureIds = {
  a: {
    categoryId: `qcat-${suffixA}`,
    productId: `qprod-${suffixA}`,
    customerId: `qcust-${suffixA}`,
    orderId: `qord-${suffixA}`,
    email: `qcust-${suffixA}@example.test`,
  },
  b: {
    categoryId: `qcat-${suffixB}`,
    productId: `qprod-${suffixB}`,
    customerId: `qcust-${suffixB}`,
    orderId: `qord-${suffixB}`,
    email: `qcust-${suffixB}@example.test`,
  },
};

let owner: Client;

async function cleanupOrg(orgId: string) {
  await forTenant(owner, { orgId }, async (client) => {
    await client.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
  });
}

async function seedOrg(
  orgId: string,
  ids: typeof fixtureIds.a,
  label: string,
  unitPrice: string,
) {
  await forTenant(owner, { orgId }, async (client) => {
    await client.query(
      "INSERT INTO sales.categories (org_id, category_id, name) VALUES ($1, $2, $3)",
      [orgId, ids.categoryId, `QCategory ${label}`],
    );
    await client.query(
      `INSERT INTO sales.products (org_id, product_id, category_id, name, unit_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, ids.productId, ids.categoryId, `QProduct ${label}`, unitPrice],
    );
    await client.query(
      `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, ids.customerId, `QCustomer ${label}`, ids.email, `QCity ${label}`],
    );
    await client.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, DATE '2099-06-01'),
              ($1, $4, $3, DATE '2099-06-15')`,
      [orgId, `${ids.orderId}-1`, ids.customerId, `${ids.orderId}-2`],
    );
    await client.query(
      `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, 1, $3, 1, $4),
              ($1, $5, 1, $3, 2, $4)`,
      [orgId, `${ids.orderId}-1`, ids.productId, unitPrice, `${ids.orderId}-2`],
    );
  });
}

beforeAll(async () => {
  const ownerUrl = process.env.OWNER_DEV_URL;
  if (!ownerUrl) {
    throw new Error("Set OWNER_DEV_URL in the test process environment.");
  }

  owner = new Client({ connectionString: ownerUrl });
  await owner.connect();

  const role = await owner.query<{ rolbypassrls: boolean }>(
    "SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user",
  );
  if (!role.rows[0]?.rolbypassrls) {
    throw new Error("OWNER_DEV_URL must connect as a role that bypasses RLS.");
  }

  await seedOrg(orgA, fixtureIds.a, suffixA, "100.00");
  await seedOrg(orgB, fixtureIds.b, suffixB, "500.00");
}, 30_000);

afterAll(async () => {
  try {
    if (owner) {
      await cleanupOrg(orgA);
      await cleanupOrg(orgB);
    }
  } finally {
    await owner?.end();
  }
}, 30_000);

describe("explicit SQL org_id filters without RLS protection", () => {
  it("returns only company A rows when every tool query runs as OWNER_DEV_URL (bypassing RLS)", async () => {
    await forTenant(owner, { orgId: orgA }, async (client) => {
      for (const question of businessQuestions) {
        const result = await client.query(businessQueries[question].sql, [
          orgA,
          "2099-01-01",
          "2099-12-31",
          50,
        ]);
        const serialized = JSON.stringify(result.rows);
        expect(serialized, `businessQueries.${question} leaked orgB`).not.toContain(suffixB);
        expect(serialized, `businessQueries.${question} leaked orgB`).not.toContain(orgB);

        if (question === "monthly_revenue") {
          expect(result.rows).toEqual([
            { month: "2099-06-01", revenue: "300.00", order_count: "2" },
          ]);
        } else if (question === "orders_per_month") {
          expect(result.rows).toEqual([{ month: "2099-06-01", order_count: "2" }]);
        } else if (question === "average_order_value") {
          expect(Number(result.rows[0]?.order_count)).toBe(2);
          expect(Number(result.rows[0]?.average_order_value)).toBe(150);
        } else if (question === "slowest_products") {
          expect(result.rows).toEqual([
            {
              product_id: fixtureIds.a.productId,
              product_name: `QProduct ${suffixA}`,
              units_sold: "3",
              revenue: "300.00",
            },
          ]);
        } else {
          expect(result.rows.length, `businessQueries.${question}`).toBeGreaterThan(0);
          expect(serialized, `businessQueries.${question} missing orgA`).toContain(suffixA);
        }
      }

      const orders = await client.query<{ id: string }>(listOrdersSql, [
        orgA,
        "2099-01-01",
        "2099-12-31",
        null,
        null,
        null,
        null,
        50,
      ]);
      expect(orders.rows.map((r) => r.id)).toEqual([
        `${fixtureIds.a.orderId}-2`,
        `${fixtureIds.a.orderId}-1`,
      ]);

      for (const question of comparisonQuestions) {
        const normalized = await client.query(
          comparisonQueries[question].normalizedSql,
          [orgA, "2099-01-01", "2100-01-01", 50],
        );
        const serialized = JSON.stringify(normalized.rows);
        expect(normalized.rows.length, `comparisonQueries.${question}`).toBeGreaterThan(0);
        expect(serialized, `comparisonQueries.${question} missing orgA`).toContain(suffixA);
        expect(serialized, `comparisonQueries.${question} leaked orgB`).not.toContain(suffixB);
      }

      const customer = await client.query(createOrderQueries.customer, [
        orgA,
        fixtureIds.b.customerId,
      ]);
      expect(customer.rowCount).toBe(0);

      const product = await client.query(createOrderQueries.product, [
        orgA,
        fixtureIds.b.productId,
      ]);
      expect(product.rowCount).toBe(0);

      const order = await client.query(createOrderQueries.readOrder, [
        orgA,
        `${fixtureIds.b.orderId}-1`,
      ]);
      expect(order.rowCount).toBe(0);
    });
  });

  it("includes an explicit org_id filter in every business SQL query", () => {
    const scopedQueries: { name: string; sql: string; requiredMatches?: string[] }[] = [
      ...businessQuestions.map((question) => ({
        name: `businessQueries.${question}`,
        sql: businessQueries[question].sql,
        requiredMatches:
          question === "slowest_products"
            ? ["orders.org_id = $1", "products.org_id = $1"]
            : ["org_id = $1"],
      })),
      { name: "listOrdersSql", sql: listOrdersSql },
      ...comparisonQuestions.map((question) => ({
        name: `comparisonQueries.${question}.normalizedSql`,
        sql: comparisonQueries[question].normalizedSql,
      })),
      { name: "createOrderQueries.customer", sql: createOrderQueries.customer },
      { name: "createOrderQueries.product", sql: createOrderQueries.product },
      { name: "createOrderQueries.readOrder", sql: createOrderQueries.readOrder },
    ];

    for (const query of scopedQueries) {
      for (const pattern of query.requiredMatches ?? ["org_id = $1"]) {
        expect(query.sql, `${query.name} is missing "${pattern}"`).toContain(pattern);
      }
    }
  });
});
