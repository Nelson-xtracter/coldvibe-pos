// db.js
// Postgres connection pool + one-time schema creation.
//
// Works with any standard Postgres connection string (DATABASE_URL) -
// Neon, Supabase, Railway, ElephantSQL, or your own server all work fine.
//
// "store_id" on every table is what makes this backend multi-tenant: each
// Cold Vibe POS install has its own Store ID (set in the app's Settings),
// so one backend deployment could in theory serve several different shops
// without their data mixing - you only need one for your own shop, but it
// costs nothing extra to have it built in.

const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes('sslmode=require')
    ? { rejectUnauthorized: false }
    : (process.env.PGSSLMODE === 'require' ? { rejectUnauthorized: false } : undefined),
});

async function initSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      remote_id SERIAL PRIMARY KEY,
      store_id TEXT NOT NULL,
      local_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      barcode TEXT DEFAULT '',
      category TEXT DEFAULT 'General',
      price NUMERIC NOT NULL DEFAULT 0,
      cost_price NUMERIC NOT NULL DEFAULT 0,
      stock_quantity INTEGER NOT NULL DEFAULT 0,
      low_stock_threshold INTEGER NOT NULL DEFAULT 5,
      updated_at BIGINT NOT NULL DEFAULT 0,
      UNIQUE (store_id, local_id)
    );

    CREATE TABLE IF NOT EXISTS sales (
      remote_id SERIAL PRIMARY KEY,
      store_id TEXT NOT NULL,
      local_id INTEGER NOT NULL,
      receipt_number TEXT DEFAULT '',
      cashier_id INTEGER DEFAULT 0,
      cashier_name TEXT DEFAULT '',
      subtotal NUMERIC NOT NULL DEFAULT 0,
      discount NUMERIC NOT NULL DEFAULT 0,
      tax NUMERIC NOT NULL DEFAULT 0,
      total NUMERIC NOT NULL DEFAULT 0,
      payment_method TEXT DEFAULT 'CASH',
      amount_tendered NUMERIC NOT NULL DEFAULT 0,
      change_given NUMERIC NOT NULL DEFAULT 0,
      transaction_ref TEXT DEFAULT '',
      created_at BIGINT NOT NULL DEFAULT 0,
      UNIQUE (store_id, local_id)
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      remote_id SERIAL PRIMARY KEY,
      store_id TEXT NOT NULL,
      sale_local_id INTEGER NOT NULL,
      product_id INTEGER DEFAULT 0,
      product_name TEXT DEFAULT '',
      unit_price NUMERIC NOT NULL DEFAULT 0,
      quantity INTEGER NOT NULL DEFAULT 0,
      line_total NUMERIC NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_sale_items_store_sale
      ON sale_items (store_id, sale_local_id);
  `);
}

module.exports = { pool, initSchema };
