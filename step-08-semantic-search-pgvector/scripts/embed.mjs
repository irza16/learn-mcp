import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;
const BATCH_SIZE = 20;

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const policiesDir = path.join(projectDir, "policies");

const DOCUMENT_TITLES = {
  "discounts.md": "Discounts Policy",
  "returns.md": "Returns Policy",
  "credit-terms.md": "Credit Terms Policy",
};

class SafeInputError extends Error {}

function parseEnvFile(contents) {
  const vars = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1];
    let value = match[2].trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    vars[key] = value;
  }
  return vars;
}

async function loadEnvFile(filename) {
  const filePath = path.join(projectDir, filename);
  try {
    const contents = await readFile(filePath, "utf8");
    const parsed = parseEnvFile(contents);
    for (const [key, value] of Object.entries(parsed)) {
      if (!process.env[key]?.trim() && value.length > 0) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

function validateVectors(vectors, expectedCount) {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(
      `Workers AI ${EMBEDDING_MODEL} returned ${Array.isArray(vectors) ? vectors.length : typeof vectors} vectors, expected ${expectedCount}.`,
    );
  }
  for (let i = 0; i < vectors.length; i++) {
    const vec = vectors[i];
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(
        `Embedding vector ${i} has length ${Array.isArray(vec) ? vec.length : typeof vec}, expected ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    for (let j = 0; j < EMBEDDING_DIMENSIONS; j++) {
      if (typeof vec[j] !== "number" || !Number.isFinite(vec[j])) {
        throw new Error(`Embedding vector ${i} has a non-finite number at index ${j}.`);
      }
    }
  }
  return vectors;
}

function toVectorLiteral(vector) {
  return `[${vector.join(",")}]`;
}

async function embedBatchWithWorkersAi(texts, { accountId, apiToken }) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${EMBEDDING_MODEL}`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ text: texts }),
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.success) {
    const errorMsg =
      payload?.errors?.map((e) => e.message).join("; ") ||
      `HTTP ${response.status} ${response.statusText}`;
    throw new Error(`Workers AI request failed: ${errorMsg}`);
  }

  return validateVectors(payload?.result?.data, texts.length);
}

async function embedAll(texts, credentials) {
  const results = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const slice = texts.slice(i, i + BATCH_SIZE);
    const vectors = await embedBatchWithWorkersAi(slice, credentials);
    results.push(...vectors);
  }
  return results;
}

export function parsePolicyRules(contents, filePath = "<input>") {
  const passages = [];
  const lines = contents.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    // Skip Markdown headings (# Title, ## Section, etc.) so only rules become passages.
    if (/^#{1,6}(?:\s|$)/.test(trimmed)) continue;

    const cleaned = trimmed.replace(/^(?:\d+[.)]|[-*])\s+/, "").trim();
    if (!cleaned) continue;

    passages.push({
      line: i + 1,
      content: cleaned,
    });
  }
  if (passages.length === 0) {
    throw new SafeInputError(`Policy file ${filePath} has no rules.`);
  }
  return passages;
}

async function loadPoliciesForOrg(client, orgId, credentials) {
  const orgPolicyDir = path.join(policiesDir, orgId);
  let files;
  try {
    files = (await readdir(orgPolicyDir))
      .filter((name) => name.endsWith(".md"))
      .sort();
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }

  let totalPassages = 0;
  for (const filename of files) {
    const filePath = path.join(orgPolicyDir, filename);
    const raw = await readFile(filePath, "utf8");
    const passages = parsePolicyRules(raw, filePath);
    const vectors = await embedAll(
      passages.map((p) => p.content),
      credentials,
    );
    const title =
      DOCUMENT_TITLES[filename] ??
      filename.replace(/\.md$/i, "").replace(/[-_]+/g, " ");

    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
         VALUES ($1, $2, $3, now())
         ON CONFLICT (org_id, document_id)
         DO UPDATE SET title = EXCLUDED.title, updated_at = now()`,
        [orgId, filename, title],
      );
      await client.query(
        `DELETE FROM public.policy_passages
         WHERE org_id = $1 AND document_id = $2`,
        [orgId, filename],
      );
      for (let i = 0; i < passages.length; i++) {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [
            orgId,
            filename,
            passages[i].line,
            passages[i].content,
            toVectorLiteral(vectors[i]),
          ],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    totalPassages += passages.length;
  }

  return totalPassages;
}

async function embedProductsForAllOrgs(client, label, credentials) {
  const orgsResult = await client.query(
    `SELECT DISTINCT org_id FROM sales.products ORDER BY org_id`,
  );
  const orgIds = orgsResult.rows.map((r) => r.org_id);
  let totalUpdated = 0;

  for (const orgId of orgIds) {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const productsResult = await client.query(
        `SELECT product_id, name, description
         FROM sales.products
         WHERE org_id = $1
         ORDER BY product_id`,
        [orgId],
      );
      const products = productsResult.rows;
      for (const product of products) {
        if (!product.description || product.description.trim().length === 0) {
          throw new SafeInputError(
            `${label}: product ${product.product_id} (org ${orgId}) has a NULL or empty description.`,
          );
        }
      }

      const texts = products.map((p) => `${p.name}: ${p.description}`);
      const vectors = await embedAll(texts, credentials);

      for (let i = 0; i < products.length; i++) {
        await client.query(
          `UPDATE sales.products
           SET description_embedding = $1::vector
           WHERE org_id = $2 AND product_id = $3`,
          [toVectorLiteral(vectors[i]), orgId, products[i].product_id],
        );
      }
      await client.query("COMMIT");
      totalUpdated += products.length;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  return { orgIds, totalUpdated };
}

async function reportDatabaseStatus(client, label) {
  const passagesByOrg = await client.query(
    `SELECT org_id, count(*)::int AS passage_count
     FROM public.policy_passages
     GROUP BY org_id
     ORDER BY org_id`,
  );
  const productsSummary = await client.query(
    `SELECT count(*)::int AS total_products,
            count(*) FILTER (WHERE description_embedding IS NULL)::int AS null_embeddings
     FROM sales.products`,
  );
  const productsByOrg = await client.query(
    `SELECT org_id,
            count(*)::int AS total_products,
            count(*) FILTER (WHERE description_embedding IS NULL)::int AS null_embeddings
     FROM sales.products
     GROUP BY org_id
     ORDER BY org_id`,
  );

  console.log(`\n=== ${label} ===`);
  console.log("Passages per org:", JSON.stringify(passagesByOrg.rows));
  console.log("Products summary:", JSON.stringify(productsSummary.rows[0]));
  console.log("Products per org:", JSON.stringify(productsByOrg.rows));

  if (productsSummary.rows[0].null_embeddings !== 0) {
    throw new Error(
      `${label}: expected 0 products with NULL description_embedding, found ${productsSummary.rows[0].null_embeddings}.`,
    );
  }
}

async function main() {
  await loadEnvFile(".env.migrate");
  await loadEnvFile(".env.embed");

  const accountId = process.env.WORKERS_AI_ACCOUNT_ID?.trim();
  const apiToken = process.env.WORKERS_AI_API_TOKEN?.trim();
  if (!accountId || !apiToken) {
    throw new SafeInputError(
      "Missing WORKERS_AI_ACCOUNT_ID or WORKERS_AI_API_TOKEN. Add both to step-08-semantic-search-pgvector/.env.embed (git-ignored, not read by cf) and re-run npm run embed.",
    );
  }

  const sharedOwnerUrl = process.env.OWNER_DEV_URL?.trim();
  const enterpriseOwnerUrl = process.env.ENTERPRISE_OWNER_DEV_URL?.trim();
  if (!sharedOwnerUrl) {
    throw new SafeInputError("OWNER_DEV_URL is required in .env.migrate.");
  }
  if (!enterpriseOwnerUrl) {
    throw new SafeInputError(
      "ENTERPRISE_OWNER_DEV_URL is required in .env.migrate so both tenant databases are embedded.",
    );
  }

  const credentials = { accountId, apiToken };
  const targets = [
    {
      label: "shared (step-08)",
      connectionString: sharedOwnerUrl,
      policyOrgs: ["org-shared-sample"],
    },
    {
      label: "enterprise (step-08-enterprise)",
      connectionString: enterpriseOwnerUrl,
      policyOrgs: ["org-enterprise-sample"],
    },
  ];

  for (const target of targets) {
    const client = new Client({ connectionString: target.connectionString });
    await client.connect();
    try {
      for (const orgId of target.policyOrgs) {
        const count = await loadPoliciesForOrg(client, orgId, credentials);
        console.log(`${target.label}: loaded ${count} policy passages for ${orgId}`);
      }
      const { orgIds, totalUpdated } = await embedProductsForAllOrgs(
        client,
        target.label,
        credentials,
      );
      console.log(
        `${target.label}: embedded ${totalUpdated} product descriptions across ${orgIds.length} org(s) (${orgIds.join(", ")})`,
      );
      await reportDatabaseStatus(client, target.label);
    } finally {
      await client.end();
    }
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((error) => {
    const message =
      error instanceof SafeInputError
        ? error.message
        : error instanceof Error
          ? error.message
          : "Embedding script failed.";
    console.error(message);
    process.exit(1);
  });
}
