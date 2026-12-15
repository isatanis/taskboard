CREATE TYPE "public"."agent_kind" AS ENUM('runner', 'interactive');--> statement-breakpoint
CREATE TYPE "public"."agent_run_state" AS ENUM('running', 'succeeded', 'waiting_answer', 'failed', 'expired', 'cancelled', 'released');--> statement-breakpoint
CREATE TYPE "public"."execution_mode" AS ENUM('legacy', 'managed', 'paused');--> statement-breakpoint
CREATE TYPE "public"."work_order_kind" AS ENUM('implement', 'research');--> statement-breakpoint
CREATE TYPE "public"."work_order_state" AS ENUM('queued', 'running', 'waiting_answer', 'retry_wait', 'held', 'submitted', 'accepted', 'superseded', 'cancelled');--> statement-breakpoint
CREATE TABLE "agent_runs" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agent_runs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"order_id" integer NOT NULL,
	"issue_id" integer NOT NULL,
	"agent_id" integer NOT NULL,
	"owner_token_id" integer NOT NULL,
	"attempt" integer NOT NULL,
	"state" "agent_run_state" DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"heartbeat_at" timestamp with time zone,
	"expires_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"failure_code" text,
	"handoff_md" text,
	"progress_md" text,
	"agent_display_name" text NOT NULL,
	"runner_label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_runs_order_attempt_unique" UNIQUE("order_id","attempt"),
	CONSTRAINT "agent_runs_attempt_positive" CHECK ("agent_runs"."attempt" >= 1)
);
--> statement-breakpoint
CREATE TABLE "agents" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "agents_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"token_id" integer NOT NULL,
	"display_name" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"kind" "agent_kind" NOT NULL,
	"capacity" integer DEFAULT 1 NOT NULL,
	"allowed_project_ids" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"allowed_repository_ids" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"capability_labels" text[] DEFAULT '{}'::text[] NOT NULL,
	"runner_label" text,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agents_token_id_unique" UNIQUE("token_id"),
	CONSTRAINT "agents_capacity_range" CHECK ("agents"."capacity" BETWEEN 1 AND 16)
);
--> statement-breakpoint
CREATE TABLE "work_orders" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "work_orders_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"issue_id" integer NOT NULL,
	"state" "work_order_state" DEFAULT 'queued' NOT NULL,
	"kind" "work_order_kind" NOT NULL,
	"scope_version" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp with time zone,
	"hold_reason" text,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_orders_id_issue_unique" UNIQUE("id","issue_id"),
	CONSTRAINT "work_orders_scope_version_positive" CHECK ("work_orders"."scope_version" >= 1),
	CONSTRAINT "work_orders_consecutive_failures_nonnegative" CHECK ("work_orders"."consecutive_failures" >= 0)
);
--> statement-breakpoint
CREATE TABLE "work_receipts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "work_receipts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"owner_key" text NOT NULL,
	"operation" text NOT NULL,
	"request_id" uuid NOT NULL,
	"digest" text NOT NULL,
	"result_ref" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_receipts_owner_operation_request_unique" UNIQUE("owner_key","operation","request_id"),
	CONSTRAINT "work_receipts_owner_key_format" CHECK ("work_receipts"."owner_key" ~ '^(user|token):[1-9][0-9]*$')
);
--> statement-breakpoint
ALTER TABLE "issue_questions" ADD COLUMN "run_id" integer;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "scope_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "context_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "execution_mode" "execution_mode" DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_owner_token_id_api_tokens_id_fk" FOREIGN KEY ("owner_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_order_issue_fk" FOREIGN KEY ("order_id","issue_id") REFERENCES "public"."work_orders"("id","issue_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "agents_token_id_api_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "public"."api_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_orders" ADD CONSTRAINT "work_orders_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "agent_runs_running_issue_unique" ON "agent_runs" USING btree ("issue_id") WHERE "agent_runs"."state" = 'running';--> statement-breakpoint
CREATE INDEX "agent_runs_state_expires_idx" ON "agent_runs" USING btree ("state","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "work_orders_live_issue_unique" ON "work_orders" USING btree ("issue_id") WHERE "work_orders"."state" NOT IN ('accepted', 'superseded', 'cancelled');--> statement-breakpoint
CREATE INDEX "work_orders_state_retry_issue_idx" ON "work_orders" USING btree ("state","retry_at","issue_id");--> statement-breakpoint
ALTER TABLE "issue_questions" ADD CONSTRAINT "issue_questions_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_scope_version_positive" CHECK ("issues"."scope_version" >= 1);--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_context_version_positive" CHECK ("issues"."context_version" >= 1);