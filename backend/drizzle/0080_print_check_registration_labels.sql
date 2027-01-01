-- Registration back in the Print check, as it was before 0078 (Pass / Fail with a photo), for every item.
-- The Registration check every 10 minutes stays as it is.
INSERT INTO "activity_parameters" ("activity_id", "parameter_id", "sort_order", "is_required", "is_enabled", "require_photo", "require_video", "allow_na", "applies_when", "frequency", "interval_minutes")
SELECT p."id", ap."parameter_id", 3, true, true, true, false, false, 'ALWAYS', ap."frequency", ap."interval_minutes"
FROM "activity_parameters" ap
JOIN "activities" r ON r."id" = ap."activity_id" AND r."code" = 'POUCH-REGISTRATION-IPQC'
JOIN "parameters" pa ON pa."id" = ap."parameter_id" AND lower(pa."name") = 'registration'
JOIN "activities" p ON p."code" = 'POUCH-PRINTING-IPQC'
ON CONFLICT DO NOTHING;
