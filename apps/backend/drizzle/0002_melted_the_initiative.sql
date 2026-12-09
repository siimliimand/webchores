CREATE TABLE "account_settings" (
	"account_id" text PRIMARY KEY NOT NULL,
	"offline_alert_after_days" integer DEFAULT 3 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "offline_notified_period_id" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "superseded_by" jsonb;--> statement-breakpoint
ALTER TABLE "account_settings" ADD CONSTRAINT "account_settings_account_id_user_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;