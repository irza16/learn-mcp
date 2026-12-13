import type { Client } from "pg";

export type TenantContext = {
  orgId: string;
};

export async function forTenant<T>(
  client: Client,
  ctx: TenantContext,
  callback: (client: Client) => Promise<T>,
): Promise<T> {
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
}
