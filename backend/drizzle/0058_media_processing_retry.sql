ALTER TABLE "media" ADD COLUMN "processing_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "processing_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "processing_error" text;--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "processed_at" timestamp with time zone;--> statement-breakpoint
-- Videos whose compression failed once (never retried before) go back into the queue; their uploaded file is kept either way.
UPDATE "media" SET "processing" = 'PENDING' WHERE "kind" = 'VIDEO' AND "processing" = 'FAILED';
