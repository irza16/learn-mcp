export const businessQuestions = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "orders_per_month",
  "average_order_value",
  "top_cities",
  "slowest_products",
  "repeat_customers",
  "revenue_by_customer_city",
] as const;

export type BusinessQuestion = (typeof businessQuestions)[number];

type BusinessQuery = {
  description: string;
  sql: string;
};

export const businessQueries: Record<BusinessQuestion, BusinessQuery> = {
  monthly_revenue: {
    description: "Monthly revenue for the selected year.",
    sql: `
      SELECT date_trunc('month', orders.order_date)::date AS month,
             sum(items.quantity * items.unit_price) AS revenue,
             count(DISTINCT orders.order_id) AS order_count
      FROM sales.orders AS orders
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY month
      ORDER BY month
      LIMIT $4
    `,
  },
  top_products: {
    description: "Products ranked by units sold and revenue for the selected year.",
    sql: `
      SELECT products.product_id, products.name AS product_name,
             sum(items.quantity) AS units_sold,
             sum(items.quantity * items.unit_price) AS revenue,
             count(DISTINCT orders.order_id) AS order_count
      FROM sales.orders AS orders
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      JOIN sales.products AS products
        ON products.org_id = items.org_id
       AND products.product_id = items.product_id
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY products.product_id, products.name
      ORDER BY units_sold DESC, revenue DESC, product_name
      LIMIT $4
    `,
  },
  best_customers: {
    description: "Customers ranked by revenue and order count for the selected year.",
    sql: `
      SELECT customers.customer_id, customers.name AS customer_name,
             customers.email AS customer_email,
             count(DISTINCT orders.order_id) AS order_count,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.customers AS customers
        ON customers.org_id = orders.org_id
       AND customers.customer_id = orders.customer_id
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY customers.customer_id, customers.name, customers.email
      ORDER BY revenue DESC, order_count DESC, customer_name
      LIMIT $4
    `,
  },
  revenue_by_category: {
    description: "Revenue grouped by product category for the selected year.",
    sql: `
      SELECT categories.category_id, categories.name AS category_name,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      JOIN sales.products AS products
        ON products.org_id = items.org_id
       AND products.product_id = items.product_id
      JOIN sales.categories AS categories
        ON categories.org_id = products.org_id
       AND categories.category_id = products.category_id
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY categories.category_id, categories.name
      ORDER BY revenue DESC, category_name
      LIMIT $4
    `,
  },
  orders_per_month: {
    description: "Number of orders placed in each month of the selected year.",
    sql: `
      SELECT date_trunc('month', orders.order_date)::date AS month,
             count(*) AS order_count
      FROM sales.orders AS orders
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY month
      ORDER BY month
      LIMIT $4
    `,
  },
  average_order_value: {
    description: "Average revenue per order across the selected year.",
    sql: `
      WITH order_revenue AS (
        SELECT orders.order_id,
               sum(items.quantity * items.unit_price) AS revenue
        FROM sales.orders AS orders
        JOIN sales.order_items AS items
          ON items.org_id = orders.org_id
         AND items.order_id = orders.order_id
        WHERE orders.org_id = $1
          AND ($2::date IS NULL OR orders.order_date >= $2::date)
          AND ($3::date IS NULL OR orders.order_date <= $3::date)
        GROUP BY orders.order_id
      )
      SELECT count(*) AS order_count,
             avg(order_revenue.revenue) AS average_order_value
      FROM order_revenue
      LIMIT $4
    `,
  },
  top_cities: {
    description: "Customer cities ranked by order revenue for the selected year.",
    sql: `
      SELECT customers.city, count(DISTINCT orders.order_id) AS order_count,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.customers AS customers
        ON customers.org_id = orders.org_id
       AND customers.customer_id = orders.customer_id
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY customers.city
      ORDER BY revenue DESC, order_count DESC, customers.city
      LIMIT $4
    `,
  },
  slowest_products: {
    description: "Products ranked by fewest units sold during the selected year, including products with no sales.",
    sql: `
      WITH product_sales AS (
        SELECT items.org_id, items.product_id,
               sum(items.quantity) AS units_sold,
               sum(items.quantity * items.unit_price) AS revenue
        FROM sales.order_items AS items
        JOIN sales.orders AS orders
          ON orders.org_id = items.org_id
         AND orders.order_id = items.order_id
        WHERE orders.org_id = $1
          AND ($2::date IS NULL OR orders.order_date >= $2::date)
          AND ($3::date IS NULL OR orders.order_date <= $3::date)
        GROUP BY items.org_id, items.product_id
      )
      SELECT products.product_id, products.name AS product_name,
             coalesce(product_sales.units_sold, 0) AS units_sold,
             coalesce(product_sales.revenue, 0) AS revenue
      FROM sales.products AS products
      LEFT JOIN product_sales
        ON product_sales.org_id = products.org_id
       AND product_sales.product_id = products.product_id
      WHERE products.org_id = $1
      ORDER BY units_sold, revenue, product_name
      LIMIT $4
    `,
  },
  repeat_customers: {
    description: "Customers with more than one order in the selected year, ranked by order count.",
    sql: `
      SELECT customers.customer_id, customers.name AS customer_name,
             customers.email AS customer_email,
             count(DISTINCT orders.order_id) AS order_count,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.customers AS customers
        ON customers.org_id = orders.org_id
       AND customers.customer_id = orders.customer_id
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY customers.customer_id, customers.name, customers.email
      HAVING count(DISTINCT orders.order_id) > 1
      ORDER BY order_count DESC, revenue DESC, customer_name
      LIMIT $4
    `,
  },
  revenue_by_customer_city: {
    description: "Revenue grouped by each customer's current city for the selected year.",
    sql: `
      SELECT customers.customer_id, customers.name AS customer_name,
             customers.email AS customer_email, customers.city,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.customers AS customers
        ON customers.org_id = orders.org_id
       AND customers.customer_id = orders.customer_id
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      WHERE orders.org_id = $1
        AND ($2::date IS NULL OR orders.order_date >= $2::date)
        AND ($3::date IS NULL OR orders.order_date <= $3::date)
      GROUP BY customers.customer_id, customers.name, customers.email, customers.city
      ORDER BY revenue DESC, customer_name
      LIMIT $4
    `,
  },
};

export const listOrdersSql = `
  SELECT orders.order_id AS id,
         orders.order_date::text AS order_date,
         customers.name AS customer_name,
         coalesce(sum(items.quantity * items.unit_price), 0::numeric)::text AS total
  FROM sales.orders AS orders
  JOIN sales.customers AS customers
    ON customers.org_id = orders.org_id
   AND customers.customer_id = orders.customer_id
  LEFT JOIN sales.order_items AS items
    ON items.org_id = orders.org_id
   AND items.order_id = orders.order_id
  WHERE orders.org_id = $1
    AND ($2::date IS NULL OR orders.order_date >= $2::date)
    AND ($3::date IS NULL OR orders.order_date <= $3::date)
    AND ($4::text IS NULL OR customers.name ILIKE '%' || $4::text || '%')
    AND (
      $5::text IS NULL
      OR EXISTS (
        SELECT 1
        FROM sales.order_items AS matching_items
        JOIN sales.products AS matching_products
          ON matching_products.org_id = matching_items.org_id
         AND matching_products.product_id = matching_items.product_id
        WHERE matching_items.org_id = orders.org_id
          AND matching_items.order_id = orders.order_id
          AND matching_products.name ILIKE '%' || $5::text || '%'
      )
    )
    AND (
      $6::date IS NULL
      OR orders.order_date < $6::date
      OR (orders.order_date = $6::date AND orders.order_id < $7::text)
    )
  GROUP BY orders.order_id, orders.order_date, customers.name
  ORDER BY orders.order_date DESC, orders.order_id DESC
  LIMIT $8
`;

export const schemaDescriptionSql = `
  SELECT columns.table_name,
         jsonb_agg(
           jsonb_build_object(
             'name', columns.column_name,
             'type', columns.data_type,
             'nullable', columns.is_nullable = 'YES'
           )
           ORDER BY columns.ordinal_position
         ) AS columns,
         coalesce((
           SELECT jsonb_agg(key_columns.column_name ORDER BY key_columns.ordinal_position)
           FROM information_schema.table_constraints AS constraints
           JOIN information_schema.key_column_usage AS key_columns
             ON key_columns.constraint_schema = constraints.constraint_schema
            AND key_columns.constraint_name = constraints.constraint_name
            AND key_columns.table_schema = constraints.table_schema
            AND key_columns.table_name = constraints.table_name
           WHERE constraints.constraint_type = 'PRIMARY KEY'
             AND constraints.table_schema = columns.table_schema
             AND constraints.table_name = columns.table_name
         ), '[]'::jsonb) AS primary_key,
         coalesce((
           SELECT jsonb_agg(
             jsonb_build_object(
               'columns', foreign_keys.columns,
               'references_table', foreign_keys.referenced_table,
               'references_columns', foreign_keys.referenced_columns
             )
             ORDER BY foreign_keys.constraint_name
           )
           FROM (
             SELECT constraints.constraint_name,
                    max(referenced_columns.table_name) AS referenced_table,
                    jsonb_agg(
                      key_columns.column_name ORDER BY key_columns.ordinal_position
                    ) AS columns,
                    jsonb_agg(
                      referenced_columns.column_name
                      ORDER BY key_columns.position_in_unique_constraint
                    ) AS referenced_columns
             FROM information_schema.table_constraints AS constraints
             JOIN information_schema.key_column_usage AS key_columns
               ON key_columns.constraint_schema = constraints.constraint_schema
              AND key_columns.constraint_name = constraints.constraint_name
              AND key_columns.table_schema = constraints.table_schema
              AND key_columns.table_name = constraints.table_name
             JOIN information_schema.constraint_column_usage AS referenced_columns
               ON referenced_columns.constraint_schema = constraints.constraint_schema
              AND referenced_columns.constraint_name = constraints.constraint_name
              AND referenced_columns.table_schema = constraints.table_schema
             WHERE constraints.constraint_type = 'FOREIGN KEY'
               AND constraints.table_schema = columns.table_schema
               AND constraints.table_name = columns.table_name
             GROUP BY constraints.constraint_name
           ) AS foreign_keys
         ), '[]'::jsonb) AS foreign_keys
  FROM information_schema.columns AS columns
  WHERE columns.table_schema = 'sales'
  GROUP BY columns.table_schema, columns.table_name
  ORDER BY columns.table_name
`;

type ComparisonQuery = {
  flatSql: string;
  normalizedSql: string;
  identityFields: string[];
  comparedFields: string[];
};

const flatWindow = `
  WHERE order_date >= $1
    AND order_date < $2
`;
const normalizedWindow = `
  WHERE orders.org_id = $1
    AND orders.order_date >= $2
    AND orders.order_date < $3
`;

export const comparisonQuestions = [
  "best_customers",
  "revenue_by_customer_city",
  "top_products",
] as const;

export type ComparisonQuestion = (typeof comparisonQuestions)[number];

export const comparisonQueries: Record<ComparisonQuestion, ComparisonQuery> = {
  best_customers: {
    identityFields: ["customer_email"],
    comparedFields: ["customer_name", "order_count", "revenue"],
    flatSql: `
      SELECT customer_email, customer_name,
             count(DISTINCT order_id) AS order_count,
             sum(quantity * unit_price) AS revenue
      FROM staging.flat_sales_1nf
      ${flatWindow}
      GROUP BY customer_email, customer_name
      ORDER BY revenue DESC, customer_name
      LIMIT $3
    `,
    normalizedSql: `
      SELECT customers.email AS customer_email,
             customers.name AS customer_name,
             count(DISTINCT orders.order_id) AS order_count,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.customers AS customers
        ON customers.org_id = orders.org_id
       AND customers.customer_id = orders.customer_id
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      ${normalizedWindow}
      GROUP BY customers.email, customers.name
      ORDER BY revenue DESC, customer_name
      LIMIT $4
    `,
  },
  revenue_by_customer_city: {
    identityFields: ["customer_email"],
    comparedFields: ["customer_name", "city", "revenue"],
    flatSql: `
      SELECT customer_email, customer_name, customer_city AS city,
             sum(quantity * unit_price) AS revenue
      FROM staging.flat_sales_1nf
      ${flatWindow}
      GROUP BY customer_email, customer_name, customer_city
      ORDER BY revenue DESC, customer_name, city
      LIMIT $3
    `,
    normalizedSql: `
      SELECT customers.email AS customer_email,
             customers.name AS customer_name,
             customers.city,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.customers AS customers
        ON customers.org_id = orders.org_id
       AND customers.customer_id = orders.customer_id
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      ${normalizedWindow}
      GROUP BY customers.email, customers.name, customers.city
      ORDER BY revenue DESC, customer_name, city
      LIMIT $4
    `,
  },
  top_products: {
    identityFields: ["product_name"],
    comparedFields: ["category_name", "units_sold", "revenue"],
    flatSql: `
      SELECT product_name, category_name,
             sum(quantity) AS units_sold,
             sum(quantity * unit_price) AS revenue
      FROM staging.flat_sales_1nf
      ${flatWindow}
      GROUP BY product_name, category_name
      ORDER BY units_sold DESC, revenue DESC, product_name
      LIMIT $3
    `,
    normalizedSql: `
      SELECT products.name AS product_name,
             categories.name AS category_name,
             sum(items.quantity) AS units_sold,
             sum(items.quantity * items.unit_price) AS revenue
      FROM sales.orders AS orders
      JOIN sales.order_items AS items
        ON items.org_id = orders.org_id
       AND items.order_id = orders.order_id
      JOIN sales.products AS products
        ON products.org_id = items.org_id
       AND products.product_id = items.product_id
      JOIN sales.categories AS categories
        ON categories.org_id = products.org_id
       AND categories.category_id = products.category_id
      ${normalizedWindow}
      GROUP BY products.name, categories.name
      ORDER BY units_sold DESC, revenue DESC, product_name
      LIMIT $4
    `,
  },
};

export function compareRows(
  question: ComparisonQuestion,
  flatRows: Record<string, unknown>[],
  normalizedRows: Record<string, unknown>[],
) {
  const { identityFields, comparedFields } = comparisonQueries[question];
  const groupByIdentity = (rows: Record<string, unknown>[]) => {
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const row of rows) {
      const key = JSON.stringify(identityFields.map((field) => row[field]));
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    return groups;
  };
  const flatByIdentity = groupByIdentity(flatRows);
  const normalizedByIdentity = groupByIdentity(normalizedRows);
  const identityKeys = new Set([
    ...flatByIdentity.keys(),
    ...normalizedByIdentity.keys(),
  ]);
  const differences: {
    key: Record<string, unknown>;
    flat: Record<string, unknown>[];
    normalized: Record<string, unknown>[];
    anomaly: string;
  }[] = [];

  for (const key of identityKeys) {
    const flat = flatByIdentity.get(key) ?? [];
    const normalized = normalizedByIdentity.get(key) ?? [];
    const keyValues = JSON.parse(key) as unknown[];
    const signature = (rows: Record<string, unknown>[]) =>
      rows
        .map((row) =>
          JSON.stringify(
            comparedFields.map((field) => {
              const value = row[field];
              return (
                ["order_count", "revenue", "units_sold"].includes(field) &&
                typeof value === "string"
              )
                ? Number(value)
                : value;
            }),
          ),
        )
        .sort();
    if (JSON.stringify(signature(flat)) === JSON.stringify(signature(normalized))) {
      continue;
    }

    let anomaly = "The flat and normalized results contain different stored facts.";
    const flatCities = new Set(flat.map((row) => row.city));
    const normalizedCities = new Set(normalized.map((row) => row.city));
    if (
      question === "revenue_by_customer_city" &&
      [...flatCities].some((city) => !normalizedCities.has(city))
    ) {
      anomaly =
        "Update anomaly: this customer appears under multiple cities in the flat table; the normalized table stores one current city.";
    } else if (question === "top_products" && flat.length > 1) {
      anomaly =
        "Update anomaly: this product appears with multiple category or price-derived result groups in the flat table.";
    } else if (flat.length === 0) {
      anomaly = "This result appears in the normalized data but not in the flat table.";
    } else if (normalized.length === 0) {
      anomaly = "This result appears in the flat table but not in the normalized data.";
    }

    differences.push({
      key: Object.fromEntries(
        identityFields.map((field, index) => [
          field,
          keyValues[index],
        ]),
      ),
      flat,
      normalized,
      anomaly,
    });
  }

  return differences;
}
