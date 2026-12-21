CREATE TABLE "pull_request_merge_requests" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "pull_request_merge_requests_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"pull_request_id" integer NOT NULL,
	"head_sha" text NOT NULL,
	"outcome" text NOT NULL,
	"error_class" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pull_request_merge_requests_pr_head_unique" UNIQUE("pull_request_id","head_sha")
);
--> statement-breakpoint
ALTER TABLE "factory_cycles" ADD COLUMN "kind" text DEFAULT 'review' NOT NULL;--> statement-breakpoint
ALTER TABLE "factory_cycles" ADD COLUMN "head_sha" text;--> statement-breakpoint
ALTER TABLE "factory_cycles" ADD COLUMN "repair_findings" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "pull_request_merge_requests" ADD CONSTRAINT "pull_request_merge_requests_pull_request_id_pull_requests_id_fk" FOREIGN KEY ("pull_request_id") REFERENCES "public"."pull_requests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "factory_cycles_delivery_head_unique" ON "factory_cycles" USING btree ("delivery_id","head_sha") WHERE "factory_cycles"."head_sha" IS NOT NULL;