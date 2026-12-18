ALTER TABLE "users" ADD COLUMN "gp3_username" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_gp3_username_unique" UNIQUE("gp3_username");