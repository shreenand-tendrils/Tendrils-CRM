-- Product reviews: team ownership, responsible reviewer, submitter team, product grouping, optional client-ticket link.
-- Additive and nullable/defaulted only: existing reviews, items, reviewers and comments are untouched.
ALTER TABLE "ProductReview" ADD COLUMN "ownerTeamId" TEXT;
ALTER TABLE "ProductReview" ADD COLUMN "submitterTeamId" TEXT;
ALTER TABLE "ProductReview" ADD COLUMN "responsibleId" TEXT;
ALTER TABLE "ProductReview" ADD COLUMN "ticketId" TEXT;
ALTER TABLE "ProductReview" ADD COLUMN "sharedWithClientAt" TIMESTAMP(3);
CREATE INDEX "ProductReview_ownerTeamId_status_idx" ON "ProductReview"("ownerTeamId", "status");
CREATE INDEX "ProductReview_responsibleId_idx" ON "ProductReview"("responsibleId");

ALTER TABLE "ProductReviewItem" ADD COLUMN "productName" TEXT;

ALTER TABLE "ProductReviewer" ADD COLUMN "assigned" BOOLEAN NOT NULL DEFAULT false;
