CREATE TYPE "public"."day_off_kind" AS ENUM('DEPARTMENT_WEEKLY', 'WORKER_WEEKLY', 'WORKER_DATE');--> statement-breakpoint
CREATE TABLE "day_offs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "day_off_kind" NOT NULL,
	"department_id" uuid,
	"worker_id" uuid,
	"weekday" integer,
	"date" date,
	"note" text,
	"created_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "day_offs" ADD CONSTRAINT "day_offs_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_offs" ADD CONSTRAINT "day_offs_worker_id_users_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "day_offs" ADD CONSTRAINT "day_offs_created_by_id_users_id_fk" FOREIGN KEY ("created_by_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "day_offs_department_idx" ON "day_offs" USING btree ("department_id");--> statement-breakpoint
CREATE INDEX "day_offs_worker_idx" ON "day_offs" USING btree ("worker_id");