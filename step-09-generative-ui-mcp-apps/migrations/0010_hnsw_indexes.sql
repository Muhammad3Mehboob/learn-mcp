-- ============================================================================
-- Migration 0010: HNSW indexes for semantic search
-- ============================================================================
-- 0009 deliberately left policy_passages.embedding and
-- products.description_embedding unindexed, so the exact scan could be
-- measured with EXPLAIN first. At a handful of rows Postgres still prefers an
-- exact scan and sorts the small candidate set; the HNSW index becomes useful
-- when a company has thousands of passages or products and an ORDER BY
-- embedding <=> query would otherwise scan and sort every row.
--
-- Both indexes use vector_cosine_ops for the <=> cosine distance operator and
-- pgvector's default HNSW settings (m = 16, ef_construction = 64). The
-- multitenant caveat from pgvector's docs applies: a shared approximate index
-- can let one tenant's vectors affect recall for another and RLS filters rows
-- after index candidates are chosen, so at large scale use iterative scan or
-- partition by company. RLS still enforces tenant isolation on every row.
--
-- IF NOT EXISTS keeps this migration safe to re-run. Indexes are created by
-- the owner in the migration transaction like every other schema change.
-- ============================================================================

create index if not exists policy_passages_embedding_hnsw
  on public.policy_passages
  using hnsw (embedding vector_cosine_ops);

create index if not exists products_description_embedding_hnsw
  on public.products
  using hnsw (description_embedding vector_cosine_ops);
