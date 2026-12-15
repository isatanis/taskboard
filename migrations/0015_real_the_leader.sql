ALTER TABLE "agent_runs" ADD COLUMN "requested_model_profile_id" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "observed_model_profile_id" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "model_profile" jsonb;