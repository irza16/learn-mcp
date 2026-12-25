https://learn-mcp-step-08.iz1.workers.dev/mcp

# Step 08 Notes: Search by Meaning with pgvector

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
- **Why `0.55`:** Lowest answerable top-1 similarity was `0.5873` (`shared-3`) and highest off-topic top-1 similarity was `0.5208` (`shared-6`). `0.55` sits in the middle of that margin, giving **10/10** found in top 3 (all at rank 1) and **2/2** correct abstentions.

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

## Indexes, `EXPLAIN`, and Multi-Tenant Filtering

- Added HNSW cosine indexes in `db/migrations/081_hnsw_indexes.sql` (`policy_passages_embedding_hnsw_idx` and `products_description_embedding_hnsw_idx` using `vector_cosine_ops`).
- **`EXPLAIN (ANALYZE, BUFFERS)` on `public.policy_passages` (15 rows for `org-shared-sample`, run as `connector`):**
  - **Before HNSW:** `Seq Scan on policy_passages p` (1 buffer hit, 0.018 ms) + `top-N heapsort` (26 kB), RLS enforced via `One-Time Filter: (current_setting('app.tenant_id', true) = 'org-shared-sample')`, Execution Time `5.558 ms` (cold buffer read on `policy_documents`).
  - **After HNSW:** Still chooses `Seq Scan on policy_passages p` (1 buffer hit, 0.014 ms) + `top-N heapsort` (26 kB), Execution Time `0.302 ms`.
- **When HNSW starts to matter:** At 15–2,000 rows, a sequential scan is faster and 100% exact, so Postgres rightly skips the HNSW index. HNSW starts to pay off once a table grows to thousands / tens of thousands of passages, trading a tiny amount of recall for sub-10 ms approximate nearest-neighbor lookups.
- **Why company filtering (`org_id` / RLS) can return fewer than 3 rows with HNSW:** An HNSW index traverses the global vector graph across all companies and collects up to `hnsw.ef_search` (default `40`) candidates *before* applying the `org_id` / RLS filter (post-filtering). If a small company has only a few passages in a large multi-tenant table, fewer than 3 (or even 0) of those 40 global candidates may belong to that company. The fix at scale is enabling pgvector 0.8+ iterative index scans (`SET LOCAL hnsw.iterative_scan = relaxed_order;`) or raising `hnsw.ef_search`.

## Cost & Storage Estimate per 1,000 Passages

- **Postgres / Neon storage per 1,000 passages:**
  - `vector(1024)` column: `1,024 × 4 bytes (float32) + 8 bytes header = 4,104 bytes` (~4.0 KB/row) → **~4.1 MB** per 1,000 passages.
  - Row metadata + text (`org_id`, `document_id`, `line`, `content` ~200–300 bytes) → **~0.3 MB** per 1,000 passages.
  - HNSW index (`m = 16` default, stores vectors + graph links, ~1.5×–2× vector size) → **~6–8 MB** per 1,000 passages.
  - **Total:** **~10–12 MB per 1,000 passages** (fits easily inside Neon's 0.5 GB free tier).
- **Workers AI (`@cf/baai/bge-m3`) cost per 1,000 passages:**
  - Pricing: **$0.012 per 1M input tokens** (after the 10,000 neurons/day free allowance).
  - At ~50 tokens per passage (one policy rule), 1,000 passages ≈ 50,000 tokens (0.05M tokens) → **~$0.0006** to embed all 1,000 passages (well within the daily free allowance).
  - At runtime, 1,000 search queries (~20 tokens each ≈ 20,000 tokens) cost **~$0.00024**.


## Reflection

- **Learned:** How to search by meaning with embeddings and pgvector, keep each company's documents separate with row-level security, and make the search say "not covered" instead of guessing.
- **Hard:** Picking the similarity threshold. I compared several values on 12 test questions and chose 0.55, which found all 10 answers and refused both off-topic ones.
- **Next:** I will test with more questions and learn how HNSW behaves with company filtering on large tables, including iterative scan.
