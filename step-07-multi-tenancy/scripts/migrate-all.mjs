import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
class SafeInputError extends Error {}

const projectDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function listMigrationFiles(migrationsDirectory) {
  await mkdir(migrationsDirectory, { recursive: true });
  return (await readdir(migrationsDirectory))
    .filter((name) => /^\d+.*\.sql$/i.test(name))
    .sort((left, right) => {
      const leftNumber = BigInt(/^\d+/.exec(left)[0]);
      const rightNumber = BigInt(/^\d+/.exec(right)[0]);
      if (leftNumber < rightNumber) return -1;
      if (leftNumber > rightNumber) return 1;
      return left.localeCompare(right);
    });
}

function getConfiguredTargets() {
  const sharedOwnerUrl =
    process.env.OWNER_DEV_URL?.trim() || process.env.DATABASE_URL?.trim();
  if (!sharedOwnerUrl) {
    throw new SafeInputError(
      "OWNER_DEV_URL (or DATABASE_URL) is required in .env.migrate or the environment.",
    );
  }

  const targets = [
    { label: "shared (step-07)", connectionString: sharedOwnerUrl, mode: "owner" },
  ];

  const enterpriseOwnerUrl = process.env.ENTERPRISE_OWNER_DEV_URL?.trim();
  const enterpriseConnectorUrl = process.env.ENTERPRISE_DEV_URL?.trim();
  if (enterpriseOwnerUrl) {
    targets.push({
      label: "enterprise (step-07-enterprise)",
      connectionString: enterpriseOwnerUrl,
      mode: "owner",
    });
  } else if (enterpriseConnectorUrl) {
    targets.push({
      label: "enterprise (step-07-enterprise)",
      connectionString: enterpriseConnectorUrl,
      mode: "verify_or_owner",
    });
  }

  const sharedProdOwnerUrl = process.env.OWNER_PROD_URL?.trim();
  if (sharedProdOwnerUrl) {
    targets.push({
      label: "shared-prod",
      connectionString: sharedProdOwnerUrl,
      mode: "owner",
    });
  }

  const enterpriseProdOwnerUrl = process.env.ENTERPRISE_OWNER_PROD_URL?.trim();
  if (enterpriseProdOwnerUrl) {
    targets.push({
      label: "enterprise-prod",
      connectionString: enterpriseProdOwnerUrl,
      mode: "owner",
    });
  }

  return {
    targets,
    enterpriseConfigured: Boolean(enterpriseOwnerUrl || enterpriseConnectorUrl),
  };
}

async function migrateDatabase(target, migrationsDirectory, migrationFiles) {
  const client = new Client({ connectionString: target.connectionString });
  client.on("error", () => {
    console.error(`Postgres migration client error (${target.label}).`);
  });

  await client.connect();
  try {
    if (target.mode === "owner") {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          filename TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);
    }

    let appliedRows;
    try {
      const appliedResult = await client.query(
        "SELECT filename FROM schema_migrations",
      );
      appliedRows = appliedResult.rows;
    } catch {
      if (target.mode === "verify_or_owner") {
        throw new SafeInputError(
          "ENTERPRISE_OWNER_DEV_URL is required in .env.migrate to initialise schema_migrations and apply DDL migrations on step-07-enterprise.",
        );
      }
      throw new Error(`Could not read schema_migrations on ${target.label}.`);
    }

    const appliedFiles = new Set(appliedRows.map((row) => row.filename));
    const pendingFiles = migrationFiles.filter(
      (filename) => !appliedFiles.has(filename),
    );

    if (pendingFiles.length > 0 && target.mode === "verify_or_owner") {
      const roleCheck = await client.query(
        "SELECT rolsuper OR rolcreaterole AS can_ddl, current_user FROM pg_roles WHERE rolname = current_user",
      );
      const isConnector = roleCheck.rows[0]?.current_user === "connector";
      if (isConnector) {
        throw new SafeInputError(
          `Enterprise database has ${pendingFiles.length} pending migration(s) (${pendingFiles.join(", ")}), ` +
            "and ENTERPRISE_DEV_URL connects as connector. Set ENTERPRISE_OWNER_DEV_URL in .env.migrate to apply DDL.",
        );
      }
    }

    let appliedCount = 0;
    for (const filename of pendingFiles) {
      const sql = await readFile(
        path.join(migrationsDirectory, filename),
        "utf8",
      );
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING",
          [filename],
        );
        await client.query("COMMIT");
      } catch {
        try {
          await client.query("ROLLBACK");
        } catch {
          console.error(`Could not roll back failed migration on ${target.label}.`);
        }
        throw new Error(`Migration ${filename} failed on ${target.label}.`);
      }

      appliedCount += 1;
    }

    console.log(
      `${target.label}: applied ${appliedCount} migration(s) (${migrationFiles.length} total recorded).`,
    );
  } finally {
    await client.end();
  }
}

async function main() {
  const migrationsDirectory = path.join(projectDirectory, "db", "migrations");
  const migrationFiles = await listMigrationFiles(migrationsDirectory);
  if (migrationFiles.length === 0) {
    console.log("No numbered SQL migration files found.");
    return;
  }

  const { targets, enterpriseConfigured } = getConfiguredTargets();
  for (const target of targets) {
    await migrateDatabase(target, migrationsDirectory, migrationFiles);
  }

  if (!enterpriseConfigured) {
    console.log(
      "Note: ENTERPRISE_OWNER_DEV_URL / ENTERPRISE_DEV_URL not set yet; re-run npm run migrate:all after creating step-07-enterprise.",
    );
  }
}

main().catch((error) => {
  const message =
    error instanceof SafeInputError
      ? error.message
      : error instanceof Error
        ? error.message
        : "Multi-tenant database migration failed.";
  console.error(message);
  process.exitCode = 1;
});
