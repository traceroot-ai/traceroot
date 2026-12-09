-- Detector ownership: a Loop's hidden detector is marked by `owner`, not by its
-- template or name. Its name becomes the fixed "loop:<id>", so it no longer
-- follows the Loop's name, and a deleted Loop's "loop:deleted:<id>" goes too.
-- CreateEnum
CREATE TYPE "DetectorOwner" AS ENUM ('user', 'loop');

-- AlterTable
ALTER TABLE "detectors" ADD COLUMN     "owner" "DetectorOwner" NOT NULL DEFAULT 'user';

-- Backfill
UPDATE "detectors" SET "owner" = 'loop', "name" = 'loop:' || "id" WHERE "template" = 'loop';
