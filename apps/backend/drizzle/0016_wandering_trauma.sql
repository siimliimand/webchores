ALTER TABLE "shared_recordings" ALTER COLUMN "workflow_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "shared_recordings" ADD COLUMN "submit_day_key" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "shared_recordings" ADD COLUMN "submit_count_day" integer DEFAULT 0 NOT NULL;