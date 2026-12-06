ALTER TABLE "quality_checks" ADD COLUMN "missed_from_status" "check_status";--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "missed_reason" text;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "missed_by_name" text;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "missed_marked_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "missed_seen_at" timestamp with time zone;