export const DEFAULT_POLICY_SIMILARITY_THRESHOLD = 0.55;
export const MAX_POLICY_PASSAGES = 3;

export const POLICY_ABSTAIN_MESSAGE =
  "No company policy passages met the similarity threshold. Tell the user plainly that the company's sales policies do not cover this question, do not guess or invent a rule, and advise checking with a manager.";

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
