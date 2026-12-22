-- Update anomaly: changing the city on one repeated sales row leaves the
-- same customer's other rows with the old value. Roll back the demonstration.
BEGIN;

UPDATE staging.flat_sales
SET customer_city = 'Multan'
WHERE order_id = 'ORD-2026-0001'
  AND product_name = 'Laundry Detergent';

SELECT customer_name, customer_email, customer_city, count(*) AS line_count
FROM staging.flat_sales
WHERE customer_email = 'ayesha.malik@stockroom.example'
GROUP BY customer_name, customer_email, customer_city
ORDER BY customer_city;

ROLLBACK;

-- Insert anomaly: a product cannot be recorded without inventing order and
-- customer values. Catch the required-column violation so no row is added.
DO $$
BEGIN
  BEGIN
    INSERT INTO staging.flat_sales (
      order_id,
      order_date,
      customer_name,
      customer_email,
      customer_city,
      product_name,
      category_name,
      unit_price,
      quantity
    )
    VALUES (
      NULL,
      NULL,
      NULL,
      NULL,
      NULL,
      'New Pantry Product',
      'Pantry',
      500.00,
      1
    );
    RAISE EXCEPTION 'The product-only insert unexpectedly succeeded.';
  EXCEPTION
    WHEN not_null_violation THEN
      RAISE NOTICE
        'Insert anomaly: product details require unrelated order and customer values.';
  END;
END;
$$;

-- Delete anomaly: removing every sale of a product also removes its only
-- stored category and price facts. Roll back the demonstration.
BEGIN;

DELETE FROM staging.flat_sales
WHERE product_name = 'Hand Wash';

SELECT count(*) AS remaining_hand_wash_rows
FROM staging.flat_sales
WHERE product_name = 'Hand Wash';

ROLLBACK;
