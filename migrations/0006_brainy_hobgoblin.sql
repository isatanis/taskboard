CREATE TYPE "public"."inbox_source_kind" AS ENUM('comment', 'activity');--> statement-breakpoint
ALTER TYPE "public"."activity_kind" ADD VALUE 'agent_completed';--> statement-breakpoint
CREATE TABLE "inbox_states" (
	"id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "inbox_states_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"source_kind" "inbox_source_kind" NOT NULL,
	"source_id" integer NOT NULL,
	"read_at" timestamp with time zone,
	"snoozed_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_states_source_unique" UNIQUE("source_kind","source_id")
);
--> statement-breakpoint
ALTER TABLE "activities" ADD COLUMN "actor_kind" "author_kind";