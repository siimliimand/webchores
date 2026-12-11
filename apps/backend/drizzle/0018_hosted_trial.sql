CREATE TABLE "ai_trials" (
	"account_id" text PRIMARY KEY NOT NULL,
	"state" text DEFAULT 'unused' NOT NULL,
	"workflow_id" uuid,
	"started_at" timestamp with time zone,
	"used_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_usage" ADD COLUMN "trial" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_trials" ADD CONSTRAINT "ai_trials_account_id_user_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_trials" ADD CONSTRAINT "ai_trials_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE set null ON UPDATE no action;