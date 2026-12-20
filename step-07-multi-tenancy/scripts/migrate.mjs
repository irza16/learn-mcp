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

function getDatabaseUrlFromDevVars(contents) {
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?DATABASE_URL\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;

    const value = match[1];
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      return value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

async function getDatabaseUrl() {
  const environmentUrl = process.env.DATABASE_URL?.trim();
  if (environmentUrl) return environmentUrl;

  try {
    const devVars = await readFile(
      path.join(projectDirectory, ".dev.vars"),
      "utf8",
    );
    const devVarsUrl = getDatabaseUrlFromDevVars(devVars)?.trim();
    if (devVarsUrl) return devVarsUrl;
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? error.code
        : undefined;
    if (code !== "ENOENT") throw error;
  }

  throw new SafeInputError(
    "DATABASE_URL is required; set it in .dev.vars or the environment.",
  );
}

async function main() {
  const databaseUrl = await getDatabaseUrl();
  const migrationsDirectory = path.join(
    projectDirectory,
    "db",
    "migrations",
  );
  await mkdir(migrationsDirectory, { recursive: true });

  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((name) => /^\d+.*\.sql$/i.test(name))
    .sort((left, right) => {
      const leftNumber = BigInt(/^\d+/.exec(left)[0]);
      const rightNumber = BigInt(/^\d+/.exec(right)[0]);
      if (leftNumber < rightNumber) return -1;
      if (leftNumber > rightNumber) return 1;
      return left.localeCompare(right);
    });

  if (migrationFiles.length === 0) {
    console.log("No numbered SQL migration files found.");
    return;
  }

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", () => {
    console.error("Postgres migration client error.");
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const appliedResult = await client.query(
      "SELECT filename FROM schema_migrations",
    );
    const appliedFiles = new Set(
      appliedResult.rows.map((row) => row.filename),
    );
    let appliedCount = 0;

    for (const filename of migrationFiles) {
      if (appliedFiles.has(filename)) {
        continue;
      }

      const sql = await readFile(
        path.join(migrationsDirectory, filename),
        "utf8",
      );
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename) VALUES ($1)",
          [filename],
        );
        await client.query("COMMIT");
      } catch {
        try {
          await client.query("ROLLBACK");
        } catch {
          console.error("Could not roll back failed migration.");
        }
        throw new Error("Database migration failed.");
      }

      appliedFiles.add(filename);
      appliedCount += 1;
    }

    console.log(`Applied ${appliedCount} migration(s).`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  const message = error instanceof SafeInputError
    ? error.message
    : "Database migration failed.";
  console.error(message);
  process.exitCode = 1;
});
