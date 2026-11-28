-- Emoji reactions on product review comments (new table only; nothing existing is changed).
CREATE TABLE "ProductReviewCommentReaction" (
    "commentId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "emoji" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductReviewCommentReaction_pkey" PRIMARY KEY ("commentId", "userId", "emoji")
);
CREATE INDEX "ProductReviewCommentReaction_commentId_idx" ON "ProductReviewCommentReaction"("commentId");
ALTER TABLE "ProductReviewCommentReaction" ADD CONSTRAINT "ProductReviewCommentReaction_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "ProductReviewComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
