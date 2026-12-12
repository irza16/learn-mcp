import { env } from "cloudflare:workers";
import { Client } from "pg";

export async function withDatabaseClient<T>(
  callback: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", (error: Error) => {
    console.error("Neon Postgres client error", error);
  });

  try {
    await client.connect();
    return await callback(client);
  } finally {
    await client.end();
  }
}
