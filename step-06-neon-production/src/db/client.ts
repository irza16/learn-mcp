import { env } from "cloudflare:workers";
import { Client } from "pg";

export type TenantContext = {
  orgId: string;
};

export async function forTenant<T>(
  ctx: TenantContext,
  callback: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", () => {
    console.error("Neon Postgres client error.");
  });

  try {
    await client.connect();
    await client.query("BEGIN");
    try {
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true)",
        [ctx.orgId],
      );
      const result = await callback(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        console.error("Could not roll back tenant transaction.");
      }
      throw error;
    }
  } finally {
    await client.end();
  }
}
