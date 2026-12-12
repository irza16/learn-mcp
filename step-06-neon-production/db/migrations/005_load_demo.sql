-- Resolve the customer_city update anomaly by keeping the city from each
-- customer's most recent order (and the highest order_id when dates tie).
SELECT set_config('app.tenant_id', 'demo', true);

INSERT INTO sales.categories (org_id, category_id, name)
SELECT DISTINCT
  'demo',
  category_name,
  category_name
FROM staging.products_2nf
WHERE true
ON CONFLICT DO NOTHING;

INSERT INTO sales.products (
  org_id,
  product_id,
  category_id,
  name,
  unit_price
)
SELECT
  'demo',
  product_name,
  category_name,
  product_name,
  unit_price
FROM staging.products_2nf
WHERE true
ON CONFLICT DO NOTHING;

INSERT INTO sales.customers (
  org_id,
  customer_id,
  name,
  email,
  city
)
SELECT DISTINCT ON (customer_email)
  'demo',
  customer_email,
  customer_name,
  customer_email,
  customer_city
FROM staging.orders_2nf
WHERE true
ORDER BY customer_email, order_date DESC, order_id DESC
ON CONFLICT DO NOTHING;

INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
SELECT
  'demo',
  order_id,
  customer_email,
  order_date
FROM staging.orders_2nf
WHERE true
ON CONFLICT DO NOTHING;

INSERT INTO sales.order_items (
  org_id,
  order_id,
  line_no,
  product_id,
  quantity,
  unit_price
)
SELECT
  'demo',
  order_id,
  line_no,
  product_name,
  quantity,
  unit_price
FROM staging.order_items_2nf
WHERE true
ON CONFLICT DO NOTHING;
