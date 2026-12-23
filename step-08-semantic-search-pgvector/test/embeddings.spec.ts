import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_MODEL,
  deterministicTestEmbed,
  embed,
  embedOne,
  formatVectorLiteral,
  validateEmbeddingVectors,
} from "../src/embeddings";
import { splitPolicyIntoRules } from "../src/retrieval";

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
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

describe("embeddings helper", () => {
  it("uses the deterministic test embedder in Vitest with 1,024 dimensions", async () => {
    expect(env.USE_TEST_EMBEDDER).toBe("true");

    const v1 = await embedOne("discount limit for new customers", env);
    const v2 = await embedOne("discount limit for new customers", env);
    expect(v1).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(v1).toEqual(v2);
    expect(v1.every((n) => typeof n === "number" && Number.isFinite(n))).toBe(true);
  });

  it("gives higher cosine similarity to texts sharing words than unrelated texts", () => {
    const query = deterministicTestEmbed("discount limit for new customers");
    const related = deterministicTestEmbed(
      "New customers on their first three orders are limited to a 5 percent discount.",
    );
    const unrelated = deterministicTestEmbed(
      "Insulated cold-chain thermal crates keep vaccines cold during transport.",
    );

    expect(cosineSimilarity(query, related)).toBeGreaterThan(
      cosineSimilarity(query, unrelated),
    );
  });

  it("calls the AI binding with @cf/baai/bge-m3 when USE_TEST_EMBEDDER is not set", async () => {
    const calls: { model: string; input: unknown }[] = [];
    const fakeVector = Array.from({ length: EMBEDDING_DIMENSIONS }, (_, i) =>
      i === 0 ? 1 : 0,
    );
    const fakeAi = {
      async run(model: string, input: unknown) {
        calls.push({ model, input });
        return { data: [fakeVector] };
      },
    } as unknown as Ai;

    const vectors = await embed(["return policy for opened items"], { AI: fakeAi });
    expect(calls).toEqual([
      {
        model: EMBEDDING_MODEL,
        input: { text: ["return policy for opened items"] },
      },
    ]);
    expect(vectors).toHaveLength(1);
    expect(vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);
  });

  it("throws loudly if the model returns the wrong vector dimension or non-finite values", async () => {
    const badLengthAi = {
      async run() {
        return { data: [Array.from({ length: 768 }, () => 0.1)] };
      },
    } as unknown as Ai;

    await expect(embed(["hello"], { AI: badLengthAi })).rejects.toThrow(/1024/);

    const badNumberAi = {
      async run() {
        const vec = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0.1);
        vec[10] = Number.NaN;
        return { data: [vec] };
      },
    } as unknown as Ai;

    await expect(embed(["hello"], { AI: badNumberAi })).rejects.toThrow(/non-finite/);
    expect(() => validateEmbeddingVectors([], 1)).toThrow(/expected 1/);
  });

  it("formats a valid 1,024-number vector literal for pgvector", () => {
    const vec = deterministicTestEmbed("net 15 credit terms");
    const literal = formatVectorLiteral(vec);
    expect(literal.startsWith("[")).toBe(true);
    expect(literal.endsWith("]")).toBe(true);
    expect(literal.slice(1, -1).split(",")).toHaveLength(EMBEDDING_DIMENSIONS);
  });
});

describe("policy rule splitting (headings and blank lines)", () => {
  it("skips Markdown headings and blank lines while preserving exact 1-based line numbers", () => {
    const doc = [
      "# Discounts Policy",
      "",
      "## Standard Orders",
      "1. Reps may approve up to 8 percent off.",
      "",
      "2. Managers approve up to 12 percent off.",
      "### Notes",
      "- Clearance items are excluded.",
    ].join("\n");

    const parsed = splitPolicyIntoRules(doc);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.rules).toEqual([
        { line: 4, content: "Reps may approve up to 8 percent off." },
        { line: 6, content: "Managers approve up to 12 percent off." },
        { line: 8, content: "Clearance items are excluded." },
      ]);
    }
  });

  it("rejects documents that contain only headings and blank lines", () => {
    const parsed = splitPolicyIntoRules("# Just a Heading\n\n## Another Heading\n");
    expect(parsed.ok).toBe(false);
  });
});
