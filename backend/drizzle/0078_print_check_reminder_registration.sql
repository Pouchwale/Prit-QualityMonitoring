ALTER TABLE "activities" ADD COLUMN "reminder_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "activities" SET "reminder_only" = true, "updated_at" = now() WHERE "code" = 'POUCH-PRINTING-IPQC';--> statement-breakpoint
INSERT INTO "activities" ("name", "code", "department_id", "description", "module", "require_photo", "require_video", "require_job_no", "allow_manual", "monitoring", "grace_minutes")
SELECT 'Registration', 'POUCH-REGISTRATION-IPQC', "department_id", 'Registration of the print, every 10 minutes with a photo and a video', "module", false, false, "require_job_no", false, 'SHIFT', 10
FROM "activities" WHERE "code" = 'POUCH-PRINTING-IPQC' ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "activity_parameters" ("activity_id", "parameter_id", "sort_order", "is_required", "is_enabled", "require_photo", "require_video", "allow_na", "applies_when", "frequency", "interval_minutes")
SELECT r."id", ap."parameter_id", 0, true, true, true, true, false, 'ALWAYS', ap."frequency", ap."interval_minutes"
FROM "activity_parameters" ap
JOIN "activities" p ON p."id" = ap."activity_id" AND p."code" = 'POUCH-PRINTING-IPQC'
JOIN "parameters" pa ON pa."id" = ap."parameter_id" AND lower(pa."name") = 'registration'
JOIN "activities" r ON r."code" = 'POUCH-REGISTRATION-IPQC'
ON CONFLICT DO NOTHING;--> statement-breakpoint
DELETE FROM "activity_parameters" ap USING "activities" p, "parameters" pa
WHERE p."id" = ap."activity_id" AND p."code" = 'POUCH-PRINTING-IPQC' AND pa."id" = ap."parameter_id" AND lower(pa."name") = 'registration';--> statement-breakpoint
INSERT INTO "machine_activities" ("machine_id", "activity_id")
SELECT ma."machine_id", r."id" FROM "machine_activities" ma
JOIN "activities" p ON p."id" = ma."activity_id" AND p."code" = 'POUCH-PRINTING-IPQC'
JOIN "activities" r ON r."code" = 'POUCH-REGISTRATION-IPQC'
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "schedules" ("machine_id", "activity_id", "shift_id", "worker_id", "interval_minutes", "start_time", "end_time", "is_active", "mode", "module", "department_id", "machine_rotation")
SELECT s."machine_id", r."id", s."shift_id", s."worker_id", 10, s."start_time", s."end_time", true, s."mode", s."module", s."department_id", s."machine_rotation"
FROM "schedules" s
JOIN "activities" p ON p."id" = s."activity_id" AND p."code" = 'POUCH-PRINTING-IPQC'
JOIN "activities" r ON r."code" = 'POUCH-REGISTRATION-IPQC'
WHERE s."is_active" AND NOT EXISTS (SELECT 1 FROM "schedules" x WHERE x."activity_id" = r."id");
