import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const { Client } = pg;
const usage =
  'Usage: node --env-file=.env.migrate scripts/db.mjs ENV_VAR file path.sql\n' +
  '   or: node --env-file=.env.migrate scripts/db.mjs ENV_VAR sql "SELECT 1"';

async function main() {
  const [envVar, mode, ...args] = process.argv.slice(2);
  if (!envVar || !["file", "sql"].includes(mode)) {
    throw new Error(usage);
  }

  const connectionString = process.env[envVar];
  if (!connectionString) {
    throw new Error(`Missing ${envVar} in the process environment.`);
  }

  let sql;
  if (mode === "file") {
    if (args.length !== 1) throw new Error(usage);
    sql = await readFile(path.resolve(args[0]), "utf8");
  } else {
    if (args.length === 0) throw new Error(usage);
    sql = args.join(" ");
  }
  if (!sql.trim()) throw new Error("SQL input is empty.");

  const client = new Client({ connectionString });
  let result;
  let failure;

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

  if (failure) throw failure;
  console.log("OK");
  if (mode === "sql") console.table(result.rows);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`FAIL: ${message}`);
  process.exitCode = 1;
});
