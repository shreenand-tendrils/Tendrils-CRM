-- Review numbers (like ticket keys), client on a review, and several handling teams. Additive: nothing is dropped.
ALTER TABLE "ProductReview" ADD COLUMN "key" TEXT;
ALTER TABLE "ProductReview" ADD COLUMN "organizationId" TEXT;
ALTER TABLE "ProductReview" ADD COLUMN "ownerTeamIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

CREATE TABLE "ReviewCounter" (
  "prefix" TEXT NOT NULL,
  "lastNumber" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "ReviewCounter_pkey" PRIMARY KEY ("prefix")
);

-- Existing reviews: client = the linked ticket's client (if any); owning team becomes the first of the team list.
UPDATE "ProductReview" r SET "organizationId" = t."organizationId" FROM "Ticket" t WHERE t."id" = r."ticketId";
UPDATE "ProductReview" SET "ownerTeamIds" = ARRAY["ownerTeamId"] WHERE "ownerTeamId" IS NOT NULL;

-- Number every existing review once, oldest first: <CLIENT PREFIX>-R-0001 (GEN when it has no client).
WITH base AS (
  SELECT r."id",
         COALESCE(UPPER(LEFT(o."slug", 3)), 'GEN') AS prefix,
         ROW_NUMBER() OVER (PARTITION BY COALESCE(UPPER(LEFT(o."slug", 3)), 'GEN') ORDER BY r."createdAt", r."id") AS n
  FROM "ProductReview" r LEFT JOIN "Organization" o ON o."id" = r."organizationId"
)
UPDATE "ProductReview" p SET "key" = base.prefix || '-R-' || LPAD(base.n::text, 4, '0') FROM base WHERE base."id" = p."id";

INSERT INTO "ReviewCounter" ("prefix", "lastNumber")
SELECT SPLIT_PART("key", '-R-', 1), COUNT(*) FROM "ProductReview" WHERE "key" IS NOT NULL GROUP BY 1;

CREATE UNIQUE INDEX "ProductReview_key_key" ON "ProductReview"("key");
CREATE INDEX "ProductReview_organizationId_idx" ON "ProductReview"("organizationId");
