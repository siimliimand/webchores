CREATE TABLE "pilot_accounts" (
	"account_id" text PRIMARY KEY NOT NULL,
	"price_group_seen" integer NOT NULL,
	"price_converted" integer NOT NULL,
	"deposit_dollars" integer DEFAULT 0 NOT NULL,
	"deposit_paid_at" timestamp with time zone,
	"pilot_start_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pilot_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" text NOT NULL,
	"amount_dollars" integer NOT NULL,
	"paid_at" timestamp with time zone NOT NULL,
	"corrects_payment_id" uuid,
	"note" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" text NOT NULL,
	"bucket" text NOT NULL,
	"blocks" integer NOT NULL,
	"happened_at" timestamp with time zone NOT NULL,
	"workflow_id" uuid,
	"note" text,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "pilot_accounts" ADD CONSTRAINT "pilot_accounts_account_id_user_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pilot_payments" ADD CONSTRAINT "pilot_payments_account_id_user_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pilot_payments" ADD CONSTRAINT "pilot_payments_corrects_payment_id_pilot_payments_id_fk" FOREIGN KEY ("corrects_payment_id") REFERENCES "public"."pilot_payments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_log" ADD CONSTRAINT "support_log_account_id_user_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "support_log" ADD CONSTRAINT "support_log_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "pilot_payments_account_idx" ON "pilot_payments" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "support_log_account_idx" ON "support_log" USING btree ("account_id");