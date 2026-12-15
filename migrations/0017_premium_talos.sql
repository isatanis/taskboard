CREATE TYPE "public"."review_authorization" AS ENUM('preapproved', 'owner_at_review');--> statement-breakpoint
CREATE TYPE "public"."review_request_state" AS ENUM('pending', 'decided', 'invalidated', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."review_verdict" AS ENUM('pass', 'changes_requested', 'inconclusive');--> statement-breakpoint
ALTER TYPE "public"."work_event_kind" ADD VALUE 'review_requested' BEFORE 'question_opened';--> statement-breakpoint
ALTER TYPE "public"."work_event_kind" ADD VALUE 'review_decided' BEFORE 'question_opened';--> statement-breakpoint
ALTER TYPE "public"."work_event_kind" ADD VALUE 'review_invalidated' BEFORE 'question_opened';--> statement-breakpoint
ALTER TYPE "public"."work_order_kind" ADD VALUE 'review';--> statement-breakpoint
CREATE TABLE "review_requests" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "review_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"delivery_id" integer NOT NULL,
	"revision_digest" text NOT NULL,
	"source_issue_id" integer NOT NULL,
	"source_order_id" integer NOT NULL,
	"review_issue_id" integer NOT NULL,
	"review_order_id" integer,
	"implementer_agent_id" integer NOT NULL,
	"implementer_token_id" integer NOT NULL,
	"reviewer_agent_id" integer,
	"reviewer_token_id" integer,
	"reviewer_run_id" integer,
	"state" "review_request_state" DEFAULT 'pending' NOT NULL,
	"verdict" "review_verdict",
	"summary" text,
	"findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"authorization" "review_authorization" NOT NULL,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "review_requests_review_issue_id_unique" UNIQUE("review_issue_id"),
	CONSTRAINT "review_requests_delivery_digest_unique" UNIQUE("delivery_id","revision_digest"),
	CONSTRAINT "review_requests_digest_format" CHECK ("review_requests"."revision_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "review_requests_decided_shape" CHECK ("review_requests"."state"::text <> 'decided' OR ("review_requests"."verdict" IS NOT NULL AND "review_requests"."decided_at" IS NOT NULL AND "review_requests"."reviewer_agent_id" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_source_issue_id_issues_id_fk" FOREIGN KEY ("source_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_source_order_id_work_orders_id_fk" FOREIGN KEY ("source_order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_review_issue_id_issues_id_fk" FOREIGN KEY ("review_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_review_order_id_work_orders_id_fk" FOREIGN KEY ("review_order_id") REFERENCES "public"."work_orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_implementer_agent_id_agents_id_fk" FOREIGN KEY ("implementer_agent_id") REFERENCES "public"."agents"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_implementer_token_id_api_tokens_id_fk" FOREIGN KEY ("implementer_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_reviewer_agent_id_agents_id_fk" FOREIGN KEY ("reviewer_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_reviewer_token_id_api_tokens_id_fk" FOREIGN KEY ("reviewer_token_id") REFERENCES "public"."api_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_requests" ADD CONSTRAINT "review_requests_reviewer_run_id_agent_runs_id_fk" FOREIGN KEY ("reviewer_run_id") REFERENCES "public"."agent_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "review_requests_source_issue_idx" ON "review_requests" USING btree ("source_issue_id");--> statement-breakpoint
CREATE INDEX "review_requests_state_idx" ON "review_requests" USING btree ("state");--> statement-breakpoint
CREATE INDEX "review_requests_review_order_idx" ON "review_requests" USING btree ("review_order_id");