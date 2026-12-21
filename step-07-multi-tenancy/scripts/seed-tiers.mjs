import pg from "pg";

const { Client } = pg;
class SafeInputError extends Error {}

export const SHARED_COMPANY_ORG_ID = "org-shared-sample";
export const ENTERPRISE_COMPANY_ORG_ID = "org-enterprise-sample";

const sharedSeed = {
  orgId: SHARED_COMPANY_ORG_ID,
  tier: "shared",
  binding: "HYPERDRIVE",
  categories: [
    { id: "cat-shared-warehouse", name: "Warehouse Supplies" },
    { id: "cat-shared-packaging", name: "Packaging" },
  ],
  products: [
    {
      id: "prod-shared-pallet-wrap",
      categoryId: "cat-shared-warehouse",
      name: "Industrial Pallet Wrap",
      unitPrice: "45.00",
    },
    {
      id: "prod-shared-shipping-box",
      categoryId: "cat-shared-packaging",
      name: "Heavy-Duty Shipping Carton",
      unitPrice: "18.50",
    },
  ],
  customers: [
    {
      id: "cust-shared-harbor",
      name: "Harbor Freight Co",
      email: "orders@harbor-shared.example.test",
      city: "Lahore",
    },
  ],
  orders: [
    {
      id: "ord-shared-2026-001",
      customerId: "cust-shared-harbor",
      orderDate: "2026-02-10",
      items: [
        { lineNo: 1, productId: "prod-shared-pallet-wrap", quantity: 4, unitPrice: "45.00" },
        { lineNo: 2, productId: "prod-shared-shipping-box", quantity: 10, unitPrice: "18.50" },
      ],
    },
    {
      id: "ord-shared-2026-002",
      customerId: "cust-shared-harbor",
      orderDate: "2026-04-18",
      items: [
        { lineNo: 1, productId: "prod-shared-pallet-wrap", quantity: 6, unitPrice: "45.00" },
      ],
    },
  ],
};

const enterpriseSeed = {
  orgId: ENTERPRISE_COMPANY_ORG_ID,
  tier: "enterprise",
  binding: "HYPERDRIVE_ENTERPRISE",
  categories: [
    { id: "cat-ent-cold-chain", name: "Cold Chain Logistics" },
    { id: "cat-ent-automation", name: "Depot Automation" },
  ],
  products: [
    {
      id: "prod-ent-thermal-crate",
      categoryId: "cat-ent-cold-chain",
      name: "Insulated Thermal Crate",
      unitPrice: "320.00",
    },
    {
      id: "prod-ent-scanner-dock",
      categoryId: "cat-ent-automation",
      name: "RFID Scanner Dock",
      unitPrice: "780.00",
    },
  ],
  customers: [
    {
      id: "cust-ent-meridian",
      name: "Meridian Pharma Distribution",
      email: "procurement@meridian-enterprise.example.test",
      city: "Karachi",
    },
  ],
  orders: [
    {
      id: "ord-ent-2026-001",
      customerId: "cust-ent-meridian",
      orderDate: "2026-03-05",
      items: [
        { lineNo: 1, productId: "prod-ent-thermal-crate", quantity: 5, unitPrice: "320.00" },
        { lineNo: 2, productId: "prod-ent-scanner-dock", quantity: 2, unitPrice: "780.00" },
      ],
    },
    {
      id: "ord-ent-2026-002",
      customerId: "cust-ent-meridian",
      orderDate: "2026-06-12",
      items: [
        { lineNo: 1, productId: "prod-ent-thermal-crate", quantity: 8, unitPrice: "320.00" },
      ],
    },
  ],
};

async function setTenant(client, orgId) {
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

async function upsertCompanySales(client, fixture) {
  await setTenant(client, fixture.orgId);

  for (const category of fixture.categories) {
    await client.query(
      `INSERT INTO sales.categories (org_id, category_id, name)
       VALUES ($1, $2, $3)
       ON CONFLICT (org_id, category_id) DO UPDATE SET name = EXCLUDED.name`,
      [fixture.orgId, category.id, category.name],
    );
  }

  for (const product of fixture.products) {
    await client.query(
      `INSERT INTO sales.products (org_id, product_id, category_id, name, unit_price)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, product_id)
       DO UPDATE SET category_id = EXCLUDED.category_id,
                     name = EXCLUDED.name,
                     unit_price = EXCLUDED.unit_price`,
      [fixture.orgId, product.id, product.categoryId, product.name, product.unitPrice],
    );
  }

  for (const customer of fixture.customers) {
    await client.query(
      `INSERT INTO sales.customers (org_id, customer_id, name, email, city)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (org_id, customer_id)
       DO UPDATE SET name = EXCLUDED.name,
                     email = EXCLUDED.email,
                     city = EXCLUDED.city`,
      [fixture.orgId, customer.id, customer.name, customer.email, customer.city],
    );
  }

  for (const order of fixture.orders) {
    await client.query(
      `INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
       VALUES ($1, $2, $3, $4::date)
       ON CONFLICT (org_id, order_id)
       DO UPDATE SET customer_id = EXCLUDED.customer_id,
                     order_date = EXCLUDED.order_date`,
      [fixture.orgId, order.id, order.customerId, order.orderDate],
    );

    for (const item of order.items) {
      await client.query(
        `INSERT INTO sales.order_items
           (org_id, order_id, line_no, product_id, quantity, unit_price)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_no)
         DO UPDATE SET product_id = EXCLUDED.product_id,
                       quantity = EXCLUDED.quantity,
                       unit_price = EXCLUDED.unit_price`,
        [
          fixture.orgId,
          order.id,
          item.lineNo,
          item.productId,
          item.quantity,
          item.unitPrice,
        ],
      );
    }
  }
}

async function seedSharedDatabase(sharedOwnerUrl) {
  const client = new Client({ connectionString: sharedOwnerUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      // Register both companies in the shared routing directory (public.tenants).
      for (const fixture of [sharedSeed, enterpriseSeed]) {
        await setTenant(client, fixture.orgId);
        await client.query(
          `INSERT INTO public.tenants (org_id, tier, database_binding)
           VALUES ($1, $2, $3)
           ON CONFLICT (org_id)
           DO UPDATE SET tier = EXCLUDED.tier,
                         database_binding = EXCLUDED.database_binding`,
          [fixture.orgId, fixture.tier, fixture.binding],
        );
      }

      // Ensure the enterprise company has zero sales rows in the shared database.
      await setTenant(client, enterpriseSeed.orgId);
      await client.query("DELETE FROM sales.order_items WHERE org_id = $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.orders WHERE org_id = $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.products WHERE org_id = $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.customers WHERE org_id = $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.categories WHERE org_id = $1", [enterpriseSeed.orgId]);

      // Seed the shared company's sales rows in the shared database.
      await upsertCompanySales(client, sharedSeed);

      await client.query("COMMIT");
      console.log(
        `Shared database seeded: registered "${sharedSeed.orgId}" (shared) and "${enterpriseSeed.orgId}" (enterprise) in public.tenants, and loaded sample orders for "${sharedSeed.orgId}".`,
      );
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end();
  }
}

async function seedEnterpriseDatabase(enterpriseUrl) {
  const client = new Client({ connectionString: enterpriseUrl });
  await client.connect();
  try {
    await client.query("BEGIN");
    try {
      // Purge every other org_id (such as 'demo' or shared rows copied when
      // branching from step-07) so the dedicated enterprise database holds
      // ONLY the enterprise company's rows.
      await client.query("DELETE FROM sales.order_items WHERE org_id <> $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.orders WHERE org_id <> $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.products WHERE org_id <> $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.customers WHERE org_id <> $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM sales.categories WHERE org_id <> $1", [enterpriseSeed.orgId]);
      await client.query("DELETE FROM public.tenants WHERE org_id <> $1", [enterpriseSeed.orgId]);

      await setTenant(client, enterpriseSeed.orgId);
      await client.query(
        `INSERT INTO public.tenants (org_id, tier, database_binding)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id)
         DO UPDATE SET tier = EXCLUDED.tier,
                       database_binding = EXCLUDED.database_binding`,
        [enterpriseSeed.orgId, enterpriseSeed.tier, enterpriseSeed.binding],
      );

      await upsertCompanySales(client, enterpriseSeed);

      const distinctOrgs = await client.query(
        `SELECT DISTINCT org_id FROM (
           SELECT org_id FROM sales.categories
           UNION
           SELECT org_id FROM sales.products
           UNION
           SELECT org_id FROM sales.customers
           UNION
           SELECT org_id FROM sales.orders
           UNION
           SELECT org_id FROM sales.order_items
         ) AS all_orgs`,
      );
      const orgIds = distinctOrgs.rows.map((row) => row.org_id);
      if (orgIds.length !== 1 || orgIds[0] !== enterpriseSeed.orgId) {
        throw new Error(
          `Enterprise database must hold only "${enterpriseSeed.orgId}" rows, found: ${orgIds.join(", ")}`,
        );
      }

      await client.query("COMMIT");
      console.log(
        `Enterprise database seeded: holds only "${enterpriseSeed.orgId}" rows.`,
      );
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }
  } finally {
    await client.end();
  }
}

async function main() {
  const sharedOwnerUrl =
    process.env.OWNER_DEV_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!sharedOwnerUrl) {
    throw new SafeInputError(
      "OWNER_DEV_URL (or DATABASE_URL) is required in .env.migrate or the environment.",
    );
  }

  await seedSharedDatabase(sharedOwnerUrl);

  const enterpriseOwnerUrl = process.env.ENTERPRISE_OWNER_DEV_URL?.trim();
  const enterpriseConnectorUrl = process.env.ENTERPRISE_DEV_URL?.trim();
  if (enterpriseOwnerUrl) {
    await seedEnterpriseDatabase(enterpriseOwnerUrl);
  } else if (enterpriseConnectorUrl) {
    throw new SafeInputError(
      "ENTERPRISE_OWNER_DEV_URL is required in .env.migrate to purge inherited rows and seed the enterprise database (ENTERPRISE_DEV_URL uses connector).",
    );
  } else {
    console.log(
      "Note: ENTERPRISE_OWNER_DEV_URL not set yet; re-run npm run seed:tiers after creating step-07-enterprise to seed and isolate the enterprise database.",
    );
  }
}

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop());

if (isMain) {
  main().catch((error) => {
    const message =
      error instanceof SafeInputError
        ? error.message
        : error instanceof Error
          ? error.message
          : "Tier seeding failed.";
    console.error(message);
    process.exitCode = 1;
  });
}
