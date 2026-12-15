CREATE TYPE "public"."work_proposal_state" AS ENUM('pending', 'applied', 'rejected');--> statement-breakpoint
ALTER TYPE "public"."work_order_kind" ADD VALUE 'refine';--> statement-breakpoint
CREATE TABLE "work_proposals" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "work_proposals_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"delivery_id" integer NOT NULL,
	"order_id" integer NOT NULL,
	"issue_id" integer NOT NULL,
	"state" "work_proposal_state" DEFAULT 'pending' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"source_scope_version" integer NOT NULL,
	"content" jsonb NOT NULL,
	"applied_child_ids" integer[] DEFAULT '{}'::integer[] NOT NULL,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_proposals_delivery_id_unique" UNIQUE("delivery_id"),
	CONSTRAINT "work_proposals_revision_positive" CHECK ("work_proposals"."revision" >= 1),
	CONSTRAINT "work_proposals_source_scope_version_positive" CHECK ("work_proposals"."source_scope_version" >= 1),
	CONSTRAINT "work_proposals_applied_shape" CHECK ("work_proposals"."state"::text <> 'applied' OR "work_proposals"."applied_at" IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "work_proposals" ADD CONSTRAINT "work_proposals_delivery_id_deliveries_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."deliveries"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_proposals" ADD CONSTRAINT "work_proposals_order_id_work_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_proposals" ADD CONSTRAINT "work_proposals_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "work_proposals_issue_id_idx" ON "work_proposals" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "work_proposals_state_idx" ON "work_proposals" USING btree ("state");