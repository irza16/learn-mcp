Live /mcp URL: https://learn-mcp-step-05.iz1.workers.dev/mcp

# Step 05 Notes: Relational Databases

## Normal forms walkthrough

### First normal form (1NF)

**Rule:** Each cell contains one value; a row must not store a list of products in one field.

**What broke it:** `staging.flat_sales.product_name` held multiple products in three rows, such as `Ballpoint Pen, A4 Notebook`.

**How it was fixed:** `db/migrations/002_1nf.sql` split each product list into one row per product, added `line_no` to identify a row within its order, and looked up each split product's unit price from other sales rows.

### Second normal form (2NF)

**Rule:** Every non-key detail must depend on the whole key. In the 1NF table, the key is `(order_id, line_no)`.

**What broke it:** `customer_name`, `customer_email`, and `customer_city` depended only on `order_id`. Product details—`category_name` and catalog `unit_price`—depended on `product_name`, not on the whole order-line key.

**How it was fixed:** `db/migrations/003_2nf.sql` moved order/customer details into `staging.orders_2nf` and product details into `staging.products_2nf`. `staging.order_items_2nf` keeps the order-line key, product, quantity, and the price charged on that sale.

### Third normal form (3NF)

**Rule:** Non-key details depend on the key, the whole key, and nothing but the key; one non-key detail should not determine another.

**What broke it:** In the flat sales rows, `customer_email` identified `customer_name` and `customer_city`; `product_name` identified `category_name`. Those details were repeated with each order line rather than stored with the customer or product.

**How it was fixed:** `db/migrations/004_3nf_schema.sql` created separate tenant-scoped `sales.customers`, `sales.categories`, `sales.products`, `sales.orders`, and `sales.order_items` tables. `db/migrations/005_load_demo.sql` then loads the normalized demo rows into those tables.

## Why `order_items.unit_price` is a deliberate copy

`sales.products.unit_price` is the current catalog price. `sales.order_items.unit_price` records the price actually charged for that product on that order line. It is a historical snapshot: changing a product's catalog price later must not rewrite the price on an old sale.

Customers who had two cities in the flat data (Ayesha and Farhan) end up with one city each in `sales.customers`: `005_load_demo.sql` keeps the city from their most recent order, which removes the update anomaly.

## Sales data relationships

```mermaid
erDiagram
    CUSTOMERS ||--o{ ORDERS : places
    CATEGORIES ||--o{ PRODUCTS : groups
    ORDERS ||--|{ ORDER_ITEMS : contains
    PRODUCTS ||--o{ ORDER_ITEMS : appears_on

    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
    }
    CATEGORIES {
        text org_id PK
        text category_id PK
        text name UK
    }
    PRODUCTS {
        text org_id PK
        text product_id PK
        text category_id FK
        text name UK
        numeric unit_price
    }
    ORDERS {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
    }
    ORDER_ITEMS {
        text org_id PK, FK
        text order_id PK, FK
        integer line_no PK
        text product_id FK
        integer quantity
        numeric unit_price
    }
```

## Reflection

1. What I learned: A flat spreadsheet repeats facts, which causes update, insert and delete anomalies, and normalizing to 1NF, 2NF and 3NF puts each fact in one table; I also learned why unit_price stays on order_items as a deliberate copy, how numbered migrations keep every Neon branch identical, and why putting org_id in every key and using only fixed parameterized SQL behind read-only tools keeps companies' data separate and stops the model from running its own queries.

2. What was hard and how I got past it: Almost everything that broke was setup, not SQL: Neon rejected my password until I made a dev branch and copied a fresh connection string, PowerShell blocked npm until I changed the execution policy, the deployed Worker crashed with error 1101 until I set the missing BETTER_AUTH_SECRET, a test timed out at 5 seconds because every call goes to remote Neon (fixed with a longer timeout without weakening the assertion), and the tools failed until the DATABASE_URL secret on the Worker was right; I got through each one by reading the exact error and checking secrets and branches one at a time.

3. What I will learn next on my own: Hyperdrive connection pooling, safe write tools and row-level security in step 6, and practising reading the SQL that Copilot writes and checking its results by hand before I trust it.
