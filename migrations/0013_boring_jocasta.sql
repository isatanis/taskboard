CREATE TYPE "public"."issue_decision_source" AS ENUM('question', 'owner');--> statement-breakpoint
CREATE TABLE "issue_decisions" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "issue_decisions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"issue_id" integer NOT NULL,
	"work_order_id" integer,
	"scope_version" integer NOT NULL,
	"question_id" integer,
	"source_kind" "issue_decision_source" NOT NULL,
	"body_md" text NOT NULL,
	"supersedes_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_decisions_scope_version_positive" CHECK ("issue_decisions"."scope_version" >= 1),
	CONSTRAINT "issue_decisions_source_question_shape" CHECK (("issue_decisions"."source_kind"::text = 'question' AND "issue_decisions"."question_id" IS NOT NULL) OR ("issue_decisions"."source_kind"::text = 'owner' AND "issue_decisions"."question_id" IS NULL))
);
--> statement-breakpoint
CREATE TABLE "project_guidance" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "project_guidance_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"project_id" integer NOT NULL,
	"revision" integer NOT NULL,
	"body_md" text NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_guidance_project_revision_unique" UNIQUE("project_id","revision"),
	CONSTRAINT "project_guidance_revision_positive" CHECK ("project_guidance"."revision" >= 1)
);
--> statement-breakpoint
ALTER TABLE "issue_decisions" ADD CONSTRAINT "issue_decisions_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_decisions" ADD CONSTRAINT "issue_decisions_work_order_id_work_orders_id_fk" FOREIGN KEY ("work_order_id") REFERENCES "public"."work_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_decisions" ADD CONSTRAINT "issue_decisions_question_id_issue_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."issue_questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_decisions" ADD CONSTRAINT "issue_decisions_supersedes_id_issue_decisions_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."issue_decisions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_guidance" ADD CONSTRAINT "project_guidance_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_decisions_question_unique" ON "issue_decisions" USING btree ("question_id") WHERE "issue_decisions"."question_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "issue_decisions_issue_created_idx" ON "issue_decisions" USING btree ("issue_id","created_at");