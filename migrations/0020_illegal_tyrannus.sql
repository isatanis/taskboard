ALTER TABLE "projects" ALTER COLUMN "execution_mode" SET DEFAULT 'managed';--> statement-breakpoint
UPDATE "projects" SET "execution_mode" = 'managed' WHERE "execution_mode" = 'legacy';