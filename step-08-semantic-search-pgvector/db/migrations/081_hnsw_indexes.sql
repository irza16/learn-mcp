-- Step 08: HNSW cosine-distance vector indexes for pgvector.
-- At small table sizes (tens of rows), Postgres prefers a sequential scan
-- because scanning a single heap page is faster and exact. Once a table grows
-- to thousands of passages, these HNSW indexes keep nearest-neighbor search fast.

CREATE INDEX IF NOT EXISTS policy_passages_embedding_hnsw_idx
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS products_description_embedding_hnsw_idx
  ON sales.products
  USING hnsw (description_embedding vector_cosine_ops);
