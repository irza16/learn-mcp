-- Per-company settings stored in Neon with forced row-level security.
-- Cached in Workers KV under tenantKey(ctx, "settings") and cleared on update.
CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 10000.00 CHECK (sales_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.company_settings;
CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON TABLE public.company_settings TO "connector";
REVOKE DELETE, TRUNCATE ON TABLE public.company_settings FROM "connector", PUBLIC;
