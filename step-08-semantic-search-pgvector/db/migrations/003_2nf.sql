-- 2NF removes partial dependencies in (order_id, line_no): customer_name,
-- customer_email and customer_city depend on order_id; category_name and the
-- catalog unit_price depend on product_name. Split them into order, product
-- and order-item tables while preserving the per-order-line sale price.
CREATE TABLE staging.orders_2nf (
  order_id TEXT PRIMARY KEY,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL
);

INSERT INTO staging.orders_2nf (
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
)
SELECT DISTINCT
  order_id,
  order_date,
  customer_name,
  customer_email,
  customer_city
FROM staging.flat_sales_1nf;

CREATE TABLE staging.products_2nf (
  product_name TEXT PRIMARY KEY,
  category_name TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0)
);

INSERT INTO staging.products_2nf (product_name, category_name, unit_price)
SELECT DISTINCT ON (product_name)
  product_name,
  category_name,
  unit_price
FROM staging.flat_sales_1nf
ORDER BY product_name, unit_price;

CREATE TABLE staging.order_items_2nf (
  order_id TEXT NOT NULL REFERENCES staging.orders_2nf (order_id),
  line_no INTEGER NOT NULL,
  product_name TEXT NOT NULL REFERENCES staging.products_2nf (product_name),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price >= 0),
  PRIMARY KEY (order_id, line_no)
);

INSERT INTO staging.order_items_2nf (
  order_id,
  line_no,
  product_name,
  quantity,
  unit_price
)
SELECT
  order_id,
  line_no,
  product_name,
  quantity,
  unit_price
FROM staging.flat_sales_1nf;

COMMENT ON COLUMN staging.order_items_2nf.unit_price IS
  'Sale-price snapshot for this order line, distinct from the product catalog price.';
