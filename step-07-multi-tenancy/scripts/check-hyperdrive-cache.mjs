import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const projectDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

async function main() {
  const config = await readFile(
    path.join(projectDirectory, "wrangler.jsonc"),
    "utf8",
  );
  const binding = /"binding"\s*:\s*"HYPERDRIVE"[\s\S]*?"id"\s*:\s*"([^"]+)"/.exec(
    config,
  );
  if (!binding) {
    throw new Error("HYPERDRIVE binding is missing from wrangler.jsonc.");
  }

  const wranglerPath = path.join(
    projectDirectory,
    "node_modules",
    "wrangler",
    "bin",
    "wrangler.js",
  );
  const result = spawnSync(
    process.execPath,
    [wranglerPath, "hyperdrive", "get", binding[1]],
    { cwd: projectDirectory, encoding: "utf8", windowsHide: true },
  );
  if (result.error || result.status !== 0) {
    throw new Error("Could not inspect the Hyperdrive config with Wrangler.");
  }

  const start = result.stdout.indexOf("{");
  const end = result.stdout.lastIndexOf("}");
  if (start < 0 || end < start) {
    throw new Error("Wrangler returned an unreadable Hyperdrive config.");
  }

  const remoteConfig = JSON.parse(result.stdout.slice(start, end + 1));
  if (remoteConfig.caching?.disabled !== true) {
    throw new Error("Hyperdrive query caching is not confirmed disabled.");
  }

  console.log("Hyperdrive query caching is disabled.");
}

main().catch((error) => {
  const message = error instanceof Error &&
      error.message.startsWith("HYPERDRIVE binding")
    ? error.message
    : error instanceof Error &&
        error.message.startsWith("Hyperdrive query caching")
      ? error.message
      : "Hyperdrive cache check failed.";
  console.error(message);
  process.exitCode = 1;
});
