import pg from "pg";

const [from, to] = process.argv.slice(2);
if (!from || !to) {
  console.error("usage: node --env-file=.env.migrate scripts/move-org.mjs FROM_ORG TO_ORG");
  process.exit(1);
}

const c = new pg.Client({ connectionString: process.env.OWNER_PROD_URL });
await c.connect();
try {
  const r = await c.query(
    `WITH oi AS (UPDATE sales.order_items SET org_id = $2 WHERE org_id = $1 RETURNING 1),
          o  AS (UPDATE sales.orders      SET org_id = $2 WHERE org_id = $1 RETURNING 1),
          cu AS (UPDATE sales.customers   SET org_id = $2 WHERE org_id = $1 RETURNING 1),
          p  AS (UPDATE sales.products    SET org_id = $2 WHERE org_id = $1 RETURNING 1),
          ca AS (UPDATE sales.categories  SET org_id = $2 WHERE org_id = $1 RETURNING 1)
     SELECT (SELECT count(*) FROM oi) AS order_items,
            (SELECT count(*) FROM o)  AS orders,
            (SELECT count(*) FROM cu) AS customers,
            (SELECT count(*) FROM p)  AS products,
            (SELECT count(*) FROM ca) AS categories`,
    [from, to],
  );
  console.table(r.rows);
  console.log("OK");
} catch (e) {
  console.error("FAIL:", e.message);
  if (e.detail) console.error("DETAIL:", e.detail);
  if (e.constraint) console.error("CONSTRAINT:", e.constraint);
  process.exitCode = 1;
} finally {
  await c.end();
}