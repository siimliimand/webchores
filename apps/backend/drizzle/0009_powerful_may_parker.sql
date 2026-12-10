CREATE TABLE "run_change_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" text NOT NULL,
	"run_id" uuid NOT NULL,
	"change_count" integer NOT NULL,
	"baseline_saved_count" integer,
	"lines" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_change_lines_run_unique" UNIQUE("run_id")
);
--> statement-breakpoint
ALTER TABLE "run_change_lines" ADD CONSTRAINT "run_change_lines_account_id_user_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_change_lines" ADD CONSTRAINT "run_change_lines_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "run_change_lines_expires_at_idx" ON "run_change_lines" USING btree ("expires_at");