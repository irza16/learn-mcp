export const EMBEDDING_MODEL = "@cf/baai/bge-m3" as const;
export const EMBEDDING_DIMENSIONS = 1024;

export interface EmbedEnv {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function normalizeToken(token: string): string {
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 4 && token.endsWith("ed")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s")) return token.slice(0, -1);
  return token;
}

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const filtered = raw
    .map(normalizeToken)
    .filter((token) => token.length > 0 && !STOP_WORDS.has(token));
  if (filtered.length > 0) return filtered;
  return raw.length > 0 ? raw : [text.trim().toLowerCase() || "__empty__"];
}

/**
 * Deterministic word-hashing embedder for unit tests and CI.
 * Shared content words (and adjacent word pairs) hash into the same buckets
 * with consistent signs, so texts sharing vocabulary get high cosine similarity
 * while unrelated texts stay near orthogonal.
 */
export function deterministicTestEmbed(text: string): number[] {
  const tokens = tokenize(text);
  const vector = new Float64Array(EMBEDDING_DIMENSIONS);

  const addFeature = (feature: string, weight: number) => {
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
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    normSq += vector[i] * vector[i];
  }
  if (normSq === 0) {
    // Guarantee a non-zero unit vector so pgvector cosine distance never yields NaN.
    vector[0] = 1;
    normSq = 1;
  }

  const norm = Math.sqrt(normSq);
  const result = new Array<number>(EMBEDDING_DIMENSIONS);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    result[i] = vector[i] / norm;
  }
  return result;
}

export function validateEmbeddingVectors(
  vectors: unknown,
  expectedCount: number,
): number[][] {
  if (!Array.isArray(vectors)) {
    throw new Error(
      `Embedding model ${EMBEDDING_MODEL} returned a non-array payload.`,
    );
  }
  if (vectors.length !== expectedCount) {
    throw new Error(
      `Embedding model ${EMBEDDING_MODEL} returned ${vectors.length} vector(s), expected ${expectedCount}.`,
    );
  }

  const validated: number[][] = [];
  for (let i = 0; i < vectors.length; i++) {
    const vec = vectors[i];
    if (!Array.isArray(vec) || vec.length !== EMBEDDING_DIMENSIONS) {
      const actualLength = Array.isArray(vec) ? vec.length : typeof vec;
      throw new Error(
        `Embedding vector ${i} has length ${actualLength}, expected ${EMBEDDING_DIMENSIONS}.`,
      );
    }
    const clean = new Array<number>(EMBEDDING_DIMENSIONS);
    for (let j = 0; j < EMBEDDING_DIMENSIONS; j++) {
      const value = vec[j];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(
          `Embedding vector ${i} contains a non-finite value at index ${j}.`,
        );
      }
      clean[j] = value;
    }
    validated.push(clean);
  }
  return validated;
}

export function formatVectorLiteral(vector: readonly number[]): string {
  if (vector.length !== EMBEDDING_DIMENSIONS) {
    throw new Error(
      `Cannot format vector of length ${vector.length}; expected ${EMBEDDING_DIMENSIONS}.`,
    );
  }
  for (let i = 0; i < vector.length; i++) {
    if (typeof vector[i] !== "number" || !Number.isFinite(vector[i])) {
      throw new Error(`Cannot format vector with non-finite value at index ${i}.`);
    }
  }
  return `[${vector.join(",")}]`;
}

/**
 * Embeds one or more texts using @cf/baai/bge-m3 via the Workers AI binding,
 * or the deterministic word-hashing test embedder when USE_TEST_EMBEDDER="true"
 * (set only in Vitest/CI, never in production).
 * Throws loudly unless every returned vector has exactly 1,024 finite numbers.
 */
export async function embed(
  texts: string | readonly string[],
  env: EmbedEnv,
): Promise<number[][]> {
  const list = typeof texts === "string" ? [texts] : [...texts];
  if (list.length === 0) {
    throw new Error("embed() requires at least one non-empty text.");
  }
  for (let i = 0; i < list.length; i++) {
    if (typeof list[i] !== "string" || list[i].trim().length === 0) {
      throw new Error(`embed() input at index ${i} must be a non-empty string.`);
    }
  }

  if (env.USE_TEST_EMBEDDER === "true") {
    const vectors = list.map((text) => deterministicTestEmbed(text));
    return validateEmbeddingVectors(vectors, list.length);
  }

  if (!env.AI) {
    throw new Error(
      "AI binding is not configured on env (and USE_TEST_EMBEDDER is not enabled).",
    );
  }

  const response = await env.AI.run(EMBEDDING_MODEL, { text: list });
  const data =
    response && typeof response === "object" && "data" in response
      ? (response as { data?: unknown }).data
      : undefined;

  return validateEmbeddingVectors(data, list.length);
}

export async function embedOne(
  text: string,
  env: EmbedEnv,
): Promise<number[]> {
  const [vector] = await embed([text], env);
  return vector;
}
