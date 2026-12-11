CREATE TABLE "device_contact_days" (
	"device_id" uuid NOT NULL,
	"day" text NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "device_contact_days_device_id_day_pk" PRIMARY KEY("device_id","day")
);
--> statement-breakpoint
CREATE TABLE "run_waits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"site_origin" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "step_logs" ADD COLUMN "capture_method" text;--> statement-breakpoint
ALTER TABLE "device_contact_days" ADD CONSTRAINT "device_contact_days_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_waits" ADD CONSTRAINT "run_waits_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "run_waits_run_kind_open_unique" ON "run_waits" USING btree ("run_id","kind") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "run_waits_run_id_idx" ON "run_waits" USING btree ("run_id");