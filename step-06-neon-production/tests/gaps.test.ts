import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let owner: Client;
let connector: Client;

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
}, 30_000);

afterAll(async () => {
  await Promise.all([owner?.end(), connector?.end()]);
});

describe("protections outside row-level security", () => {
  it("uses separate owner and connector credentials for the same database", async () => {
    const [ownerIdentity, connectorIdentity] = await Promise.all([
      owner.query<{ current_user: string; current_database: string }>(
        "SELECT current_user, current_database()",
      ),
      connector.query<{ current_user: string; current_database: string }>(
        "SELECT current_user, current_database()",
      ),
    ]);

    expect(ownerIdentity.rows[0].current_user).not.toBe("connector");
    expect(connectorIdentity.rows[0].current_user).toBe("connector");
    expect(connectorIdentity.rows[0].current_database).toBe(
      ownerIdentity.rows[0].current_database,
    );
  });

  it("does not grant TRUNCATE on business tables to the connector", async () => {
    const result = await connector.query<{
      table_name: string;
      can_truncate: boolean;
    }>(
      `SELECT c.relname AS table_name,
              has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname = 'sales'
         AND c.relkind IN ('r', 'p')
       ORDER BY c.relname`,
    );

    expect(result.rows.length).toBeGreaterThan(0);
    expect(result.rows.every(({ can_truncate }) => !can_truncate)).toBe(true);
  });

  it("does not let the connector execute SECURITY DEFINER routines", async () => {
    const result = await connector.query<{ routine: string }>(
      `SELECT p.oid::regprocedure::text AS routine
       FROM pg_catalog.pg_proc AS p
       JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
       WHERE n.nspname <> 'information_schema'
         AND left(n.nspname, 3) <> 'pg_'
         AND has_schema_privilege(current_user, n.oid, 'USAGE')
         AND p.prosecdef
         AND has_function_privilege(current_user, p.oid, 'EXECUTE')`,
    );

    expect(result.rows).toEqual([]);
  });

  it("does not read owner-rights views or materialized views", async () => {
    const result = await connector.query<{ relation: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS relation
       FROM pg_catalog.pg_class AS c
       JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
       WHERE n.nspname <> 'information_schema'
         AND left(n.nspname, 3) <> 'pg_'
         AND has_schema_privilege(current_user, n.oid, 'USAGE')
         AND c.relkind IN ('v', 'm')
         AND (
           has_table_privilege(current_user, c.oid, 'SELECT')
           OR has_any_column_privilege(current_user, c.oid, 'SELECT')
         )
         AND (
           c.relkind = 'm'
           OR NOT (
             coalesce(c.reloptions, ARRAY[]::text[])
             @> ARRAY['security_invoker=true']
           )
         )`,
    );

    expect(result.rows).toEqual([]);
  });
});
