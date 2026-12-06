ALTER TABLE "exceptions" ADD COLUMN "result" text;--> statement-breakpoint
ALTER TABLE "exception_reasons" ADD COLUMN "requires_result" boolean DEFAULT false NOT NULL;