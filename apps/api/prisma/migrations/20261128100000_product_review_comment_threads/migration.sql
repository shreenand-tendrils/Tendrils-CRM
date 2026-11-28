-- Product review comments: threaded replies and author edits. Additive, nullable columns only.
ALTER TABLE "ProductReviewComment" ADD COLUMN "parentId" TEXT;
ALTER TABLE "ProductReviewComment" ADD COLUMN "editedAt" TIMESTAMP(3);
CREATE INDEX "ProductReviewComment_reviewId_parentId_idx" ON "ProductReviewComment"("reviewId", "parentId");
