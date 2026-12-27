UPDATE "activities" SET "round_group" = 'GSM' WHERE "code" = 'LAMINATION-GSM-2H' AND "round_group" = 'Lamination';--> statement-breakpoint
UPDATE "quality_checks" AS "c" SET "round_key" = 'GSM|' || split_part("c"."round_key", '|', 2)
FROM "activities" AS "a"
WHERE "a"."id" = "c"."activity_id" AND "a"."code" = 'LAMINATION-GSM-2H' AND "c"."round_key" LIKE 'Lamination|%'
  AND "c"."status" = 'PENDING' AND "c"."scheduled_at" > now();
