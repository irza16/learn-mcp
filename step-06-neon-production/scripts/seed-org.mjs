import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
class SafeInputError extends Error {}

const projectDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function getDatabaseUrlFromDevVars(contents) {
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;

    const value = match[1];
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      return value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

async function getDatabaseUrl() {
  const environmentUrl = process.env.DATABASE_URL?.trim();
  if (environmentUrl) return environmentUrl;

  try {
    const devVars = await readFile(
      path.join(projectDirectory, ".dev.vars"),
      "utf8",
    );
    const devVarsUrl = getDatabaseUrlFromDevVars(devVars)?.trim();
    if (devVarsUrl) return devVarsUrl;
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
    if (code !== "ENOENT") throw error;
  }

  throw new SafeInputError(
    "DATABASE_URL is required; set it in .dev.vars or the environment.",
  );
}

const copies = [
  {
    label: "categories",
    createTempSql: `
      CREATE TEMP TABLE seed_categories ON COMMIT DROP AS
      SELECT category_id, name
      FROM sales.categories
      WHERE org_id = current_setting('app.tenant_id', true)
    `,
    sql: `
      INSERT INTO sales.categories (org_id, category_id, name)
      SELECT $1, category_id, name FROM pg_temp.seed_categories
      ON CONFLICT DO NOTHING
    `,
  },
  {
    label: "products",
    createTempSql: `
      CREATE TEMP TABLE seed_products ON COMMIT DROP AS
      SELECT product_id, category_id, name, unit_price
      FROM sales.products
      WHERE org_id = current_setting('app.tenant_id', true)
    `,
    sql: `
      INSERT INTO sales.products (
        org_id, product_id, category_id, name, unit_price
      )
      SELECT $1, product_id, category_id, name, unit_price
      FROM pg_temp.seed_products
      ON CONFLICT DO NOTHING
    `,
  },
  {
    label: "customers",
    createTempSql: `
      CREATE TEMP TABLE seed_customers ON COMMIT DROP AS
      SELECT customer_id, name, email, city
      FROM sales.customers
      WHERE org_id = current_setting('app.tenant_id', true)
    `,
    sql: `
      INSERT INTO sales.customers (
        org_id, customer_id, name, email, city
      )
      SELECT $1, customer_id, name, email, city
      FROM pg_temp.seed_customers
      ON CONFLICT DO NOTHING
    `,
  },
  {
    label: "orders",
    createTempSql: `
      CREATE TEMP TABLE seed_orders ON COMMIT DROP AS
      SELECT order_id, customer_id, order_date
      FROM sales.orders
      WHERE org_id = current_setting('app.tenant_id', true)
    `,
    sql: `
      INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
      SELECT $1, order_id, customer_id, order_date FROM pg_temp.seed_orders
      ON CONFLICT DO NOTHING
    `,
  },
  {
    label: "order items",
    createTempSql: `
      CREATE TEMP TABLE seed_order_items ON COMMIT DROP AS
      SELECT order_id, line_no, product_id, quantity, unit_price
      FROM sales.order_items
      WHERE org_id = current_setting('app.tenant_id', true)
    `,
    sql: `
      INSERT INTO sales.order_items (
        org_id, order_id, line_no, product_id, quantity, unit_price
      )
      SELECT $1, order_id, line_no, product_id, quantity, unit_price
      FROM pg_temp.seed_order_items
      ON CONFLICT DO NOTHING
    `,
  },
];

async function setTenant(client, orgId) {
  await client.query(
    "SELECT set_config('app.tenant_id', $1, true)",
    [orgId],
  );
}

async function main() {
  const [orgId, ...extraArguments] = process.argv.slice(2);
  if (!orgId || !orgId.trim() || extraArguments.length > 0) {
    throw new SafeInputError("Usage: npm run seed:org -- <my_org_id>");
  }
  if (orgId === "demo") {
    throw new SafeInputError(
      "Refusing to seed the reserved demo company; choose another company.",
    );
  }

  const databaseUrl = await getDatabaseUrl();
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", () => {
    console.error("Postgres seed client error.");
  });

  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    await client.query("BEGIN");
    transactionOpen = true;

    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext($1)::bigint)",
      [orgId],
    );
    await setTenant(client, orgId);

    const existingOrgData = await client.query(
      `
        SELECT EXISTS (
          SELECT 1 FROM sales.categories WHERE org_id = $1
          UNION ALL
          SELECT 1 FROM sales.products WHERE org_id = $1
          UNION ALL
          SELECT 1 FROM sales.customers WHERE org_id = $1
          UNION ALL
          SELECT 1 FROM sales.orders WHERE org_id = $1
          UNION ALL
          SELECT 1 FROM sales.order_items WHERE org_id = $1
        ) AS present
      `,
      [orgId],
    );

    if (existingOrgData.rows[0].present) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      console.log("No data copied: target company already has sales data.");
      return;
    }

    await setTenant(client, "demo");
    const demoCounts = await client.query(`
      SELECT
        (SELECT count(*) FROM sales.categories
         WHERE org_id = current_setting('app.tenant_id', true)) AS categories,
        (SELECT count(*) FROM sales.products
         WHERE org_id = current_setting('app.tenant_id', true)) AS products,
        (SELECT count(*) FROM sales.customers
         WHERE org_id = current_setting('app.tenant_id', true)) AS customers,
        (SELECT count(*) FROM sales.orders
         WHERE org_id = current_setting('app.tenant_id', true)) AS orders,
        (SELECT count(*) FROM sales.order_items
         WHERE org_id = current_setting('app.tenant_id', true)) AS order_items
    `);
    const counts = demoCounts.rows[0];
    const emptyTables = Object.entries(counts)
      .filter(([, count]) => Number(count) === 0)
      .map(([table]) => table);
    if (emptyTables.length > 0) {
      throw new Error(
        `Cannot seed: demo data is missing from ${emptyTables.join(", ")}.`,
      );
    }

    for (const copy of copies) {
      await client.query(copy.createTempSql);
    }

    await setTenant(client, orgId);
    for (const copy of copies) {
      await client.query(copy.sql, [orgId]);
      console.log(`Copied ${copy.label}.`);
    }

    await client.query("COMMIT");
    transactionOpen = false;
    console.log("Demo sales data copied to target company.");
  } catch {
    if (transactionOpen) {
      try {
        await client.query("ROLLBACK");
      } catch {
        console.error("Could not roll back failed org seed.");
      }
    }
    throw new Error("Organization seed failed.");
  } finally {
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof SafeInputError
    ? error.message
    : "Organization seed failed.";
  console.error(message);
  process.exitCode = 1;
});
