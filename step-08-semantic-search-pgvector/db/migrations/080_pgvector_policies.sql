-- Step 08: Search by meaning with pgvector on Neon.
-- Enables pgvector, adds tenant-scoped policy_documents and policy_passages
-- under forced row-level security, and adds description + description_embedding
-- to sales.products with one plain sentence per sample product.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(btrim(title)) > 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line > 0),
  content TEXT NOT NULL CHECK (length(btrim(content)) > 0),
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Grant the app role ("connector") only the table privileges the MCP tools need:
-- SELECT for search_sales_policy, and INSERT/UPDATE/DELETE for the admin-only
-- add_policy_document tool that replaces a document in one transaction.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.policy_documents, public.policy_passages
  TO "connector";
REVOKE TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.policy_documents, public.policy_passages
  FROM "connector", PUBLIC;

ALTER TABLE sales.products
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Backfill one plain sentence per sample product across every tenant database.
-- Runs directly (when the owner role bypasses RLS) and also loops over the known
-- sample orgs with app.tenant_id set so it still populates rows if FORCE RLS
-- applies to the current role.
DO $$
DECLARE
  v_org TEXT;
BEGIN
  FOR v_org IN
    SELECT unnest(ARRAY[NULL, 'demo', 'org-shared-sample', 'org-enterprise-sample'])
  LOOP
    IF v_org IS NOT NULL THEN
      PERFORM set_config('app.tenant_id', v_org, true);
    END IF;

    UPDATE sales.products
    SET description = CASE name
      -- Demo catalog (20 products)
      WHEN 'Ballpoint Pen' THEN 'Smooth blue-ink click ballpoint pen for everyday office and warehouse writing.'
      WHEN 'A4 Notebook' THEN 'Ruled A4 spiral notebook with 160 sheets for meeting notes and stock logs.'
      WHEN 'A4 Paper Ream' THEN '500-sheet ream of 80gsm bright white A4 paper for laser and inkjet printers.'
      WHEN 'Marker Set' THEN 'Pack of four quick-dry permanent markers for labeling cartons and shelves.'
      WHEN 'Stapler' THEN 'Heavy-duty desktop metal stapler that binds up to 25 sheets of paper.'
      WHEN 'Dish Soap' THEN 'Concentrated lemon dishwashing liquid that cuts grease on kitchenware and utensils.'
      WHEN 'Laundry Detergent' THEN 'Low-foam washing powder formulated for stain removal in front- and top-load machines.'
      WHEN 'Floor Cleaner' THEN 'Pine-scented disinfectant liquid for mopping tiled, concrete, and vinyl floors.'
      WHEN 'LED Bulb' THEN 'Energy-saving 12W warm-white LED bulb with a standard screw base for indoor lighting.'
      WHEN 'Storage Box' THEN 'Stackable clear plastic bin with a snap-lock lid for organizing parts and supplies.'
      WHEN 'Hand Wash' THEN 'Gentle antibacterial liquid hand soap in a pump bottle for washrooms and breakrooms.'
      WHEN 'Shampoo' THEN 'Mild daily-use hair shampoo suitable for all hair types in a 400ml bottle.'
      WHEN 'Toothpaste' THEN 'Fluoride mint toothpaste for daily cavity protection and fresh breath.'
      WHEN 'Sanitary Pads' THEN 'Breathable cotton-top sanitary pads with wings for reliable daytime protection.'
      WHEN 'Sunscreen' THEN 'Water-resistant SPF 50 broad-spectrum lotion for outdoor UV protection.'
      WHEN 'Basmati Rice 5kg' THEN 'Aged long-grain aromatic basmati rice packed in a 5kg resealable pantry sack.'
      WHEN 'Cooking Oil 1L' THEN 'Refined vegetable cooking oil in a 1-liter bottle for frying and everyday cooking.'
      WHEN 'Tea 500g' THEN 'Rich black loose-leaf tea blend in a 500g foil-sealed pouch.'
      WHEN 'Sugar 1kg' THEN 'Fine white granulated cane sugar packed in a 1kg moisture-resistant bag.'
      WHEN 'Red Lentils 1kg' THEN 'Split red masoor lentils, cleaned and packed in a 1kg bag for quick cooking.'
      -- Shared-tier sample company (org-shared-sample)
      WHEN 'Industrial Pallet Wrap' THEN 'Heavy-gauge stretch film roll for securing stacked freight pallets during transit and warehouse storage.'
      WHEN 'Heavy-Duty Shipping Carton' THEN 'Double-walled corrugated cardboard box built to protect heavy parcels in long-distance shipping.'
      -- Enterprise-tier sample company (org-enterprise-sample)
      WHEN 'Insulated Thermal Crate' THEN 'Medical-grade insulated cold-chain container that keeps vaccines and temperature-sensitive pharmaceuticals cold during transport.'
      WHEN 'RFID Scanner Dock' THEN 'Fixed warehouse charging and sync station for handheld RFID barcode scanners used in automated depot inventory.'
      ELSE description
    END
    WHERE description IS NULL;
  END LOOP;

  PERFORM set_config('app.tenant_id', '', true);
END
$$;
