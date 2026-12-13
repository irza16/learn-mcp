import { env } from "cloudflare:workers";
import { Client } from "pg";
import { forTenant as runForTenant, type TenantContext } from "./tenant";

export type { TenantContext } from "./tenant";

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
    return await runForTenant(client, ctx, callback);
  } finally {
    await client.end();
  }
}
