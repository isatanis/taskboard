CREATE TABLE "pr_merge_rule_receipts" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "pr_merge_rule_receipts_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"issue_id" integer NOT NULL,
	"pull_request_id" integer NOT NULL,
	"automation_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pr_merge_rule_receipts_issue_pr_rule_unique" UNIQUE("issue_id","pull_request_id","automation_id")
);
--> statement-breakpoint
CREATE TABLE "pull_request_merge_observations" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "pull_request_merge_observations_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"pull_request_id" integer NOT NULL,
	"head_sha" text NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pull_request_merge_observations_pull_request_id_unique" UNIQUE("pull_request_id"),
	CONSTRAINT "pull_request_merge_observations_head_sha_format" CHECK ("pull_request_merge_observations"."head_sha" ~ '^[0-9a-f]{40}$')
);
--> statement-breakpoint
ALTER TABLE "pr_merge_rule_receipts" ADD CONSTRAINT "pr_merge_rule_receipts_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pr_merge_rule_receipts" ADD CONSTRAINT "pr_merge_rule_receipts_pull_request_id_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pr_merge_rule_receipts" ADD CONSTRAINT "pr_merge_rule_receipts_automation_id_automations_id_fk" FOREIGN KEY ("automation_id") REFERENCES "public"."automations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pull_request_merge_observations" ADD CONSTRAINT "pull_request_merge_observations_pull_request_id_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_requests"("id") ON DELETE cascade ON UPDATE no action;