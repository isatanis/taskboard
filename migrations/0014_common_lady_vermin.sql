CREATE TYPE "public"."work_event_kind" AS ENUM('order_approved', 'order_superseded', 'order_cancelled', 'order_held', 'order_retried', 'order_accepted', 'run_started', 'run_failed', 'run_expired', 'run_released', 'run_cancelled', 'question_opened', 'question_answered', 'delivery_submitted', 'issue_reopened');--> statement-breakpoint
CREATE TABLE "work_events" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "work_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"issue_id" integer NOT NULL,
	"order_id" integer,
	"run_id" integer,
	"question_id" integer,
	"supersedes_order_id" integer,
	"kind" "work_event_kind" NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_kind" "author_kind" NOT NULL,
	"reason" text,
	"from_state" text,
	"to_state" text
);
--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_provider" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_model" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_input_tokens" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_output_tokens" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_prompt_bytes" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_duration_ms" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_cost_micros" integer;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_currency" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "usage_measurement_source" text;--> statement-breakpoint
ALTER TABLE "agent_runs" ADD COLUMN "context_bytes" integer;--> statement-breakpoint
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_order_id_work_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_question_id_issue_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."issue_questions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_events" ADD CONSTRAINT "work_events_supersedes_order_id_work_orders_id_fk" FOREIGN KEY ("supersedes_order_id") REFERENCES "public"."work_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_events_issue_at_idx" ON "work_events" USING btree ("issue_id","at","id");--> statement-breakpoint
CREATE INDEX "work_events_order_at_idx" ON "work_events" USING btree ("order_id","at");--> statement-breakpoint
CREATE INDEX "work_events_kind_at_idx" ON "work_events" USING btree ("kind","at");--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_usage_nonnegative" CHECK (("agent_runs"."usage_input_tokens" is null or "agent_runs"."usage_input_tokens" >= 0)
        and ("agent_runs"."usage_output_tokens" is null or "agent_runs"."usage_output_tokens" >= 0)
        and ("agent_runs"."usage_prompt_bytes" is null or "agent_runs"."usage_prompt_bytes" >= 0)
        and ("agent_runs"."usage_duration_ms" is null or "agent_runs"."usage_duration_ms" >= 0)
        and ("agent_runs"."usage_cost_micros" is null or "agent_runs"."usage_cost_micros" >= 0)
        and ("agent_runs"."context_bytes" is null or "agent_runs"."context_bytes" >= 0));--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_usage_currency_format" CHECK ("agent_runs"."usage_currency" is null or "agent_runs"."usage_currency" ~ '^[A-Z]{3}$');--> statement-breakpoint
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_usage_source" CHECK ("agent_runs"."usage_measurement_source" is null or "agent_runs"."usage_measurement_source" in ('provider_reported', 'runner_observed'));