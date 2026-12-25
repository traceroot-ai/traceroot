SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "promo_codes" (
    "id" UUID NOT NULL,
    "code" VARCHAR(128) NOT NULL,
    "campaign" TEXT NOT NULL,
    "slot" TEXT NOT NULL,
    "groupId" TEXT,
    "plan" TEXT NOT NULL,
    "stripeCouponId" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "redeemedAt" TIMESTAMPTZ(3),
    "redeemedByWorkspaceId" TEXT,
    "redeemedByUserId" TEXT,
    "subscriptionId" TEXT,
    "pendingAttemptId" TEXT,
    "pendingWorkspaceId" TEXT,
    "pendingUserId" TEXT,
    "pendingCustomerId" TEXT,
    "pendingStartedAt" TIMESTAMPTZ(3),
    "pendingSessionId" TEXT,
    "pendingSubscriptionId" TEXT,
    "pendingPhase" TEXT,
    "pendingTerms" TEXT,
    "revokeRequested" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "promo_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_code_key" ON "promo_codes"("code");

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_redeemedByWorkspaceId_key" ON "promo_codes"("redeemedByWorkspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_subscriptionId_key" ON "promo_codes"("subscriptionId");

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_pendingAttemptId_key" ON "promo_codes"("pendingAttemptId");

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_pendingWorkspaceId_key" ON "promo_codes"("pendingWorkspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_pendingSessionId_key" ON "promo_codes"("pendingSessionId");

-- CreateIndex
CREATE INDEX "promo_codes_campaign_redeemedAt_idx" ON "promo_codes"("campaign", "redeemedAt");

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_campaign_slot_plan_key" ON "promo_codes"("campaign", "slot", "plan");

-- CreateIndex
CREATE UNIQUE INDEX "promo_codes_campaign_groupId_plan_key" ON "promo_codes"("campaign", "groupId", "plan");


CREATE UNIQUE INDEX promo_pending_pair ON promo_codes (campaign, "groupId")
    WHERE "pendingAttemptId" IS NOT NULL AND "groupId" IS NOT NULL;

CREATE UNIQUE INDEX promo_redeemed_pair ON promo_codes (campaign, "groupId")
    WHERE status = 'redeemed' AND "groupId" IS NOT NULL;

ALTER TABLE promo_codes
    ADD CHECK (plan IN ('starter', 'pro')),
    ADD CHECK (status IN ('active', 'redeemed', 'invalidated', 'revoked')),
    ADD CHECK ("pendingAttemptId" IS NULL OR status = 'active');
