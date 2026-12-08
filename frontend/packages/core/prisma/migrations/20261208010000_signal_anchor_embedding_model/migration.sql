-- Identifies the vector space used by each signal anchor. The worker can then
-- re-embed once when a workspace changes embedding providers and persist it.
ALTER TABLE "signals" ADD COLUMN "anchor_embedding_model" VARCHAR;
