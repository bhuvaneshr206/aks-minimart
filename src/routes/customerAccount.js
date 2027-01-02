const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { db } = require('../db/schema');
const { CUSTOMER_JWT_SECRET, authenticateCustomer } = require('../middleware/auth');
const { validateStrongPassword } = require('../utils/security');

const router = express.Router();
router.use(authenticateCustomer);

// Full Customer Account Dashboard data
router.get('/dashboard', (req, res) => {
  const cid = req.customer.id;
  const addresses = db.prepare('SELECT * FROM customer_addresses WHERE customer_id = ? ORDER BY is_default DESC, id DESC').all(cid);
  const orders = db.prepare(
    'SELECT * FROM orders WHERE customer_id = ? OR (customer_email IS NOT NULL AND LOWER(customer_email) = LOWER(?)) ORDER BY created_at DESC'
  ).all(cid, req.customer.normalized_email || req.customer.email || '');
  const itemsStmt = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
  const enrichedOrders = orders.map((o) => ({ ...o, items: itemsStmt.all(o.id) }));
  const paymentTransactions = db.prepare(`
    SELECT id, payment_ref, gateway, gateway_order_id, gateway_payment_id, order_number, amount, currency, method, upi_vpa AS vpa, status, created_at
    FROM payment_transactions
    WHERE customer_id = ?
    ORDER BY created_at DESC
  `).all(cid);

  const savedProducts = db.prepare(`
    SELECT p.id, p.name, p.brand, p.selling_price, p.mrp, p.weight, p.weight_unit,
           COALESCE(i.available_stock, 0) as available_stock,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC LIMIT 1) as image_url
    FROM customer_saved_products sp
    JOIN products p ON p.id = sp.product_id
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE sp.customer_id = ? AND p.status = 'active'
    ORDER BY sp.created_at DESC
  `).all(cid);

  const coupons = db.prepare('SELECT * FROM coupons WHERE is_active = 1').all();
  const notifications = db.prepare('SELECT * FROM customer_notifications WHERE customer_id = ? ORDER BY created_at DESC LIMIT 30').all(cid);
  const tickets = db.prepare('SELECT * FROM support_tickets WHERE customer_id = ? ORDER BY created_at DESC').all(cid);
  const brandSettings = db.prepare('SELECT store_name, support_phone, support_email, support_hours FROM brand_settings WHERE id = 1').get() || {};

  res.json({
    brand_settings: brandSettings,
    profile: {
      id: req.customer.id,
      full_name: req.customer.full_name,
      email: req.customer.email,
      mobile: req.customer.mobile,
      auth_providers: JSON.parse(req.customer.auth_providers || '[]'),
      email_verified: Boolean(req.customer.email_verified),
      created_at: req.customer.created_at,
    },
    addresses,
    orders: enrichedOrders,
    payment_transactions: paymentTransactions,
    saved_products: savedProducts,
    coupons,
    notifications,
    support_tickets: tickets,
  });
});

// Re-sync preserved customer orders if serverless instance cold-started
router.post('/orders/sync', (req, res) => {
  const { orders } = req.body || {};
  if (!Array.isArray(orders) || orders.length === 0) {
    return res.json({ synced: 0 });
  }
  const cid = req.customer.id;
  const email = req.customer.normalized_email || req.customer.email || null;
  let synced = 0;

  const insertOrder = db.prepare(`
    INSERT OR IGNORE INTO orders (
      order_number, customer_id, customer_email, customer_name, customer_phone,
      delivery_location, delivery_address, delivery_landmark, delivery_instructions,
      subtotal, packing_fee, cod_fee, delivery_fee, total_amount,
      payment_method, payment_status, payment_ref, delivery_otp, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertItem = db.prepare(`
    INSERT INTO order_items (order_id, product_id, variant_id, product_name, unit_price, quantity, line_total)
    VALUES (?, ?, NULL, ?, ?, ?, ?)
  `);

  for (const o of orders.slice(0, 50)) {
    if (!o || !o.order_number) continue;
    const existing = db.prepare('SELECT id FROM orders WHERE order_number = ?').get(String(o.order_number));
    if (existing) continue;
    const r = insertOrder.run(
      String(o.order_number),
      cid,
      email,
      String(o.customer_name || req.customer.full_name || 'Customer'),
      String(o.customer_phone || req.customer.mobile || ''),
      String(o.delivery_location || 'Delivery Address'),
      String(o.delivery_address || o.delivery_location || 'Saved Address'),
      o.delivery_landmark || null,
      o.delivery_instructions || null,
      Number(o.subtotal ?? o.total_amount ?? 0),
      Number(o.packing_fee ?? 0),
      Number(o.cod_fee ?? 0),
      Number(o.delivery_fee ?? 0),
      Number(o.total_amount ?? 0),
      String(o.payment_method || 'Cash on Delivery'),
      String(o.payment_status || 'cod_pending'),
      o.payment_ref || null,
      o.delivery_otp || null,
      String(o.status || 'placed'),
      o.created_at || new Date().toISOString().slice(0, 19).replace('T', ' ')
    );
    if (r.changes > 0 && Array.isArray(o.items)) {
      for (const it of o.items) {
        const qty = Math.max(1, parseInt(it.quantity || 1, 10));
        const unit = Number(it.unit_price || 0);
        const prod =
          (it.product_id && db.prepare('SELECT id FROM products WHERE id = ?').get(it.product_id)) ||
          (it.product_name && db.prepare('SELECT id FROM products WHERE LOWER(name) = LOWER(?) LIMIT 1').get(String(it.product_name).trim())) ||
          db.prepare('SELECT id FROM products LIMIT 1').get();
        if (prod) {
          insertItem.run(
            r.lastInsertRowid,
            prod.id,
            String(it.product_name || it.name || 'Item'),
            unit,
            qty,
            Number(it.line_total ?? unit * qty)
          );
        }
      }
      synced++;
    }
  }
  res.json({ ok: true, synced });
});

// Update profile
router.patch('/profile', (req, res) => {
  const { full_name, mobile } = req.body || {};
  if (!full_name || String(full_name).trim().length < 2) {
    return res.status(400).json({ error: 'Full name is required.' });
  }
  db.prepare('UPDATE customers SET full_name = ?, mobile = COALESCE(?, mobile), updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(String(full_name).trim(), mobile ? String(mobile).trim() : null, req.customer.id);
  res.json({ ok: true });
});

// Addresses CRUD
router.post('/addresses', (req, res) => {
  const {
    label = 'Home',
    recipient_name,
    phone,
    delivery_location,
    address_line,
    pincode,
    lat = null,
    lng = null,
    accuracy_m = null,
    landmark = null,
    delivery_instructions = null,
    is_default = false,
  } = req.body || {};
  if (!recipient_name || !phone || !delivery_location || !address_line) {
    return res.status(400).json({ error: 'Recipient name, phone, area, and address are required.' });
  }
  if (is_default) {
    db.prepare('UPDATE customer_addresses SET is_default = 0 WHERE customer_id = ?').run(req.customer.id);
  }
  const r = db.prepare(`
    INSERT INTO customer_addresses (customer_id, label, recipient_name, phone, delivery_location, address_line, pincode, lat, lng, accuracy_m, landmark, delivery_instructions, is_default)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    req.customer.id,
    label,
    recipient_name.trim(),
    phone.trim(),
    delivery_location,
    address_line.trim(),
    pincode || null,
    lat !== null && Number.isFinite(Number(lat)) ? Number(lat) : null,
    lng !== null && Number.isFinite(Number(lng)) ? Number(lng) : null,
    accuracy_m !== null && Number.isFinite(Number(accuracy_m)) ? Number(accuracy_m) : null,
    landmark ? String(landmark).trim() : null,
    delivery_instructions ? String(delivery_instructions).trim() : null,
    is_default ? 1 : 0
  );
  res.status(201).json({ id: r.lastInsertRowid });
});

router.delete('/addresses/:id', (req, res) => {
  db.prepare('DELETE FROM customer_addresses WHERE id = ? AND customer_id = ?').run(req.params.id, req.customer.id);
  res.json({ ok: true });
});

// Toggle saved/wishlist product
router.post('/saved-products/:productId', (req, res) => {
  const existing = db.prepare('SELECT id FROM customer_saved_products WHERE customer_id = ? AND product_id = ?')
    .get(req.customer.id, req.params.productId);
  if (existing) {
    db.prepare('DELETE FROM customer_saved_products WHERE id = ?').run(existing.id);
    return res.json({ saved: false });
  }
  db.prepare('INSERT INTO customer_saved_products (customer_id, product_id) VALUES (?, ?)').run(req.customer.id, req.params.productId);
  res.json({ saved: true });
});

// Support tickets
router.post('/support', (req, res) => {
  const { subject, message } = req.body || {};
  if (!subject || !message) {
    return res.status(400).json({ error: 'Subject and message are required.' });
  }
  const r = db.prepare('INSERT INTO support_tickets (customer_id, subject, message) VALUES (?, ?, ?)')
    .run(req.customer.id, subject.trim(), message.trim());
  res.status(201).json({ id: r.lastInsertRowid });
});

// Change password (invalidates old sessions & issues fresh token)
router.post('/change-password', (req, res) => {
  const { current_password, new_password, confirm_password } = req.body || {};
  if (new_password !== confirm_password) {
    return res.status(400).json({ error: 'New passwords do not match.' });
  }
  const pwCheck = validateStrongPassword(new_password);
  if (!pwCheck.valid) {
    return res.status(400).json({ error: pwCheck.error });
  }

  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.customer.id);
  if (customer.password_hash) {
    if (!current_password || !bcrypt.compareSync(String(current_password), customer.password_hash)) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
  }

  const hash = bcrypt.hashSync(String(new_password), 12);
  const providers = new Set(JSON.parse(customer.auth_providers || '[]'));
  providers.add('password');
  const nextTv = customer.token_version + 1;

  db.prepare('UPDATE customers SET password_hash = ?, auth_providers = ?, token_version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .run(hash, JSON.stringify([...providers]), nextTv, customer.id);

  const token = jwt.sign(
    { id: customer.id, email: customer.normalized_email, type: 'customer', tv: nextTv },
    CUSTOMER_JWT_SECRET,
    { expiresIn: '7d', audience: 'aks-customer' }
  );
  res.cookie('aks_customer_token', token, { httpOnly: true, sameSite: 'lax', maxAge: 7 * 24 * 60 * 60 * 1000 });
  res.json({ ok: true, token, message: 'Password updated successfully.' });
});

// Delete account permanently (allows fresh re-registration with Google or Gmail later)
router.delete('/', (req, res) => {
  const cid = req.customer.id;
  db.prepare('UPDATE orders SET customer_id = NULL WHERE customer_id = ?').run(cid);
  db.prepare('DELETE FROM customer_addresses WHERE customer_id = ?').run(cid);
  db.prepare('DELETE FROM customer_saved_products WHERE customer_id = ?').run(cid);
  db.prepare('DELETE FROM customer_notifications WHERE customer_id = ?').run(cid);
  db.prepare('DELETE FROM support_tickets WHERE customer_id = ?').run(cid);
  db.prepare('DELETE FROM customers WHERE id = ?').run(cid);
  res.clearCookie('aks_customer_token');
  res.json({ ok: true, message: 'Your customer account has been permanently deleted.' });
});

module.exports = router;
