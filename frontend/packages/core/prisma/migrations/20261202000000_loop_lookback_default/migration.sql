-- Loop lookback default: 24 -> 168 hours, matching LOOP_LIMITS.defaultLookbackHours.
-- Existing loops keep their stored value.
ALTER TABLE "loops" ALTER COLUMN "lookback_hours" SET DEFAULT 168;
