ALTER TYPE "public"."work_order_kind" ADD VALUE 'qa';--> statement-breakpoint
CREATE TABLE "qa_requests" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "qa_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_order_id" integer NOT NULL,
	"source_issue_id" integer NOT NULL,
	"qa_issue_id" integer NOT NULL,
	"qa_order_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "qa_requests_source_order_id_unique" UNIQUE("source_order_id"),
	CONSTRAINT "qa_requests_qa_issue_id_unique" UNIQUE("qa_issue_id")
);
--> statement-breakpoint
ALTER TABLE "pull_requests" ADD COLUMN "merge_commit_sha" text;--> statement-breakpoint
ALTER TABLE "qa_requests" ADD CONSTRAINT "qa_requests_source_order_id_work_orders_id_fk" FOREIGN KEY ("source_order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_requests" ADD CONSTRAINT "qa_requests_source_issue_id_issues_id_fk" FOREIGN KEY ("source_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_requests" ADD CONSTRAINT "qa_requests_qa_issue_id_issues_id_fk" FOREIGN KEY ("qa_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "qa_requests" ADD CONSTRAINT "qa_requests_qa_order_id_work_orders_id_fk" FOREIGN KEY ("qa_order_id") REFERENCES "public"."work_orders"("id") ON DELETE set null ON UPDATE no action;