import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const { Client } = pg;
class SafeInputError extends Error {}

const usage =
  'Usage: node --env-file=.env.migrate scripts/db.mjs ENV_VAR file path.sql\n' +
  '   or: node --env-file=.env.migrate scripts/db.mjs ENV_VAR sql "SELECT 1"';

async function main() {
  const [envVar, mode, ...args] = process.argv.slice(2);
  if (!envVar || !["file", "sql"].includes(mode)) {
    throw new SafeInputError(usage);
  }

  const connectionString = process.env[envVar];
  if (!connectionString) {
    throw new SafeInputError(`Missing ${envVar} in the process environment.`);
  }

  let sql;
  if (mode === "file") {
    if (args.length !== 1) throw new SafeInputError(usage);
    sql = await readFile(path.resolve(args[0]), "utf8");
  } else {
    if (args.length === 0) throw new SafeInputError(usage);
    sql = args.join(" ");
  }
  if (!sql.trim()) throw new SafeInputError("SQL input is empty.");

  const client = new Client({ connectionString });
  let failure;
  let result;

  try {
    await client.connect();
    result = await client.query(sql);
  } catch (error) {
    failure = error;
  } finally {
    try {
      await client.end();
    } catch (error) {
      if (!failure) failure = error;
    }
  }

  if (failure) throw new Error("Database operation failed.");
  if (mode === "sql" && Array.isArray(result?.rows) && result.rows.length > 0) {
    console.log(JSON.stringify(result.rows, null, 2));
  } else {
    console.log("OK");
  }
}

main().catch((error) => {
  const message = error instanceof SafeInputError
    ? error.message
    : "Database operation failed.";
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
});
