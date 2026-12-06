ALTER TABLE "department_mappings" ADD COLUMN "product_name" text;--> statement-breakpoint
UPDATE "department_mappings" SET "product_name" = CASE upper("prefix") WHEN 'FGLA' THEN 'Label' WHEN 'FGSL' THEN 'Sleeve' WHEN 'FGPO' THEN 'Pouch' END WHERE upper("prefix") IN ('FGLA', 'FGSL', 'FGPO');
