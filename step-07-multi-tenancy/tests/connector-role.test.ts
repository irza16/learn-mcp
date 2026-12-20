import { Client } from "pg";
import { describe, expect, it } from "vitest";

type ConnectorRole = {
  rolname: string;
  rolbypassrls: boolean;
  rolsuper: boolean;
};

describe("connector role", () => {
  it("cannot bypass row-level security or act as a superuser", async () => {
    const connectorUrl = process.env.CONNECTOR_DEV_URL;
    const ownerUrl = process.env.OWNER_DEV_URL;
    if (!connectorUrl || !ownerUrl) {
      throw new Error(
        "Set CONNECTOR_DEV_URL and OWNER_DEV_URL in the test process environment.",
      );
    }

    const owner = new Client({ connectionString: ownerUrl });
    try {
      await owner.connect();
      const ownerResult = await owner.query<ConnectorRole>(
        `SELECT rolname, rolbypassrls, rolsuper
         FROM pg_roles
         WHERE rolname = $1`,
        ["connector"],
      );
      expect(ownerResult.rows).toHaveLength(1);
      expect(ownerResult.rows[0].rolbypassrls).toBe(false);
      expect(ownerResult.rows[0].rolsuper).toBe(false);
    } finally {
      await owner.end();
    }

    const connector = new Client({ connectionString: connectorUrl });
    try {
      await connector.connect();
      const connectorResult = await connector.query<ConnectorRole>(
        `SELECT rolname, rolbypassrls, rolsuper
         FROM pg_roles
         WHERE rolname = current_user`,
      );
      expect(connectorResult.rows).toHaveLength(1);
      expect(connectorResult.rows[0].rolname).toBe("connector");
      expect(connectorResult.rows[0].rolbypassrls).toBe(false);
      expect(connectorResult.rows[0].rolsuper).toBe(false);
    } finally {
      await connector.end();
    }
  }, 30_000);
});
