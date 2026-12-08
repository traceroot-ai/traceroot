-- Supports the digest's per-detector assignment completeness check.
CREATE INDEX "ix_signal_hit_project_detector_seen"
  ON "signal_hits"("project_id", "detector_id", "seen_at");
