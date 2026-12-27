CREATE TYPE "public"."issue_kind" AS ENUM('task', 'review_step', 'qa_step');--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "kind" "issue_kind" DEFAULT 'task' NOT NULL;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "source_issue_id" integer;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_source_issue_id_issues_id_fk" FOREIGN KEY ("source_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issues_source_issue_id_idx" ON "issues" USING btree ("source_issue_id");--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_kind_source_shape" CHECK (("issues"."kind"::text = 'task' AND "issues"."source_issue_id" IS NULL) OR ("issues"."kind"::text <> 'task' AND "issues"."source_issue_id" IS NOT NULL));