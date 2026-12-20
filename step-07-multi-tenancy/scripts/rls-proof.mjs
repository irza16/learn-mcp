import pg from "pg";

const ORG = process.argv[2];
if (!ORG) {
  console.error("usage: node --env-file=.env.migrate scripts/rls-proof.mjs YOUR_ORG_ID");
  process.exit(1);
}

const c = new pg.Client({ connectionString: process.env.CONNECTOR_PROD_URL });
await c.connect();

async function inTx(label, fn) {
  try {
    await c.query("BEGIN");
    const out = await fn();
    console.log(label, "->", out);
  } catch (e) {
    console.log(label, "-> REFUSED:", e.message);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
  }
}

// 1. No company set: the connector must see nothing
await inTx("1. no company set, count orders", async () => {
  const r = await c.query("SELECT count(*)::int AS n FROM sales.orders");
  return r.rows[0].n + " rows (expected 0)";
});

// 2. My company set: I see only my rows
await inTx("2. my company set, count my orders", async () => {
  await c.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
  const r = await c.query("SELECT count(*)::int AS n FROM sales.orders");
  return r.rows[0].n + " rows (expected > 0)";
});

// 3. My company set: try to read the demo company's rows
await inTx("3. my company set, read demo's orders", async () => {
  await c.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
  const r = await c.query("SELECT count(*)::int AS n FROM sales.orders WHERE org_id = 'demo'");
  return r.rows[0].n + " rows (expected 0)";
});

// 4. My company set: try to move my order to demo (WITH CHECK must refuse)
await inTx("4. my company set, move my order to demo", async () => {
  await c.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
   const r = await c.query(
    "UPDATE sales.orders SET org_id = 'demo' WHERE ctid IN (SELECT ctid FROM sales.orders LIMIT 1)",
  );
  return "UPDATED " + r.rowCount + " row(s) (BAD: the write was allowed)";
});

console.log("(every step was rolled back, nothing changed)");
await c.end();   