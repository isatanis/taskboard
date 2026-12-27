CREATE TYPE "public"."qa_level" AS ENUM('deploy_check', 'full');--> statement-breakpoint
CREATE TYPE "public"."qa_origin" AS ENUM('automatic', 'owner');--> statement-breakpoint
ALTER TABLE "qa_requests" DROP CONSTRAINT "qa_requests_source_order_id_unique";--> statement-breakpoint
ALTER TABLE "qa_requests" ADD COLUMN "origin" "qa_origin" DEFAULT 'automatic' NOT NULL;--> statement-breakpoint
ALTER TABLE "qa_requests" ADD COLUMN "level" "qa_level";--> statement-breakpoint
CREATE UNIQUE INDEX "qa_requests_automatic_source_order_unique" ON "qa_requests" USING btree ("source_order_id") WHERE "qa_requests"."origin" = 'automatic';--> statement-breakpoint
CREATE INDEX "qa_requests_source_order_id_idx" ON "qa_requests" USING btree ("source_order_id");