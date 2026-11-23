-- Exception Configuration: QC workers are in the Pouch department; they no longer get these four
-- exceptions. Other departments keep every exception. An existing configuration is never overwritten.
INSERT INTO "settings" ("key", "value")
SELECT
  'exceptionConfig',
  jsonb_build_object(
    d."id"::text,
    jsonb_build_object(
      'hiddenReasonIds',
      (
        SELECT coalesce(jsonb_agg(r."id"::text), '[]'::jsonb)
        FROM "exception_reasons" r
        WHERE lower(trim(r."label")) IN ('job break', 'white viscosity', 'registration', 'proofing')
      ),
      'limit',
      NULL::integer
    )
  )
FROM "departments" d
WHERE upper(d."code") = 'POUCH'
ON CONFLICT ("key") DO NOTHING;
