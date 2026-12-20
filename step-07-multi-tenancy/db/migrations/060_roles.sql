DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE rolname = 'connector'
  ) THEN
    EXECUTE 'CREATE ROLE "connector" LOGIN NOSUPERUSER NOBYPASSRLS';
  END IF;

  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO %I',
    current_database(),
    'connector'
  );
END
$$;

GRANT USAGE ON SCHEMA public, sales, staging TO "connector";
GRANT SELECT ON TABLE staging.flat_sales_1nf TO "connector";
GRANT SELECT, INSERT, UPDATE, DELETE
  ON ALL TABLES IN SCHEMA sales
  TO "connector";
GRANT USAGE, SELECT
  ON ALL SEQUENCES IN SCHEMA sales
  TO "connector";

ALTER DEFAULT PRIVILEGES IN SCHEMA sales
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "connector";
ALTER DEFAULT PRIVILEGES IN SCHEMA sales
  GRANT USAGE, SELECT ON SEQUENCES TO "connector";
