ALTER TABLE "runs" ADD COLUMN "duplicate_device" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "schedule_registrations" ADD COLUMN "withdrawn_reason" text;--> statement-breakpoint
CREATE UNIQUE INDEX "schedule_registrations_workflow_live_unique" ON "schedule_registrations" USING btree ("workflow_id") WHERE withdrawn_at is null;