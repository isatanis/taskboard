CREATE TYPE "public"."runner_pause_reason" AS ENUM('usage_cap', 'account_limit');--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "pause_reason" "runner_pause_reason";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "paused_until" timestamp with time zone;