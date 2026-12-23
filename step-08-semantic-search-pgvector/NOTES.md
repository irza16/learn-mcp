# Step 08 Notes: Search by Meaning with pgvector

Live `/mcp` URL: `https://learn-mcp-step-08.iz1.workers.dev/mcp` *(deploy pending)*

## Retrieval Evaluation (`evals/retrieval.json`)

12 paraphrased questions (6 per company: 5 answered by the policies, 1 off-topic), evaluated with `npm run eval:retrieval`.

### Real model (`@cf/baai/bge-m3` against Neon as `connector`)

| Threshold | Found in top 3 | Correct abstentions |
| --- | :---: | :---: |
| `0.40` | 10 / 10 | 0 / 2 |
| `0.45` | 10 / 10 | 0 / 2 |
| `0.50` | 10 / 10 | 1 / 2 |
| **`0.55` (chosen)** | **10 / 10** | **2 / 2** |
| `0.60` | 9 / 10 | 2 / 2 |
| `0.65` | 8 / 10 | 2 / 2 |
| `0.70` | 3 / 10 | 2 / 2 |

- **Chosen threshold:** `0.55` (`DEFAULT_POLICY_SIMILARITY_THRESHOLD` in `src/retrieval.ts`).
- **Why `0.55`:** The lowest answerable top-1 similarity was `0.5873` (`shared-3`) and the highest off-topic top-1 similarity was `0.5208` (`shared-6`). `0.55` sits cleanly in the middle of that margin, giving **10/10** found in top 3 (all at rank 1) and **2/2** correct abstentions.

### Offline CI (`--test-embedder`, deterministic word/bigram hashing)

- **Threshold:** `0.12`
- **Baseline enforced in CI (`.github/workflows/step-08-retrieval-eval.yml`):** `found_in_top_3 >= 7/10` and `correct_abstentions >= 2/2` (no GitHub secrets required).

## Product-Code / Exact-Name Comparison (Meaning vs. Word Search)

Tested 3 exact product-code / exact-name queries on Neon with `@cf/baai/bge-m3`:

| Query | Org | Expected | Meaning-only | Word search (`tsvector` + `ILIKE`) |
| --- | --- | --- | --- | --- |
| `prod-shared-shipping-box` | `org-shared-sample` | `prod-shared-shipping-box` | Rank 1 (`sim 0.5399`) | Rank 1 (`exact=true`) |
| `prod-ent-scanner-dock` | `org-enterprise-sample` | `prod-ent-scanner-dock` | Rank 1 (`sim 0.5273`) | Rank 1 (`exact=true`) |
| `A4 Paper Ream` | `demo` (20 products) | `A4 Paper Ream` | Rank 1 (`sim 0.7208`) | Rank 1 (`exact=true`) |

- **Decision:** Kept meaning-only search in `find_products` (did **not** add hybrid search) because meaning-only already scores **3/3 at rank 1** on this catalog, so hybrid search did not improve results. Re-evaluate if opaque SKU codes (e.g. `SKU-4471-B`) are added later.

## Reflection

- What I learned: *(fill in your own words before submitting)*
- What was hard and how I got past it: *(fill in your own words before submitting)*
- What I will learn next on my own: *(fill in your own words before submitting)*
