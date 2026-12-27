ALTER TABLE "leave_requests" ADD COLUMN "requested_time_to" text;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD COLUMN "machine_from_id" uuid;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD COLUMN "machine_to_id" uuid;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_machine_from_id_machines_id_fk" FOREIGN KEY ("machine_from_id") REFERENCES "public"."machines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_machine_to_id_machines_id_fk" FOREIGN KEY ("machine_to_id") REFERENCES "public"."machines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
INSERT INTO "leave_types" ("name", "code", "annual_quota", "is_paid", "allow_half_day", "sort_order", "kind")
SELECT 'Time Off', 'TO', NULL, true, false, 3, 'TIME_OFF' WHERE NOT EXISTS (SELECT 1 FROM "leave_types" WHERE "kind" = 'TIME_OFF')
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "leave_types" ("name", "code", "annual_quota", "is_paid", "allow_half_day", "sort_order", "kind")
SELECT 'Machine Change', 'MC', NULL, true, false, 4, 'MACHINE_CHANGE' WHERE NOT EXISTS (SELECT 1 FROM "leave_types" WHERE "kind" = 'MACHINE_CHANGE')
ON CONFLICT DO NOTHING;
