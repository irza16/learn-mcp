-- Tenant routing directory: maps an organization to its isolation tier and
-- the Worker Hyperdrive binding that reaches its database. Companies with no
-- row here default to the shared tier on HYPERDRIVE.
CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  database_binding TEXT NOT NULL CHECK (length(btrim(database_binding)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (tier = 'shared' AND database_binding = 'HYPERDRIVE')
    OR (tier = 'enterprise' AND database_binding <> 'HYPERDRIVE')
  )
);

ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.tenants;
CREATE POLICY tenant_isolation ON public.tenants
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT ON TABLE public.tenants TO "connector";
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.tenants FROM "connector", PUBLIC;
