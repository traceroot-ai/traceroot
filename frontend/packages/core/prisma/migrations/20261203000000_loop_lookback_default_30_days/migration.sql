-- Loop lookback default: 168 -> 720 hours (30 days), matching LOOP_LIMITS.defaultLookbackHours.
-- Follows 20261202000000_loop_lookback_default. Existing loops keep their stored value.
ALTER TABLE "loops" ALTER COLUMN "lookback_hours" SET DEFAULT 720;
