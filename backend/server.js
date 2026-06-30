// server.js
// Cold Vibe POS cloud sync backend.
//
// Endpoints (all require an "X-Api-Key" header matching API_KEY below):
//   GET  /api/health                          - check the server is alive (no key needed)
//   POST /api/sync/products  {storeId, products: [...]}   - push products up
//   POST /api/sync/sales     {storeId, sales: [...]}      - push sales (+items) up
//   GET  /api/products?storeId=...            - pull all products for a store
//   GET  /api/sales?storeId=...&since=0       - pull sales for a store, created after "since"
//
// "storeId" identifies one shop's data. Every Cold Vibe POS device that
// should share the same data must use the same Store ID (set in the app's
// Settings - Cloud Sync section) and the same API Key.

require('dotenv').config();
const express = require('express');
const { pool, initSchema } = require('./db');

const app = express();
app.use(express.json({ limit: '5mb' }));

const API_KEY = process.env.API_KEY;
if (!API_KEY) {
  console.warn('WARNING: API_KEY is not set in the environment. All requests will be rejected.');
}

// --- Auth: every route below this line requires a matching X-Api-Key header ---
function requireApiKey(req, res, next) {
  const key = req.header('X-Api-Key');
  if (!API_KEY || key !== API_KEY) {
    return res.status(401).json({ error: 'Invalid or missing API key' });
  }
  next();
}

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: Date.now() });
});

app.use('/api', requireApiKey);

// ---------------------------------------------------------------------------
// Push products (upsert by store_id + local_id)
// ---------------------------------------------------------------------------
app.post('/api/sync/products', async (req, res) => {
  const { storeId, products } = req.body;
  if (!storeId || !Array.isArray(products)) {
    return res.status(400).json({ error: 'storeId and products[] are required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const p of products) {
      await client.query(
        `INSERT INTO products
           (store_id, local_id, name, barcode, category, price, cost_price,
            stock_quantity, low_stock_threshold, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         ON CONFLICT (store_id, local_id) DO UPDATE SET
           name = EXCLUDED.name,
           barcode = EXCLUDED.barcode,
           category = EXCLUDED.category,
           price = EXCLUDED.price,
           cost_price = EXCLUDED.cost_price,
           stock_quantity = EXCLUDED.stock_quantity,
           low_stock_threshold = EXCLUDED.low_stock_threshold,
           updated_at = EXCLUDED.updated_at
         WHERE EXCLUDED.updated_at >= products.updated_at`,
        [storeId, p.localId, p.name, p.barcode || '', p.category || 'General',
          p.price || 0, p.costPrice || 0, p.stockQuantity || 0,
          p.lowStockThreshold || 5, p.updatedAt || 0]
      );
    }
    await client.query('COMMIT');
    res.json({ synced: products.length });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('sync/products failed:', err);
    res.status(500).json({ error: 'Failed to sync products' });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// Push sales + their line items (upsert sale by store_id + local_id;
// items are simply replaced for that sale to keep this idempotent on retry)
// ---------------------------------------------------------------------------
app.post('/api/sync/sales', async (req, res) => {
  const { storeId, sales } = req.body;
  if (!storeId || !Array.isArray(sales)) {
    return res.status(400).json({ error: 'storeId and sales[] are required' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const s of sales) {
      await client.query(
        `INSERT INTO sales
           (store_id, local_id, receipt_number, cashier_id, cashier_name,
            subtotal, discount, tax, total, payment_method,
            amount_tendered, change_given, transaction_ref, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (store_id, local_id) DO UPDATE SET
           receipt_number = EXCLUDED.receipt_number,
           cashier_id = EXCLUDED.cashier_id,
           cashier_name = EXCLUDED.cashier_name,
           subtotal = EXCLUDED.subtotal,
           discount = EXCLUDED.discount,
           tax = EXCLUDED.tax,
           total = EXCLUDED.total,
           payment_method = EXCLUDED.payment_method,
           amount_tendered = EXCLUDED.amount_tendered,
           change_given = EXCLUDED.change_given,
           transaction_ref = EXCLUDED.transaction_ref,
           created_at = EXCLUDED.created_at`,
        [storeId, s.localId, s.receiptNumber || '', s.cashierId || 0, s.cashierName || '',
          s.subtotal || 0, s.discount || 0, s.tax || 0, s.total || 0,
          s.paymentMethod || 'CASH', s.amountTendered || 0, s.changeGiven || 0,
          s.transactionRef || '', s.createdAt || 0]
      );

      // Replace this sale's items so retried pushes never duplicate them.
      await client.query(
        'DELETE FROM sale_items WHERE store_id = $1 AND sale_local_id = $2',
        [storeId, s.localId]
      );
      const items = Array.isArray(s.items) ? s.items : [];
      for (const item of items) {
        await client.query(
          `INSERT INTO sale_items
             (store_id, sale_local_id, product_id, product_name, unit_price, quantity, line_total)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [storeId, s.localId, item.productId || 0, item.productName || '',
            item.unitPrice || 0, item.quantity || 0, item.lineTotal || 0]
        );
      }
    }
    await client.query('COMMIT');
    res.json({ synced: sales.length });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('sync/sales failed:', err);
    res.status(500).json({ error: 'Failed to sync sales' });
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// Pull products for a store (e.g. to seed a second device)
// ---------------------------------------------------------------------------
app.get('/api/products', async (req, res) => {
  const { storeId } = req.query;
  if (!storeId) {
    return res.status(400).json({ error: 'storeId is required' });
  }
  try {
    const result = await pool.query(
      `SELECT local_id AS "localId", name, barcode, category, price,
              cost_price AS "costPrice", stock_quantity AS "stockQuantity",
              low_stock_threshold AS "lowStockThreshold", updated_at AS "updatedAt"
       FROM products WHERE store_id = $1 ORDER BY name`,
      [storeId]
    );
    res.json({ products: result.rows });
  } catch (err) {
    console.error('GET /api/products failed:', err);
    res.status(500).json({ error: 'Failed to fetch products' });
  }
});

// ---------------------------------------------------------------------------
// Pull sales for a store, optionally only those created after "since" (ms)
// ---------------------------------------------------------------------------
app.get('/api/sales', async (req, res) => {
  const { storeId, since } = req.query;
  if (!storeId) {
    return res.status(400).json({ error: 'storeId is required' });
  }
  try {
    const result = await pool.query(
      `SELECT local_id AS "localId", receipt_number AS "receiptNumber",
              cashier_id AS "cashierId", cashier_name AS "cashierName",
              subtotal, discount, tax, total, payment_method AS "paymentMethod",
              amount_tendered AS "amountTendered", change_given AS "changeGiven",
              transaction_ref AS "transactionRef", created_at AS "createdAt"
       FROM sales WHERE store_id = $1 AND created_at >= $2
       ORDER BY created_at DESC`,
      [storeId, since ? Number(since) : 0]
    );
    res.json({ sales: result.rows });
  } catch (err) {
    console.error('GET /api/sales failed:', err);
    res.status(500).json({ error: 'Failed to fetch sales' });
  }
});

const PORT = process.env.PORT || 3000;

initSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`Cold Vibe POS backend listening on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize database schema:', err);
    process.exit(1);
  });
