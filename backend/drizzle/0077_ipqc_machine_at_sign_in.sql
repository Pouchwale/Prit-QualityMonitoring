ALTER TABLE "worker_shift_logins" ADD COLUMN "machine_id" uuid;--> statement-breakpoint
ALTER TABLE "worker_shift_logins" ADD COLUMN "machine_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "worker_shift_logins" ADD CONSTRAINT "worker_shift_logins_machine_id_machines_id_fk" FOREIGN KEY ("machine_id") REFERENCES "public"."machines"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
INSERT INTO "settings" ("key", "value")
SELECT 'viscosityOffMachines', jsonb_build_object('machineIds', coalesce(jsonb_agg("id"), '[]'::jsonb)) FROM "machines" WHERE "name" IN ('Gallus', 'AKO 320')
ON CONFLICT DO NOTHING;
