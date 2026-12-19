CREATE TYPE "public"."factory_role" AS ENUM('implementer', 'reviewer', 'qa');--> statement-breakpoint
CREATE TYPE "public"."start_mode" AS ENUM('human_gated', 'autonomous');--> statement-breakpoint
CREATE TABLE "factory_cycles" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "factory_cycles_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_issue_id" integer NOT NULL,
	"scope_version" integer NOT NULL,
	"cycle_number" integer NOT NULL,
	"delivery_id" integer,
	"review_request_id" integer,
	"state" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "factory_cycles_issue_scope_cycle_unique" UNIQUE("source_issue_id","scope_version","cycle_number")
);
--> statement-breakpoint
CREATE TABLE "project_factory_profiles" (
	"project_id" integer PRIMARY KEY NOT NULL,
	"skill_pack_id" integer,
	"skill_pin_sha" text,
	"always_on_rule_path" text,
	"role_skill_ids" jsonb NOT NULL,
	"default_start_mode" "start_mode" DEFAULT 'autonomous' NOT NULL,
	"default_model_policy" jsonb,
	"cycle_cap" integer DEFAULT 5 NOT NULL,
	"wall_time_cap_ms" integer,
	"requires_independent_review" boolean DEFAULT true NOT NULL,
	"auto_merge" boolean DEFAULT true NOT NULL,
	"qa_profile" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "skill_packs" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "skill_packs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" text NOT NULL,
	"git_url" text NOT NULL,
	"pin_sha" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "factory_role" "factory_role";--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "model_profile_revision" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "start_mode" "start_mode" DEFAULT 'autonomous' NOT NULL;--> statement-breakpoint
ALTER TABLE "factory_cycles" ADD CONSTRAINT "factory_cycles_source_issue_id_issues_id_fk" FOREIGN KEY ("source_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory_cycles" ADD CONSTRAINT "factory_cycles_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "factory_cycles" ADD CONSTRAINT "factory_cycles_review_request_id_review_requests_id_fk" FOREIGN KEY ("review_request_id") REFERENCES "public"."review_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_factory_profiles" ADD CONSTRAINT "project_factory_profiles_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_factory_profiles" ADD CONSTRAINT "project_factory_profiles_skill_pack_id_skill_packs_id_fk" FOREIGN KEY ("skill_pack_id") REFERENCES "public"."skill_packs"("id") ON DELETE no action ON UPDATE no action;