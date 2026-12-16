import type { DatabaseEngine } from './engine.ts';

export const SAMPLE_SEED_SQL = `
CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  tier TEXT DEFAULT 'standard',
  active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMP DEFAULT '2026-01-15T10:00:00Z'
);

CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY,
  sku TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  price FLOAT NOT NULL,
  stock INT DEFAULT 0
);

CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY,
  customer_id INT NOT NULL REFERENCES customers(id),
  status TEXT NOT NULL DEFAULT 'pending',
  total FLOAT NOT NULL,
  ordered_at TIMESTAMP DEFAULT '2026-12-01T12:00:00Z'
);

CREATE TABLE IF NOT EXISTS order_items (
  id SERIAL PRIMARY KEY,
  order_id INT NOT NULL REFERENCES orders(id),
  product_id INT NOT NULL REFERENCES products(id),
  quantity INT NOT NULL,
  unit_price FLOAT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_products_category ON products(category);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
CREATE INDEX IF NOT EXISTS idx_orders_total ON orders(total);

INSERT INTO customers (name, email, tier, active) VALUES
  ('Alice Vance', 'alice@example.com', 'enterprise', TRUE),
  ('Marcus Chen', 'marcus@example.com', 'pro', TRUE),
  ('Priya Patel', 'priya@example.com', 'pro', TRUE),
  ('Diego Morales', 'diego@example.com', 'standard', FALSE),
  ('Elena Rostova', 'elena@example.com', 'enterprise', TRUE);

INSERT INTO products (sku, title, category, price, stock) VALUES
  ('DB-100', 'Strata SSD NVMe 2TB', 'Storage', 219.99, 45),
  ('DB-101', 'ECC Server RAM 64GB', 'Memory', 349.50, 18),
  ('NET-200', '10GbE Fiber NIC', 'Networking', 129.00, 62),
  ('CPU-300', 'Xeon Compute Node', 'Compute', 1499.00, 7),
  ('DB-102', 'Enterprise Backup Array', 'Storage', 899.00, 12);

INSERT INTO orders (customer_id, status, total, ordered_at) VALUES
  (1, 'shipped', 1718.99, '2026-12-02T09:15:00Z'),
  (2, 'delivered', 699.00, '2026-12-04T14:30:00Z'),
  (3, 'pending', 219.99, '2026-12-10T16:45:00Z'),
  (1, 'delivered', 1028.00, '2026-12-11T11:20:00Z'),
  (5, 'shipped', 1848.50, '2026-12-14T08:05:00Z');

INSERT INTO order_items (order_id, product_id, quantity, unit_price) VALUES
  (1, 4, 1, 1499.00),
  (1, 1, 1, 219.99),
  (2, 2, 2, 349.50),
  (3, 1, 1, 219.99),
  (4, 5, 1, 899.00),
  (4, 3, 1, 129.00),
  (5, 4, 1, 1499.00),
  (5, 2, 1, 349.50);
`;

export function seedSampleDataset(engine: DatabaseEngine): { seeded: boolean; message: string } {
  const existing = engine.getSchemaInfo().tables;
  if (existing.some((t) => t.name.toLowerCase() === 'customers')) {
    return {
      seeded: false,
      message: 'Sample tables already exist in active database',
    };
  }
  engine.execute(SAMPLE_SEED_SQL);
  return {
    seeded: true,
    message: 'Seeded e-commerce sample dataset (customers, products, orders, order_items + B+Tree indexes)',
  };
}
