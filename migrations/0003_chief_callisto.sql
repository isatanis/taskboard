ALTER TABLE "issues" ADD COLUMN "claimed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "heartbeat_at" timestamp with time zone;