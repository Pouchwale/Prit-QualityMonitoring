ALTER TABLE "activities" ADD COLUMN "round_group" text;--> statement-breakpoint
ALTER TABLE "activities" ADD COLUMN "rounds_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "quality_checks" ADD COLUMN "round_key" text;--> statement-breakpoint
UPDATE "activities" SET "round_group" = 'Pouch', "rounds_from" = now() WHERE "code" = 'ROUTINE-QC-pouch';--> statement-breakpoint
UPDATE "activities" SET "round_group" = 'Lamination', "rounds_from" = now() WHERE "code" IN ('LAMINATION-1H', 'LAMINATION-GSM-2H', 'Lamination-Treatment');
--> statement-breakpoint
UPDATE "quality_checks" AS "c" SET "round_key" = "a"."round_group" || '|' || to_char("c"."scheduled_at" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
FROM "activities" AS "a", "shifts" AS "s"
WHERE "a"."id" = "c"."activity_id" AND "s"."id" = "c"."shift_id" AND "a"."round_group" IS NOT NULL
  AND "c"."schedule_id" IS NOT NULL AND "c"."status" = 'PENDING' AND "c"."scheduled_at" > now()
  AND ("c"."scheduled_at" AT TIME ZONE 'Asia/Kolkata')::time = "s"."start_time"::time;
