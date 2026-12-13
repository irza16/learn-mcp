REVOKE TRUNCATE ON ALL TABLES IN SCHEMA sales
  FROM "connector", PUBLIC;
REVOKE TRUNCATE ON TABLE staging.flat_sales_1nf
  FROM "connector", PUBLIC;

ALTER DEFAULT PRIVILEGES IN SCHEMA sales
  REVOKE TRUNCATE ON TABLES FROM "connector", PUBLIC;

ALTER DEFAULT PRIVILEGES IN SCHEMA public, sales
  REVOKE EXECUTE ON FUNCTIONS FROM "connector", PUBLIC;

DO $$
DECLARE
  routine RECORD;
  relation RECORD;
  attribute RECORD;
BEGIN
  FOR routine IN
    SELECT n.nspname, p.proname, p.prokind,
           pg_get_function_identity_arguments(p.oid) AS identity_arguments
    FROM pg_catalog.pg_proc AS p
    JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
    WHERE n.nspname <> 'information_schema'
      AND left(n.nspname, 3) <> 'pg_'
      AND has_schema_privilege('connector', n.oid, 'USAGE')
      AND p.prosecdef
      AND p.prokind IN ('f', 'p')
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON %s %I.%I(%s) FROM "connector", PUBLIC',
      CASE routine.prokind WHEN 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
      routine.nspname,
      routine.proname,
      routine.identity_arguments
    );
  END LOOP;

  FOR relation IN
    SELECT n.nspname, c.relname
    FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname <> 'information_schema'
      AND left(n.nspname, 3) <> 'pg_'
      AND has_schema_privilege('connector', n.oid, 'USAGE')
      AND c.relkind = 'v'
  LOOP
    EXECUTE format(
      'ALTER VIEW %I.%I SET (security_invoker = true)',
      relation.nspname,
      relation.relname
    );
  END LOOP;

  FOR relation IN
    SELECT n.nspname, c.relname
    FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    WHERE n.nspname <> 'information_schema'
      AND left(n.nspname, 3) <> 'pg_'
      AND has_schema_privilege('connector', n.oid, 'USAGE')
      AND c.relkind = 'm'
  LOOP
    EXECUTE format(
      'REVOKE SELECT ON TABLE %I.%I FROM "connector", PUBLIC',
      relation.nspname,
      relation.relname
    );
  END LOOP;

  FOR attribute IN
    SELECT n.nspname, c.relname, a.attname
    FROM pg_catalog.pg_class AS c
    JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute AS a ON a.attrelid = c.oid
    WHERE n.nspname <> 'information_schema'
      AND left(n.nspname, 3) <> 'pg_'
      AND has_schema_privilege('connector', n.oid, 'USAGE')
      AND c.relkind = 'm'
      AND a.attnum > 0
      AND NOT a.attisdropped
  LOOP
    EXECUTE format(
      'REVOKE SELECT (%I) ON TABLE %I.%I FROM "connector", PUBLIC',
      attribute.attname,
      attribute.nspname,
      attribute.relname
    );
  END LOOP;
END
$$;
