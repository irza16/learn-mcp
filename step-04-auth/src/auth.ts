import { createAuth } from "./auth-config";

export function createWorkerAuth(database: D1Database, secret: string | undefined) {
  return createAuth(database, secret, async (sessionId) => {
    const session = await database
      .prepare('SELECT "activeOrganizationId" FROM "session" WHERE "id" = ? LIMIT 1')
      .bind(sessionId)
      .first<{ activeOrganizationId: string | null }>();

    return session?.activeOrganizationId ?? null;
  });
}
