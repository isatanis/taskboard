CREATE TYPE "public"."issue_link_kind" AS ENUM('blocks', 'related_to', 'duplicate_of');--> statement-breakpoint
CREATE TABLE "issue_links" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "issue_links_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_id" integer NOT NULL,
	"target_id" integer NOT NULL,
	"kind" "issue_link_kind" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_links_source_target_kind_unique" UNIQUE("source_id","target_id","kind"),
	CONSTRAINT "issue_links_no_self" CHECK ("issue_links"."source_id" <> "issue_links"."target_id"),
	CONSTRAINT "issue_links_related_sorted" CHECK ("issue_links"."kind"::text <> 'related_to' OR "issue_links"."source_id" < "issue_links"."target_id")
);
--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_source_id_issues_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_links" ADD CONSTRAINT "issue_links_target_id_issues_id_fk" FOREIGN KEY ("target_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "issue_links_target_kind_idx" ON "issue_links" USING btree ("target_id","kind");