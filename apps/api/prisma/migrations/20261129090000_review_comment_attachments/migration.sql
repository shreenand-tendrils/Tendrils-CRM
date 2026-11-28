-- Links, screenshots and files attached to review conversation messages (new table only; nothing existing is changed).
CREATE TABLE "ProductReviewCommentAttachment" (
    "id" TEXT NOT NULL,
    "commentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "url" TEXT,
    "originalName" TEXT,
    "storageKey" TEXT,
    "mimeType" TEXT,
    "size" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductReviewCommentAttachment_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductReviewCommentAttachment_storageKey_key" ON "ProductReviewCommentAttachment"("storageKey");
CREATE INDEX "ProductReviewCommentAttachment_commentId_idx" ON "ProductReviewCommentAttachment"("commentId");
ALTER TABLE "ProductReviewCommentAttachment" ADD CONSTRAINT "ProductReviewCommentAttachment_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "ProductReviewComment"("id") ON DELETE CASCADE ON UPDATE CASCADE;
