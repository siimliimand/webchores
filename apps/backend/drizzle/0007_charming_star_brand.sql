CREATE TABLE "deletion_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"kind" text NOT NULL,
	"counts" jsonb NOT NULL,
	"requested_via" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "revoked_device_tokens" (
	"token_hash" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
