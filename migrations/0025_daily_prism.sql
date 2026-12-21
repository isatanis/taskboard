ALTER TABLE "issues" ADD COLUMN "refined_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_factory_profiles" ADD COLUMN "refine_model_policy" jsonb;