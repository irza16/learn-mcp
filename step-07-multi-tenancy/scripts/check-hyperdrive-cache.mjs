import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const projectDirectory = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const PLACEHOLDER_ID = /^0+$/;

async function main() {
  const config = await readFile(
    path.join(projectDirectory, "cloudflare.config.ts"),
    "utf8",
  );
  const matches = [
    ...config.matchAll(
      /(\w+)\s*:\s*bindings\.hyperdrive\(\s*\{[\s\S]*?id\s*:\s*["']([^"']+)["']/g,
    ),
  ];
  if (matches.length === 0) {
    throw new Error("HYPERDRIVE binding is missing from cloudflare.config.ts.");
  }

  const cfBin = path.join(
    projectDirectory,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "cf.cmd" : "cf",
  );

  let checked = 0;
  for (const [, bindingName, id] of matches) {
    if (PLACEHOLDER_ID.test(id.replace(/-/g, ""))) {
      console.log(`Skipping placeholder Hyperdrive ID on ${bindingName}.`);
      continue;
    }

    const result = spawnSync(cfBin, ["hyperdrive", "get", id], {
      cwd: projectDirectory,
      encoding: "utf8",
      windowsHide: true,
      shell: process.platform === "win32",
    });
    if (result.error || result.status !== 0) {
      throw new Error(`Could not inspect ${bindingName} with cf.`);
    }

    const start = result.stdout.indexOf("{");
    const end = result.stdout.lastIndexOf("}");
    if (start < 0 || end < start) {
      throw new Error(`cf returned an unreadable config for ${bindingName}.`);
    }

    const remoteConfig = JSON.parse(result.stdout.slice(start, end + 1));
    if (remoteConfig.caching?.disabled !== true) {
      throw new Error(
        `Hyperdrive query caching is not confirmed disabled on ${bindingName}.`,
      );
    }
    checked += 1;
  }

  if (checked === 0) {
    throw new Error("HYPERDRIVE binding has only placeholder IDs.");
  }

  console.log(`Hyperdrive query caching is disabled on ${checked} binding(s).`);
}

main().catch((error) => {
  const message =
    error instanceof Error &&
    (error.message.startsWith("HYPERDRIVE binding") ||
      error.message.startsWith("Hyperdrive query caching"))
      ? error.message
      : "Hyperdrive cache check failed.";
  console.error(message);
  process.exitCode = 1;
});
