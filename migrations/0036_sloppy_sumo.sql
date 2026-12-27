CREATE TYPE "public"."followup_disposition" AS ENUM('created', 'merged');--> statement-breakpoint
CREATE TABLE "followup_captures" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "followup_captures_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_issue_id" integer NOT NULL,
	"step_issue_id" integer,
	"run_id" integer NOT NULL,
	"disposition" "followup_disposition" NOT NULL,
	"issue_id" integer NOT NULL,
	"comment_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "followup_captures" ADD CONSTRAINT "followup_captures_source_issue_id_issues_id_fk" FOREIGN KEY ("source_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followup_captures" ADD CONSTRAINT "followup_captures_step_issue_id_issues_id_fk" FOREIGN KEY ("step_issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followup_captures" ADD CONSTRAINT "followup_captures_run_id_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followup_captures" ADD CONSTRAINT "followup_captures_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "followup_captures" ADD CONSTRAINT "followup_captures_comment_id_comments_id_fk" FOREIGN KEY ("comment_id") REFERENCES "public"."comments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "followup_captures_source_issue_id_idx" ON "followup_captures" USING btree ("source_issue_id");--> statement-breakpoint
CREATE INDEX "followup_captures_step_issue_id_idx" ON "followup_captures" USING btree ("step_issue_id");--> statement-breakpoint
CREATE INDEX "followup_captures_run_id_idx" ON "followup_captures" USING btree ("run_id");