import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { parsePolicyRules } from "./embed.mjs";

const { Client } = pg;

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;

const projectDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from",
  "in", "is", "it", "of", "on", "or", "that", "the", "this", "to", "with",
]);

function fnv1a32(input, seed = 0x811c9dc5) {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function normalizeToken(token) {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s")) return token.slice(0, -1);
  return token;
}

function tokenize(text) {
  const raw = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const filtered = raw
    .map(normalizeToken)
    .filter((t) => t.length > 0 && !STOP_WORDS.has(t));
  if (filtered.length > 0) return filtered;
  return raw.length > 0 ? raw : [text.trim().toLowerCase() || "__empty__"];
}

function deterministicTestEmbed(text) {
  const tokens = tokenize(text);
  const vector = new Float64Array(EMBEDDING_DIMENSIONS);

  const addFeature = (feature, weight) => {
    const bucket = fnv1a32(feature, 0x811c9dc5) % EMBEDDING_DIMENSIONS;
    const sign = (fnv1a32(feature, 0x9e3779b9) & 1) === 0 ? 1 : -1;
    vector[bucket] += sign * weight;
  };

  for (let i = 0; i < tokens.length; i++) {
    addFeature(`w:${tokens[i]}`, 1.0);
    if (i + 1 < tokens.length) {
      addFeature(`b:${tokens[i]}_${tokens[i + 1]}`, 0.5);
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) normSq += vector[i] * vector[i];
  if (normSq === 0) {
    vector[0] = 1;
    normSq = 1;
  }
  const norm = Math.sqrt(normSq);
  return Array.from(vector, (v) => v / norm);
}

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function parseEnvFile(contents) {
  const vars = {};
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    vars[match[1]] = value;
  }
  return vars;
}

async function loadEnvFile(filename) {
  try {
    const contents = await readFile(path.join(projectDir, filename), "utf8");
    for (const [k, v] of Object.entries(parseEnvFile(contents))) {
      if (!process.env[k]?.trim() && v.length > 0) process.env[k] = v;
    }
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}

async function embedWithWorkersAi(texts, { accountId, apiToken }) {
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
  if (!response.ok || !payload?.success || !Array.isArray(payload?.result?.data)) {
    const err =
      payload?.errors?.map((e) => e.message).join("; ") ||
      `HTTP ${response.status}`;
    throw new Error(`Workers AI request failed: ${err}`);
  }
  const vectors = payload.result.data;
  if (vectors.length !== texts.length) {
    throw new Error(`Expected ${texts.length} vectors, got ${vectors.length}.`);
  }
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Expected ${EMBEDDING_DIMENSIONS}-dim vector.`);
    }
  }
  return vectors;
}

async function retrieveTop3Offline(questions) {
  const policiesRoot = path.join(projectDir, "policies");
  const orgCache = new Map();

  async function getOrgPassages(orgId) {
    if (orgCache.has(orgId)) return orgCache.get(orgId);
    const dir = path.join(policiesRoot, orgId);
    const files = (await readdir(dir)).filter((f) => f.endsWith(".md")).sort();
    const passages = [];
    for (const file of files) {
      const raw = await readFile(path.join(dir, file), "utf8");
      const rules = parsePolicyRules(raw, path.join(dir, file));
      for (const rule of rules) {
        passages.push({
          document: file,
          line: rule.line,
          content: rule.content,
          embedding: deterministicTestEmbed(rule.content),
        });
      }
    }
    orgCache.set(orgId, passages);
    return passages;
  }

  const results = [];
  for (const q of questions) {
    const qVec = deterministicTestEmbed(q.question);
    const passages = await getOrgPassages(q.org_id);
    const ranked = passages
      .map((p) => ({
        document: p.document,
        line: p.line,
        content: p.content,
        similarity: cosineSimilarity(qVec, p.embedding),
      }))
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, 3);
    results.push({ question: q, top3: ranked });
  }
  return results;
}

async function retrieveTop3Real(questions) {
  await loadEnvFile(".env.migrate");
  await loadEnvFile(".env.embed");

  const accountId = process.env.WORKERS_AI_ACCOUNT_ID?.trim();
  const apiToken = process.env.WORKERS_AI_API_TOKEN?.trim();
  if (!accountId || !apiToken) {
    throw new Error("WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN are required in .env.embed.");
  }

  const sharedUrl = process.env.CONNECTOR_DEV_URL?.trim();
  const entUrl = process.env.ENTERPRISE_DEV_URL?.trim();
  if (!sharedUrl || !entUrl) {
    throw new Error("CONNECTOR_DEV_URL and ENTERPRISE_DEV_URL are required in .env.migrate.");
  }

  const vectors = await embedWithWorkersAi(
    questions.map((q) => q.question),
    { accountId, apiToken },
  );

  const sharedClient = new Client({ connectionString: sharedUrl });
  const entClient = new Client({ connectionString: entUrl });
  await Promise.all([sharedClient.connect(), entClient.connect()]);

  try {
    const results = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const client =
        q.org_id === "org-enterprise-sample" ? entClient : sharedClient;
      const vecLiteral = `[${vectors[i].join(",")}]`;

      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [q.org_id]);
        const res = await client.query(
          `SELECT document_id AS document,
                  line,
                  content,
                  (1 - (embedding <=> $2::vector))::double precision AS similarity
           FROM public.policy_passages
           WHERE org_id = $1
           ORDER BY embedding <=> $2::vector ASC, document_id ASC, line ASC
           LIMIT 3`,
          [q.org_id, vecLiteral],
        );
        await client.query("COMMIT");
        results.push({
          question: q,
          top3: res.rows.map((r) => ({
            document: r.document,
            line: Number(r.line),
            content: r.content,
            similarity: Number(r.similarity),
          })),
        });
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
    return results;
  } finally {
    await Promise.all([sharedClient.end(), entClient.end()]);
  }
}

function scoreAtThreshold(retrieved, threshold) {
  let foundInTop3 = 0;
  let totalAnswerable = 0;
  let correctAbstentions = 0;
  let totalAbstain = 0;
  const details = [];

  for (const { question: q, top3 } of retrieved) {
    const kept = top3.filter((p) => p.similarity >= threshold);
    const abstained = kept.length === 0;
    const top1 = top3[0];

    if (q.expected === "abstain") {
      totalAbstain += 1;
      const ok = abstained;
      if (ok) correctAbstentions += 1;
      details.push({
        id: q.id,
        org_id: q.org_id,
        expected: "abstain",
        top1: top1 ? `${top1.document}:${top1.line}` : "none",
        top1_sim: top1 ? Number(top1.similarity.toFixed(4)) : 0,
        status: ok ? "PASS (abstained)" : "FAIL (did not abstain)",
      });
    } else {
      totalAnswerable += 1;
      const matchIndex = kept.findIndex(
        (p) => p.document === q.expected.document && p.line === q.expected.line,
      );
      const ok = matchIndex !== -1;
      if (ok) foundInTop3 += 1;
      details.push({
        id: q.id,
        org_id: q.org_id,
        expected: `${q.expected.document}:${q.expected.line}`,
        top1: top1 ? `${top1.document}:${top1.line}` : "none",
        top1_sim: top1 ? Number(top1.similarity.toFixed(4)) : 0,
        status: ok
          ? `PASS (rank ${matchIndex + 1}, sim ${kept[matchIndex].similarity.toFixed(4)})`
          : abstained
            ? "FAIL (abstained)"
            : "FAIL (not in top 3)",
      });
    }
  }

  return {
    threshold,
    foundInTop3,
    totalAnswerable,
    correctAbstentions,
    totalAbstain,
    details,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const useTestEmbedder =
    args.includes("--test-embedder") || process.env.USE_TEST_EMBEDDER === "true";

  const sweepIdx = args.indexOf("--sweep");
  const sweepThresholds =
    sweepIdx !== -1 && args[sweepIdx + 1]
      ? args[sweepIdx + 1].split(",").map((s) => Number(s.trim()))
      : null;

  const evalSet = JSON.parse(
    await readFile(path.join(projectDir, "evals", "retrieval.json"), "utf8"),
  );
  const modeConfig = useTestEmbedder ? evalSet.test_embedder : evalSet.real_model;
  const retrieved = useTestEmbedder
    ? await retrieveTop3Offline(evalSet.questions)
    : await retrieveTop3Real(evalSet.questions);

  console.log(
    `Mode: ${useTestEmbedder ? "test-embedder (offline)" : `real-model (${evalSet.model} + Neon)`}`,
  );

  if (sweepThresholds) {
    console.log("\nThreshold sweep:");
    console.log("threshold | found_in_top_3 | correct_abstentions");
    console.log("----------+----------------+--------------------");
    for (const t of sweepThresholds) {
      const s = scoreAtThreshold(retrieved, t);
      console.log(
        `${t.toFixed(2).padEnd(9)} | ${`${s.foundInTop3}/${s.totalAnswerable}`.padEnd(14)} | ${s.correctAbstentions}/${s.totalAbstain}`,
      );
    }
    console.log("");
  }

  const primary = scoreAtThreshold(retrieved, modeConfig.threshold);
  console.log(
    `Configured threshold: ${primary.threshold} | found_in_top_3: ${primary.foundInTop3}/${primary.totalAnswerable} (baseline >= ${modeConfig.baseline.found_in_top_3}) | correct_abstentions: ${primary.correctAbstentions}/${primary.totalAbstain} (baseline >= ${modeConfig.baseline.correct_abstentions})`,
  );
  for (const d of primary.details) {
    console.log(
      `  ${d.id.padEnd(8)} [${d.org_id.padEnd(21)}] expected=${d.expected.padEnd(18)} top1=${d.top1.padEnd(18)} sim=${d.top1_sim.toFixed(4)} -> ${d.status}`,
    );
  }

  if (
    primary.foundInTop3 < modeConfig.baseline.found_in_top_3 ||
    primary.correctAbstentions < modeConfig.baseline.correct_abstentions
  ) {
    console.error("\nRetrieval eval FAILED: score dropped below baseline.");
    process.exit(1);
  }
  console.log("\nRetrieval eval PASSED.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
