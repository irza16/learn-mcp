export const DEFAULT_POLICY_SIMILARITY_THRESHOLD = 0.55;
export const MAX_POLICY_PASSAGES = 3;
export const MAX_POLICY_DOCUMENT_CHARS = 20_000;
export const MAX_POLICY_RULES = 50;
export const MAX_POLICY_RULE_CHARS = 1_000;

export const POLICY_ABSTAIN_MESSAGE =
  "No company policy passages met the similarity threshold. Tell the user plainly that the company's sales policies do not cover this question, do not guess or invent a rule, and advise checking with a manager.";

export interface PolicyRule {
  line: number;
  content: string;
}

export type SplitPolicyResult =
  | { ok: true; rules: PolicyRule[] }
  | { ok: false; error: string };

/**
 * Splits a policy document into one passage per non-empty rule line, preserving
 * its 1-based line number for citations and enforcing document/rule size limits.
 */
export function splitPolicyIntoRules(rawContent: string): SplitPolicyResult {
  if (rawContent.length > MAX_POLICY_DOCUMENT_CHARS) {
    return {
      ok: false,
      error: `Policy document is too large (${rawContent.length} characters; maximum is ${MAX_POLICY_DOCUMENT_CHARS}). Split it into smaller documents.`,
    };
  }

  const lines = rawContent.split(/\r?\n/);
  const rules: PolicyRule[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    // Skip Markdown headings (# Title, ## Section, etc.) so only rules become passages.
    if (/^#{1,6}(?:\s|$)/.test(trimmed)) continue;

    const cleaned = trimmed.replace(/^(?:\d+[.)]|[-*])\s+/, "").trim();
    if (!cleaned) continue;

    if (cleaned.length > MAX_POLICY_RULE_CHARS) {
      return {
        ok: false,
        error: `Rule on line ${i + 1} is too long (${cleaned.length} characters; maximum is ${MAX_POLICY_RULE_CHARS} per rule).`,
      };
    }

    rules.push({ line: i + 1, content: cleaned });
  }

  if (rules.length === 0) {
    return {
      ok: false,
      error: "Policy document must contain at least one non-empty rule.",
    };
  }

  if (rules.length > MAX_POLICY_RULES) {
    return {
      ok: false,
      error: `Policy document has too many rules (${rules.length}; maximum is ${MAX_POLICY_RULES} rules per document).`,
    };
  }

  return { ok: true, rules };
}

export const upsertPolicyDocumentSql = `
  INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
  VALUES ($1, $2, $3, now())
  ON CONFLICT (org_id, document_id)
  DO UPDATE SET title = EXCLUDED.title, updated_at = now()
`;

export const deletePolicyPassagesSql = `
  DELETE FROM public.policy_passages
  WHERE org_id = $1 AND document_id = $2
`;

export const insertPolicyPassageSql = `
  INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
  VALUES ($1, $2, $3, $4, $5::vector)
`;

export interface PolicyPassageRow {
  document: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface ProductMatchRow {
  product_id: string;
  name: string;
  category_name: string;
  unit_price: string;
  description: string | null;
  similarity: number;
}

export function getPolicySimilarityThreshold(env: {
  POLICY_SIMILARITY_THRESHOLD?: string;
}): number {
  const raw = env.POLICY_SIMILARITY_THRESHOLD?.trim();
  if (!raw) return DEFAULT_POLICY_SIMILARITY_THRESHOLD;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(
      `POLICY_SIMILARITY_THRESHOLD must be a number between 0 and 1, got "${raw}".`,
    );
  }
  return parsed;
}

export const searchSalesPolicySql = `
  SELECT p.document_id AS document,
         d.title AS title,
         p.line AS line,
         p.content AS content,
         (1 - (p.embedding <=> $2::vector))::double precision AS similarity
  FROM public.policy_passages AS p
  JOIN public.policy_documents AS d
    ON d.org_id = p.org_id
   AND d.document_id = p.document_id
  WHERE p.org_id = $1
  ORDER BY p.embedding <=> $2::vector ASC, p.document_id ASC, p.line ASC
  LIMIT ${MAX_POLICY_PASSAGES}
`;

export const findProductsSql = `
  SELECT p.product_id,
         p.name,
         c.name AS category_name,
         p.unit_price::text AS unit_price,
         p.description,
         (1 - (p.description_embedding <=> $2::vector))::double precision AS similarity
  FROM sales.products AS p
  JOIN sales.categories AS c
    ON c.org_id = p.org_id
   AND c.category_id = p.category_id
  WHERE p.org_id = $1
    AND p.description_embedding IS NOT NULL
  ORDER BY p.description_embedding <=> $2::vector ASC, p.product_id ASC
  LIMIT $3
`;

function roundSimilarity(value: number): number {
  return Math.round(Number(value) * 10000) / 10000;
}

export function shapePolicySearchResult(
  rows: readonly PolicyPassageRow[],
  threshold: number,
) {
  const passages = rows
    .map((row) => ({
      document: row.document,
      title: row.title,
      line: Number(row.line),
      content: row.content,
      similarity: roundSimilarity(row.similarity),
    }))
    .filter((row) => row.similarity >= threshold)
    .slice(0, MAX_POLICY_PASSAGES);

  if (passages.length === 0) {
    return {
      abstained: true,
      threshold,
      message: POLICY_ABSTAIN_MESSAGE,
      passages: [] as PolicyPassageRow[],
    };
  }

  return {
    abstained: false,
    threshold,
    message:
      "Answer only from these company policy passages and cite every passage you use by document and line number (for example, discounts.md line 1).",
    passages,
  };
}

export function shapeProductSearchResult(rows: readonly ProductMatchRow[]) {
  const products = rows.map((row) => ({
    product_id: row.product_id,
    name: row.name,
    category_name: row.category_name,
    unit_price: row.unit_price,
    description: row.description,
    similarity: roundSimilarity(row.similarity),
  }));

  if (products.length === 0) {
    return {
      message:
        "No embedded products were found for this company. Do not invent catalog items.",
      products,
    };
  }

  return {
    message:
      "Cite the product name, product_id, and description for every product you recommend from these results.",
    products,
  };
}
