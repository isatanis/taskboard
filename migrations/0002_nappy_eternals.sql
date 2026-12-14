CREATE TYPE "public"."question_status" AS ENUM('open', 'answered');--> statement-breakpoint
CREATE TABLE "issue_questions" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "issue_questions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"issue_id" integer NOT NULL,
	"author_kind" "author_kind" NOT NULL,
	"question_md" text NOT NULL,
	"options" text[] DEFAULT '{}'::text[] NOT NULL,
	"recommended_default_md" text,
	"answer_md" text,
	"answered_by_kind" "author_kind",
	"status" "question_status" DEFAULT 'open' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issue_questions" ADD CONSTRAINT "issue_questions_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_questions_open_unique" ON "issue_questions" USING btree ("issue_id") WHERE "issue_questions"."status" = 'open';