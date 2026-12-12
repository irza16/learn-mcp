CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0)
);

WITH customers (customer_no, customer_name, customer_email, customer_city) AS (
  VALUES
    (1, 'Ayesha Malik', 'ayesha.malik@stockroom.example', 'Karachi'),
    (2, 'Bilal Ahmed', 'bilal.ahmed@stockroom.example', 'Lahore'),
    (3, 'Sana Qureshi', 'sana.qureshi@stockroom.example', 'Islamabad'),
    (4, 'Hamza Siddiqui', 'hamza.siddiqui@stockroom.example', 'Rawalpindi'),
    (5, 'Zainab Khan', 'zainab.khan@stockroom.example', 'Peshawar'),
    (6, 'Usman Raza', 'usman.raza@stockroom.example', 'Faisalabad'),
    (7, 'Hira Sheikh', 'hira.sheikh@stockroom.example', 'Multan'),
    (8, 'Danish Iqbal', 'danish.iqbal@stockroom.example', 'Hyderabad'),
    (9, 'Mariam Javed', 'mariam.javed@stockroom.example', 'Quetta'),
    (10, 'Farhan Ali', 'farhan.ali@stockroom.example', 'Lahore'),
    (11, 'Noor Hussain', 'noor.hussain@stockroom.example', 'Sialkot'),
    (12, 'Taha Mahmood', 'taha.mahmood@stockroom.example', 'Gujranwala'),
    (13, 'Sara Butt', 'sara.butt@stockroom.example', 'Bahawalpur'),
    (14, 'Kamran Shah', 'kamran.shah@stockroom.example', 'Sukkur'),
    (15, 'Amna Tariq', 'amna.tariq@stockroom.example', 'Karachi')
),
products (product_no, product_name, category_name, unit_price) AS (
  VALUES
    (1, 'Ballpoint Pen', 'Stationery', 25.00::numeric),
    (2, 'A4 Notebook', 'Stationery', 140.00::numeric),
    (3, 'A4 Paper Ream', 'Stationery', 750.00::numeric),
    (4, 'Marker Set', 'Stationery', 220.00::numeric),
    (5, 'Stapler', 'Stationery', 380.00::numeric),
    (6, 'Dish Soap', 'Household', 180.00::numeric),
    (7, 'Laundry Detergent', 'Household', 650.00::numeric),
    (8, 'Floor Cleaner', 'Household', 320.00::numeric),
    (9, 'LED Bulb', 'Household', 250.00::numeric),
    (10, 'Storage Box', 'Household', 900.00::numeric),
    (11, 'Hand Wash', 'Personal Care', 280.00::numeric),
    (12, 'Shampoo', 'Personal Care', 550.00::numeric),
    (13, 'Toothpaste', 'Personal Care', 210.00::numeric),
    (14, 'Sanitary Pads', 'Personal Care', 450.00::numeric),
    (15, 'Sunscreen', 'Personal Care', 1200.00::numeric),
    (16, 'Basmati Rice 5kg', 'Pantry', 1450.00::numeric),
    (17, 'Cooking Oil 1L', 'Pantry', 620.00::numeric),
    (18, 'Tea 500g', 'Pantry', 850.00::numeric),
    (19, 'Sugar 1kg', 'Pantry', 170.00::numeric),
    (20, 'Red Lentils 1kg', 'Pantry', 360.00::numeric)
),
numbered_lines AS (
  SELECT
    line_number,
    ((line_number - 1) / 3) + 1 AS order_number
  FROM generate_series(1, 150) AS series(line_number)
)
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
SELECT
  'ORD-2026-' || lpad(numbered_lines.order_number::text, 4, '0'),
  DATE '2026-01-01' + ((numbered_lines.order_number - 1) * 364 / 49),
  customers.customer_name,
  customers.customer_email,
  CASE
    WHEN customers.customer_no = 1 AND numbered_lines.order_number >= 16
      THEN 'Multan'
    WHEN customers.customer_no = 10 AND numbered_lines.order_number >= 25
      THEN 'Islamabad'
    ELSE customers.customer_city
  END,
  CASE numbered_lines.line_number
    WHEN 22 THEN 'Ballpoint Pen, A4 Notebook'
    WHEN 76 THEN 'Basmati Rice 5kg, Cooking Oil 1L'
    WHEN 130 THEN 'Dish Soap, Laundry Detergent'
    ELSE products.product_name
  END,
  CASE numbered_lines.line_number
    WHEN 22 THEN 'Stationery'
    WHEN 76 THEN 'Pantry'
    WHEN 130 THEN 'Household'
    ELSE products.category_name
  END,
  CASE numbered_lines.line_number
    WHEN 22 THEN 165.00
    WHEN 76 THEN 2070.00
    WHEN 130 THEN 830.00
    ELSE products.unit_price
  END,
  CASE
    WHEN numbered_lines.line_number IN (22, 76, 130) THEN 1
    ELSE ((numbered_lines.line_number * 13) % 10) + 1
  END
FROM numbered_lines
JOIN customers
  ON customers.customer_no = ((numbered_lines.order_number - 1) % 15) + 1
JOIN products
  ON products.product_no = ((numbered_lines.line_number * 7 - 1) % 20) + 1;
