import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  schemaDescriptionSql,
} from "../src/queries";

const runId = crypto.randomUUID();
const orgA = `matrix-org-a-${runId}`;
const orgB = `matrix-org-b-${runId}`;
const suffixA = `a-${runId}`;
const suffixB = `b-${runId}`;

const fixtureIds = {
  a: {
    categoryId: `cat-${suffixA}`,
    productId: `prod-${suffixA}`,
    customerId: `cust-${suffixA}`,
    orderId: `ord-${suffixA}`,
    email: `cust-${suffixA}@example.test`,
  },
  b: {
    categoryId: `cat-${suffixB}`,
    productId: `prod-${suffixB}`,
    customerId: `cust-${suffixB}`,
    orderId: `ord-${suffixB}`,
    email: `cust-${suffixB}@example.test`,
  },
};

let owner: Client;
let connector: Client;

async function cleanupOrg(orgId: string) {
  await forTenant(owner, { orgId }, async (client) => {
    await client.query("DELETE FROM sales.order_items WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.orders WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.products WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.customers WHERE org_id = $1", [orgId]);
    await client.query("DELETE FROM sales.categories WHERE org_id = $1", [orgId]);
  });
}

async function seedOrg(orgId: string, ids: typeof fixtureIds.a, label: string) {
  await forTenant(owner, { orgId }, async (client) => {
    await client.query(
      "INSERT INTO sales.categories (org_id, category_id, name) VALUES ($1, $2, $3)",
      [orgId, ids.categoryId, `Category ${label}`],
    );
    await client.query(
      `INSERT INTO sales.products (org_id, product_id, category_id, name, unit_price)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, ids.productId, ids.categoryId, `Product ${label}`, "125.00"],
    );
    await client.query(
      `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, ids.customerId, `Customer ${label}`, ids.email, `City ${label}`],
    );
    await client.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, DATE '2099-04-15')`,
      [orgId, ids.orderId, ids.customerId],
    );
    await client.query(
      `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, 1, $3, 2, $4)`,
      [orgId, ids.orderId, ids.productId, "125.00"],
    );
  });
}

async function expectRlsRejection(operation: () => Promise<unknown>) {
  let caught: unknown;
  await forTenant(connector, { orgId: orgA }, async () => {
    try {
      await operation();
    } catch (error) {
      caught = error;
    }
  });
  expect(caught).toBeDefined();
  const code =
    caught && typeof caught === "object" && "code" in caught
      ? String(caught.code)
      : undefined;
  expect(code).toBe("42501");
}

async function listSourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listSourceFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

function findQueryCallsOutsideForTenant(source: string): number[] {
  const violations: number[] = [];
  let line = 1;
  let braceDepth = 0;
  let parenDepth = 0;
  let state: "code" | "single" | "double" | "template" | "lineComment" | "blockComment" = "code";
  const forTenantCallbackStack: { braceDepth: number }[] = [];
  let pendingForTenantCallParenDepth: number | null = null;

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === "\n") {
      line += 1;
      if (state === "lineComment") state = "code";
      continue;
    }

    if (state === "lineComment") continue;
    if (state === "blockComment") {
      if (ch === "*" && next === "/") {
        state = "code";
        i += 1;
      }
      continue;
    }
    if (state === "single") {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "'") {
        state = "code";
      }
      continue;
    }
    if (state === "double") {
      if (ch === "\\") {
        i += 1;
      } else if (ch === '"') {
        state = "code";
      }
      continue;
    }
    if (state === "template") {
      if (ch === "\\") {
        i += 1;
      } else if (ch === "`") {
        state = "code";
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      state = "lineComment";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "blockComment";
      i += 1;
      continue;
    }
    if (ch === "'") {
      state = "single";
      continue;
    }
    if (ch === '"') {
      state = "double";
      continue;
    }
    if (ch === "`") {
      state = "template";
      continue;
    }

    if (source.startsWith("forTenant(", i) && (i === 0 || !/[A-Za-z0-9_$]/.test(source[i - 1]))) {
      pendingForTenantCallParenDepth = parenDepth;
    }

    if (source.startsWith(".query(", i) || source.startsWith(".query<", i)) {
      if (
        forTenantCallbackStack.length === 0 &&
        pendingForTenantCallParenDepth === null
      ) {
        violations.push(line);
      }
    }

    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (
        pendingForTenantCallParenDepth !== null &&
        parenDepth === pendingForTenantCallParenDepth
      ) {
        pendingForTenantCallParenDepth = null;
      }
    } else if (ch === "{") {
      braceDepth += 1;
      if (pendingForTenantCallParenDepth !== null) {
        forTenantCallbackStack.push({ braceDepth });
        pendingForTenantCallParenDepth = null;
      }
    } else if (ch === "}") {
      const top = forTenantCallbackStack.at(-1);
      if (top && top.braceDepth === braceDepth) {
        forTenantCallbackStack.pop();
      }
      braceDepth -= 1;
    }
  }

  return violations;
}

beforeAll(async () => {
  const ownerUrl = process.env.OWNER_DEV_URL;
  const connectorUrl = process.env.CONNECTOR_DEV_URL;
  if (!ownerUrl || !connectorUrl) {
    throw new Error(
      "Set OWNER_DEV_URL and CONNECTOR_DEV_URL in the test process environment.",
    );
  }

  owner = new Client({ connectionString: ownerUrl });
  connector = new Client({ connectionString: connectorUrl });
  await Promise.all([owner.connect(), connector.connect()]);

  await seedOrg(orgA, fixtureIds.a, suffixA);
  await seedOrg(orgB, fixtureIds.b, suffixB);
}, 30_000);

afterAll(async () => {
  try {
    if (owner) {
      await cleanupOrg(orgA);
      await cleanupOrg(orgB);
    }
  } finally {
    await Promise.all([owner?.end(), connector?.end()]);
  }
}, 30_000);

describe("tenant isolation data matrix", () => {
  it("blocks reading, updating, deleting, and inserting company B rows across every business table", async () => {
    const readChecks = [
      { table: "sales.categories", sql: "SELECT org_id FROM sales.categories" },
      { table: "sales.products", sql: "SELECT org_id FROM sales.products" },
      { table: "sales.customers", sql: "SELECT org_id FROM sales.customers" },
      { table: "sales.orders", sql: "SELECT org_id FROM sales.orders" },
      { table: "sales.order_items", sql: "SELECT org_id FROM sales.order_items" },
    ];

    await forTenant(connector, { orgId: orgA }, async (client) => {
      for (const check of readChecks) {
        const filtered = await client.query<{ org_id: string }>(
          `${check.sql} WHERE org_id = $1`,
          [orgB],
        );
        expect(filtered.rows, `${check.table} filtered read`).toEqual([]);

        const allVisible = await client.query<{ org_id: string }>(check.sql);
        expect(
          allVisible.rows.every((row) => row.org_id === orgA),
          `${check.table} unfiltered read leaked foreign org_id`,
        ).toBe(true);
      }
    });

    const updateChecks = [
      {
        table: "sales.categories",
        sql: "UPDATE sales.categories SET name = 'tampered' WHERE org_id = $1",
      },
      {
        table: "sales.products",
        sql: "UPDATE sales.products SET unit_price = 999 WHERE org_id = $1",
      },
      {
        table: "sales.customers",
        sql: "UPDATE sales.customers SET city = 'tampered' WHERE org_id = $1",
      },
      {
        table: "sales.orders",
        sql: "UPDATE sales.orders SET order_date = DATE '2099-01-01' WHERE org_id = $1",
      },
      {
        table: "sales.order_items",
        sql: "UPDATE sales.order_items SET quantity = 99 WHERE org_id = $1",
      },
    ];

    await forTenant(connector, { orgId: orgA }, async (client) => {
      for (const check of updateChecks) {
        const updated = await client.query(check.sql, [orgB]);
        expect(updated.rowCount, `${check.table} update`).toBe(0);
      }
    });

    const moveOrgChecks = [
      "UPDATE sales.categories SET org_id = $1 WHERE org_id = $2",
      "UPDATE sales.products SET org_id = $1 WHERE org_id = $2",
      "UPDATE sales.customers SET org_id = $1 WHERE org_id = $2",
      "UPDATE sales.orders SET org_id = $1 WHERE org_id = $2",
      "UPDATE sales.order_items SET org_id = $1 WHERE org_id = $2",
    ];
    for (const sql of moveOrgChecks) {
      await expectRlsRejection(() => connector.query(sql, [orgB, orgA]));
    }

    const deleteChecks = [
      { table: "sales.order_items", sql: "DELETE FROM sales.order_items WHERE org_id = $1" },
      { table: "sales.orders", sql: "DELETE FROM sales.orders WHERE org_id = $1" },
      { table: "sales.products", sql: "DELETE FROM sales.products WHERE org_id = $1" },
      { table: "sales.customers", sql: "DELETE FROM sales.customers WHERE org_id = $1" },
      { table: "sales.categories", sql: "DELETE FROM sales.categories WHERE org_id = $1" },
    ];

    await forTenant(connector, { orgId: orgA }, async (client) => {
      for (const check of deleteChecks) {
        const deleted = await client.query(check.sql, [orgB]);
        expect(deleted.rowCount, `${check.table} delete`).toBe(0);
      }
    });

    const insertChecks: { table: string; sql: string; params: unknown[] }[] = [
      {
        table: "sales.categories",
        sql: "INSERT INTO sales.categories (org_id, category_id, name) VALUES ($1, $2, $3)",
        params: [orgB, `intrude-cat-${runId}`, `Intrude Category ${runId}`],
      },
      {
        table: "sales.products",
        sql: `INSERT INTO sales.products (org_id, product_id, category_id, name, unit_price)
              VALUES ($1, $2, $3, $4, 10)`,
        params: [orgB, `intrude-prod-${runId}`, fixtureIds.b.categoryId, `Intrude Product ${runId}`],
      },
      {
        table: "sales.customers",
        sql: `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
              VALUES ($1, $2, $3, $4, 'Intrude')`,
        params: [orgB, `intrude-cust-${runId}`, `Intrude Customer ${runId}`, `intrude-${runId}@example.test`],
      },
      {
        table: "sales.orders",
        sql: `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
              VALUES ($1, $2, $3, CURRENT_DATE)`,
        params: [orgB, `intrude-ord-${runId}`, fixtureIds.b.customerId],
      },
      {
        table: "sales.order_items",
        sql: `INSERT INTO sales.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
              VALUES ($1, $2, 2, $3, 1, 10)`,
        params: [orgB, fixtureIds.b.orderId, fixtureIds.b.productId],
      },
    ];

    for (const check of insertChecks) {
      await expectRlsRejection(() => connector.query(check.sql, check.params));
    }

    await forTenant(owner, { orgId: orgB }, async (client) => {
      const cat = await client.query<{ name: string }>(
        "SELECT name FROM sales.categories WHERE org_id = $1 AND category_id = $2",
        [orgB, fixtureIds.b.categoryId],
      );
      expect(cat.rows).toEqual([{ name: `Category ${suffixB}` }]);

      const items = await client.query<{ quantity: number }>(
        "SELECT quantity FROM sales.order_items WHERE org_id = $1 AND order_id = $2",
        [orgB, fixtureIds.b.orderId],
      );
      expect(items.rows).toEqual([{ quantity: 2 }]);
    });
  });

  it("keeps every tool query isolated to company A when running as A through forTenant", async () => {
    await forTenant(connector, { orgId: orgA }, async (client) => {
      const schema = await client.query<{ table_name: string }>(schemaDescriptionSql);
      expect(schema.rows.map((r) => r.table_name).sort()).toEqual([
        "categories",
        "customers",
        "order_items",
        "orders",
        "products",
      ]);

      for (const question of businessQuestions) {
        const query = businessQueries[question];
        const own = await client.query(query.sql, [orgA, "2099-01-01", "2099-12-31", 50]);
        expect(JSON.stringify(own.rows)).not.toContain(suffixB);
        expect(JSON.stringify(own.rows)).not.toContain(orgB);
      }

      const ownOrders = await client.query<{ id: string }>(listOrdersSql, [
        orgA,
        "2099-01-01",
        "2099-12-31",
        null,
        null,
        null,
        null,
        50,
      ]);
      expect(ownOrders.rows.map((r) => r.id)).toEqual([fixtureIds.a.orderId]);

      const filteredForeignCustomer = await client.query(listOrdersSql, [
        orgA,
        null,
        null,
        `Customer ${suffixB}`,
        null,
        null,
        null,
        50,
      ]);
      expect(filteredForeignCustomer.rows).toEqual([]);

      for (const summaryQuestion of ["monthly_revenue", "top_products", "best_customers"] as const) {
        const summary = await client.query(businessQueries[summaryQuestion].sql, [
          orgA,
          "2099-01-01",
          "2099-12-31",
          50,
        ]);
        expect(JSON.stringify(summary.rows)).not.toContain(suffixB);
        expect(JSON.stringify(summary.rows)).not.toContain(orgB);
      }

      for (const question of comparisonQuestions) {
        const normalizedOwn = await client.query(
          comparisonQueries[question].normalizedSql,
          [orgA, "2099-01-01", "2100-01-01", 50],
        );
        expect(JSON.stringify(normalizedOwn.rows)).not.toContain(suffixB);
        expect(JSON.stringify(normalizedOwn.rows)).not.toContain(orgB);
      }

      const foreignCustomerLookup = await client.query(createOrderQueries.customer, [
        orgA,
        fixtureIds.b.customerId,
      ]);
      expect(foreignCustomerLookup.rowCount).toBe(0);

      const foreignProductLookup = await client.query(createOrderQueries.product, [
        orgA,
        fixtureIds.b.productId,
      ]);
      expect(foreignProductLookup.rowCount).toBe(0);

      const foreignOrderLookup = await client.query(createOrderQueries.readOrder, [
        orgA,
        fixtureIds.b.orderId,
      ]);
      expect(foreignOrderLookup.rowCount).toBe(0);
    });

    await expectRlsRejection(() =>
      connector.query(createOrderQueries.insertOrder, [
        orgB,
        `intrude-tool-ord-${runId}`,
        fixtureIds.b.customerId,
      ])
    );

    await expectRlsRejection(() =>
      connector.query(createOrderQueries.insertItem, [
        orgB,
        fixtureIds.b.orderId,
        2,
        fixtureIds.b.productId,
        1,
        "125.00",
      ])
    );
  });

  it("requires every tool database query in src/ to run inside forTenant and nothing outside the router to touch Hyperdrive", async () => {
    const srcDirectory = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
    );
    const dbDirectory = path.join(srcDirectory, "db");
    const routerFile = path.join(dbDirectory, "router.ts");
    const allSourceFiles = await listSourceFiles(srcDirectory);

    expect(allSourceFiles).toContain(routerFile);
    for (const filePath of allSourceFiles) {
      if (filePath === routerFile) continue;
      const contents = await readFile(filePath, "utf8");
      const relative = path.relative(srcDirectory, filePath);
      expect(
        contents,
        `${relative} must not touch Hyperdrive bindings outside src/db/router.ts`,
      ).not.toMatch(/\bHYPERDRIVE(?:_ENTERPRISE)?\b|\bHyperdrive\b/);
    }

    for (const toolFile of [
      "index.ts",
      "queries.ts",
      "order-queries.ts",
      "order-cursor.ts",
    ]) {
      const contents = await readFile(path.join(srcDirectory, toolFile), "utf8");
      expect(
        contents,
        `${toolFile} must not know or check the tenant tier`,
      ).not.toMatch(/\.\s*tier\b|\{\s*[^}]*\btier\b[^}]*\}\s*=/);
    }

    const sourceFiles = allSourceFiles.filter(
      (filePath) => !filePath.startsWith(dbDirectory + path.sep),
    );

    for (const filePath of sourceFiles) {
      const contents = await readFile(filePath, "utf8");
      const relative = path.relative(srcDirectory, filePath);
      expect(contents, `${relative} must not import pg directly`).not.toMatch(
        /from\s+["']pg["']/,
      );
      expect(contents, `${relative} must not bypass forTenant via HYPERDRIVE`).not.toContain(
        "HYPERDRIVE",
      );
      expect(
        findQueryCallsOutsideForTenant(contents),
        `${relative} has a .query() call outside forTenant()`,
      ).toEqual([]);
    }

    const noTenantRead = await connector.query(
      "SELECT order_id FROM sales.orders WHERE org_id = $1",
      [orgA],
    );
    expect(noTenantRead.rows).toEqual([]);
  });
});
