ALTER TABLE "leave_requests" ADD COLUMN "approver_id" uuid;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD COLUMN "participant_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_approver_id_users_id_fk" FOREIGN KEY ("approver_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;