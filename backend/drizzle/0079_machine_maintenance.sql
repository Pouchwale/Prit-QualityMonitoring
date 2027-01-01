ALTER TABLE "machine_breakdowns" ADD COLUMN "kind" text DEFAULT 'BREAKDOWN' NOT NULL;--> statement-breakpoint
ALTER TABLE "machine_breakdowns" ADD COLUMN "approved_minutes" integer;--> statement-breakpoint
ALTER TABLE "machine_breakdowns" ADD COLUMN "finished_at" timestamp with time zone;--> statement-breakpoint
INSERT INTO "settings" ("key", "value")
SELECT 'exceptionConfig', jsonb_object_agg(d."id", jsonb_build_object('hiddenReasonIds', jsonb_build_array(r."id"), 'limit', null))
FROM "departments" d JOIN "exception_reasons" r ON r."label" = 'Machine under maintenance' WHERE d."name" = 'IPQC (Print)'
HAVING count(*) > 0
ON CONFLICT ("key") DO UPDATE SET "updated_at" = now(), "value" = "settings"."value" || (
  SELECT jsonb_object_agg(e."key", jsonb_build_object(
    'hiddenReasonIds', coalesce("settings"."value" -> e."key" -> 'hiddenReasonIds', '[]'::jsonb) || (e."value" -> 'hiddenReasonIds'),
    'limit', "settings"."value" -> e."key" -> 'limit'))
  FROM jsonb_each(excluded."value") e);
