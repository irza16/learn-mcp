import type { Client } from "pg";
import type { TenantContext } from "../tenant";

// Only the company is needed to scope a transaction; taking the full
// TenantContext type keeps callers from passing a hand-built company ID.
export type TenantScope = Pick<TenantContext, "orgId">;

export async function forTenant<T>(
  client: Client,
  ctx: TenantScope,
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
