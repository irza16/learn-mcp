-- 3NF removes transitive dependencies: customer_name, customer_email and
-- customer_city, plus category_name (which depends on product_name), break the
-- rule when repeated in sales rows. Create empty tenant-scoped final tables.
CREATE SCHEMA IF NOT EXISTS sales;

CREATE TABLE sales.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE sales.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE sales.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id)
    REFERENCES sales.categories (org_id, category_id)
);

CREATE TABLE sales.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id)
    REFERENCES sales.customers (org_id, customer_id)
);

CREATE TABLE sales.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id)
    REFERENCES sales.orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id)
    REFERENCES sales.products (org_id, product_id)
);

COMMENT ON COLUMN sales.order_items.unit_price IS
  'Snapshot of the sale price on this order line; it must not change when the product catalog price changes.';

COMMENT ON COLUMN sales.customers.customer_id IS
  'Use the source customer email as the text ID when loading the staged sales data.';

COMMENT ON COLUMN sales.categories.category_id IS
  'Use the source category name as the text ID when loading the staged sales data.';

COMMENT ON COLUMN sales.products.product_id IS
  'Use the source product name as the text ID when loading the staged sales data.';
