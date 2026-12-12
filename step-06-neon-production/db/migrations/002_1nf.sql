-- 1NF requires one value per cell; product_name can contain several products.
-- Split comma-separated product names into individual order lines and add line_no.
CREATE TABLE staging.flat_sales_1nf (
  order_id TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (order_id, line_no)
);

WITH expanded AS (
  SELECT
    flat_sales.*,
    btrim(product.product_name) AS single_product_name,
    product.position,
    cardinality(string_to_array(flat_sales.product_name, ', ')) AS product_count
  FROM staging.flat_sales AS flat_sales
  CROSS JOIN LATERAL unnest(string_to_array(flat_sales.product_name, ', '))
    WITH ORDINALITY AS product(product_name, position)
),
priced_lines AS (
  SELECT
    expanded.*,
    CASE
      WHEN expanded.product_count = 1 THEN expanded.unit_price
      ELSE (
        SELECT other_sale.unit_price
        FROM staging.flat_sales AS other_sale
        WHERE other_sale.product_name = expanded.single_product_name
          AND other_sale.order_id <> expanded.order_id
        ORDER BY other_sale.order_id
        LIMIT 1
      )
    END AS product_unit_price
  FROM expanded
)
INSERT INTO staging.flat_sales_1nf (
  order_id,
  line_no,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  product_name,
  category_name,
  unit_price,
  quantity
)
SELECT
  order_id,
  row_number() OVER (
    PARTITION BY order_id
    ORDER BY single_product_name, position
  )::integer,
  order_date,
  customer_name,
  customer_email,
  customer_city,
  single_product_name,
  category_name,
  product_unit_price,
  CASE WHEN product_count > 1 THEN 1 ELSE quantity END
FROM priced_lines;
