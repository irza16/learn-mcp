export const createOrderQueries = {
  customer: `
    SELECT customer_id
    FROM sales.customers
    WHERE org_id = $1 AND customer_id = $2
    FOR KEY SHARE
  `,
  insertOrder: `
    INSERT INTO sales.orders (org_id, order_id, customer_id, order_date)
    VALUES ($1, $2, $3, CURRENT_DATE)
  `,
  product: `
    SELECT unit_price::text AS unit_price
    FROM sales.products
    WHERE org_id = $1 AND product_id = $2
    FOR SHARE
  `,
  insertItem: `
    INSERT INTO sales.order_items
      (org_id, order_id, line_no, product_id, quantity, unit_price)
    VALUES ($1, $2, $3, $4, $5, $6)
  `,
  readOrder: `
    SELECT orders.order_date::text AS order_date,
           coalesce(sum(order_items.quantity * order_items.unit_price), 0::numeric)::text AS total
    FROM sales.orders AS orders
    LEFT JOIN sales.order_items AS order_items
      ON order_items.org_id = orders.org_id
     AND order_items.order_id = orders.order_id
    WHERE orders.org_id = $1 AND orders.order_id = $2
    GROUP BY orders.order_date
  `,
} as const;
