-- Loop lookback default: 24 -> 720 hours, matching LOOP_LIMITS.defaultLookbackHours.
-- Existing loops keep their stored value.
ALTER TABLE "loops" ALTER COLUMN "lookback_hours" SET DEFAULT 720;
