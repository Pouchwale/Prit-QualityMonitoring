CREATE TABLE "roll_change_rows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"date" date NOT NULL,
	"machine" text NOT NULL,
	"operator" text NOT NULL,
	"po" text NOT NULL,
	"item_code" text NOT NULL,
	"run_metres" double precision NOT NULL,
	"roll_changes" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "roll_change_rows_date_idx" ON "roll_change_rows" USING btree ("date");--> statement-breakpoint
CREATE INDEX "roll_change_rows_po_idx" ON "roll_change_rows" USING btree ("po");