CREATE TABLE "workflow_audit" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" text NOT NULL,
	"workflow_id" uuid NOT NULL,
	"version" integer,
	"event" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_id" text NOT NULL,
	"detail" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_audit" ADD CONSTRAINT "workflow_audit_account_id_user_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_audit" ADD CONSTRAINT "workflow_audit_workflow_id_workflows_id_fk" FOREIGN KEY ("workflow_id") REFERENCES "public"."workflows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_audit_workflow_at_idx" ON "workflow_audit" USING btree ("workflow_id","at");--> statement-breakpoint
CREATE INDEX "workflow_audit_account_at_idx" ON "workflow_audit" USING btree ("account_id","at");