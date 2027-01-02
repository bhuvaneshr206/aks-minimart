const express = require('express');
const { db } = require('../db/schema');
const { authenticateAdmin, requirePermission, hasPermission, logAudit } = require('../middleware/auth');
const { broadcastEvent } = require('../services/events');

const router = express.Router();
router.use(authenticateAdmin);

// Dashboard overview KPIs (Blinkit / Amazon / Flipkart Executive Summary)
router.get('/dashboard', requirePermission('dashboard:view'), (req, res) => {
  const orderStats = db.prepare(`
    SELECT
      COUNT(*) as total_orders,
      COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total_amount ELSE 0 END), 0) as total_revenue,
      COALESCE(AVG(CASE WHEN status != 'cancelled' THEN total_amount END), 0) as avg_order_value,
      COUNT(CASE WHEN status = 'delivered' THEN 1 END) as delivered_orders,
      COUNT(CASE WHEN status = 'placed' THEN 1 END) as pending_orders,
      COUNT(CASE WHEN status = 'preparing' THEN 1 END) as preparing_orders,
      COUNT(CASE WHEN status = 'out_for_delivery' THEN 1 END) as out_for_delivery_orders
    FROM orders
  `).get();

  const productStats = db.prepare(`
    SELECT
      COUNT(*) as total_products,
      COUNT(CASE WHEN status = 'active' THEN 1 END) as active_products,
      COUNT(CASE WHEN status = 'draft' THEN 1 END) as draft_products,
      COUNT(CASE WHEN status = 'disabled' THEN 1 END) as disabled_products
    FROM products
  `).get();

  const customerCount = db.prepare('SELECT COUNT(*) as cnt FROM customers WHERE deleted_at IS NULL').get().cnt;
  const openTicketsCount = db.prepare("SELECT COUNT(*) as cnt FROM support_tickets WHERE status != 'resolved'").get().cnt;

  const paymentBreakdown = db.prepare(`
    SELECT COALESCE(payment_method, 'Cash on Delivery') as method, COUNT(*) as count, COALESCE(SUM(total_amount), 0) as amount
    FROM orders WHERE status != 'cancelled'
    GROUP BY COALESCE(payment_method, 'Cash on Delivery')
  `).all();

  const topProducts = db.prepare(`
    SELECT p.id, p.name, p.selling_price, COALESCE(i.sold_quantity, 0) as sold_quantity, COALESCE(i.available_stock, 0) as available_stock
    FROM products p
    LEFT JOIN inventory i ON i.product_id = p.id
    WHERE p.status != 'archived'
    ORDER BY i.sold_quantity DESC
    LIMIT 5
  `).all();

  const lowStockAlerts = db.prepare(`
    SELECT p.id, p.name, p.primary_barcode, i.available_stock, i.min_stock_level, i.stock_unit,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC LIMIT 1) as primary_image
    FROM inventory i
    JOIN products p ON p.id = i.product_id
    WHERE p.status != 'archived' AND i.available_stock <= i.min_stock_level
    ORDER BY i.available_stock ASC
    LIMIT 10
  `).all();

  const recentOrders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 6').all();
  const serviceAreas = db.prepare('SELECT * FROM service_areas ORDER BY id ASC').all();

  res.json({
    orderStats,
    productStats,
    customerCount,
    openTicketsCount,
    paymentBreakdown,
    topProducts,
    lowStockAlerts,
    recentOrders,
    serviceAreas,
  });
});

// Inventory overview
router.get('/inventory', requirePermission('products:view'), (req, res) => {
  const canViewCost = hasPermission(req.admin, 'products:view_cost');
  const rows = db.prepare(`
    SELECT i.*, p.name as product_name, p.brand, p.primary_barcode, p.selling_price, p.purchase_price, p.status as product_status,
           c.name as category_name, s.name as supplier_name,
           (SELECT image_url FROM product_images WHERE product_id = p.id ORDER BY is_primary DESC LIMIT 1) as primary_image
    FROM inventory i
    JOIN products p ON p.id = i.product_id
    LEFT JOIN categories c ON c.id = p.category_id
    LEFT JOIN suppliers s ON s.id = i.supplier_id
    WHERE p.status != 'archived'
    ORDER BY (i.available_stock <= i.min_stock_level) DESC, i.available_stock ASC
  `).all();

  const items = rows.map((r) => {
    if (!canViewCost) delete r.purchase_price;
    return {
      ...r,
      stock_status: r.available_stock === 0 ? 'out_of_stock' : (r.available_stock <= r.min_stock_level ? 'low_stock' : 'in_stock'),
    };
  });

  res.json({ inventory: items });
});

// Stock adjustment
router.post('/inventory/:productId/adjust', requirePermission('products:edit_stock'), (req, res) => {
  const { available_stock, min_stock_level, notes } = req.body || {};
  const newStock = parseInt(available_stock, 10);
  if (!Number.isInteger(newStock) || newStock < 0) {
    return res.status(400).json({ error: 'Stock quantity must be a non-negative integer.' });
  }

  const inv = db.prepare('SELECT * FROM inventory WHERE product_id = ?').get(req.params.productId);
  if (!inv) return res.status(404).json({ error: 'Inventory record not found.' });

  const diff = newStock - inv.available_stock;
  const adjustTx = db.transaction(() => {
    db.prepare(`
      UPDATE inventory
      SET available_stock = ?,
          total_stock = MAX(0, total_stock + ?),
          min_stock_level = COALESCE(?, min_stock_level),
          updated_at = CURRENT_TIMESTAMP
      WHERE product_id = ?
    `).run(newStock, diff, min_stock_level !== undefined ? parseInt(min_stock_level, 10) : null, req.params.productId);

    db.prepare(`
      INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, notes, performed_by)
      VALUES (?, 'adjustment', ?, ?, ?, 'manual_adjust', ?, ?)
    `).run(req.params.productId, diff, inv.available_stock, newStock, notes || 'Manual stock adjustment', req.admin.id);
  });

  adjustTx();
  logAudit(req.admin, 'adjust_stock', 'inventory', req.params.productId, { available_stock: inv.available_stock }, { available_stock: newStock, notes }, req);
  broadcastEvent('stock_updated', { product_id: Number(req.params.productId), available_stock: newStock });

  res.json({ ok: true, available_stock: newStock });
});

// Stock movements
router.get('/inventory/movements', requirePermission('products:view'), (req, res) => {
  const rows = db.prepare(`
    SELECT m.*, p.name as product_name, p.primary_barcode, u.username as performed_by_username
    FROM stock_movements m
    JOIN products p ON p.id = m.product_id
    LEFT JOIN admin_users u ON u.id = m.performed_by
    ORDER BY m.created_at DESC
    LIMIT 100
  `).all();
  res.json({ movements: rows });
});

// Suppliers
router.get('/suppliers', requirePermission('products:view'), (req, res) => {
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY name ASC').all();
  res.json({ suppliers });
});

router.post('/suppliers', requirePermission('suppliers:manage'), (req, res) => {
  const { name, contact_person, phone, email, address, gst_number } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Supplier name is required.' });
  }
  const r = db.prepare(`
    INSERT INTO suppliers (name, contact_person, phone, email, address, gst_number)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(String(name).trim(), contact_person || null, phone || null, email || null, address || null, gst_number || null);

  logAudit(req.admin, 'create_supplier', 'supplier', r.lastInsertRowid, null, { name }, req);
  res.status(201).json({ id: r.lastInsertRowid });
});

// Purchase Records (updates stock & purchase_price, NEVER auto-changes selling_price!)
router.get('/purchases', requirePermission('products:view_cost'), (req, res) => {
  const purchases = db.prepare(`
    SELECT pr.*, s.name as supplier_name, p.name as product_name, p.primary_barcode, p.selling_price as current_selling_price,
           u.username as recorded_by_username
    FROM purchase_records pr
    JOIN suppliers s ON s.id = pr.supplier_id
    JOIN products p ON p.id = pr.product_id
    LEFT JOIN admin_users u ON u.id = pr.recorded_by
    ORDER BY pr.created_at DESC
    LIMIT 100
  `).all();
  res.json({ purchases });
});

router.post('/purchases', requirePermission('suppliers:manage'), (req, res) => {
  const { supplier_id, product_id, invoice_number, quantity, purchase_price, purchase_date, notes } = req.body || {};
  const qty = parseInt(quantity, 10);
  const cost = parseFloat(purchase_price);

  if (!supplier_id || !product_id || !invoice_number || !Number.isInteger(qty) || qty <= 0 || !Number.isFinite(cost) || cost < 0) {
    return res.status(400).json({ error: 'Supplier, product, invoice number, positive quantity, and valid purchase price are required.' });
  }

  const purchaseTx = db.transaction(() => {
    const inv = db.prepare('SELECT available_stock FROM inventory WHERE product_id = ?').get(product_id);
    if (!inv) throw new Error('Inventory record not found for product.');

    const totalCost = Math.round(qty * cost * 100) / 100;
    const pr = db.prepare(`
      INSERT INTO purchase_records (supplier_id, product_id, invoice_number, quantity, purchase_price, total_cost, purchase_date, notes, recorded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(supplier_id, product_id, String(invoice_number).trim(), qty, cost, totalCost, purchase_date || new Date().toISOString().slice(0, 10), notes || null, req.admin.id);

    // Update stock & latest purchase_price ONLY — selling_price remains untouched until authorised admin updates it
    db.prepare(`
      UPDATE inventory
      SET available_stock = available_stock + ?,
          total_stock = total_stock + ?,
          supplier_id = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE product_id = ?
    `).run(qty, qty, supplier_id, product_id);

    db.prepare(`UPDATE products SET purchase_price = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(cost, product_id);

    db.prepare(`
      INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, unit_cost, reference_type, reference_id, notes, performed_by)
      VALUES (?, 'purchase', ?, ?, ?, ?, 'purchase_invoice', ?, ?, ?)
    `).run(product_id, qty, inv.available_stock, inv.available_stock + qty, cost, String(invoice_number).trim(), `Goods received (Invoice ${invoice_number})`, req.admin.id);

    return pr.lastInsertRowid;
  });

  try {
    const id = purchaseTx();
    logAudit(req.admin, 'record_purchase', 'purchase_record', id, null, { supplier_id, product_id, invoice_number, qty, purchase_price: cost }, req);
    broadcastEvent('stock_updated', { product_id: Number(product_id) });
    res.status(201).json({ id, note: 'Stock updated. Selling price was preserved and requires authorised admin approval to change.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// Orders Management
router.get('/orders', requirePermission('orders:view'), (req, res) => {
  const orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC LIMIT 100').all();
  const itemsStmt = db.prepare('SELECT * FROM order_items WHERE order_id = ?');
  const enriched = orders.map((o) => ({ ...o, items: itemsStmt.all(o.id) }));
  res.json({ orders: enriched });
});

router.patch('/orders/:id/status', requirePermission('orders:manage'), (req, res) => {
  const { status, delivery_otp } = req.body || {};
  if (!['placed', 'preparing', 'out_for_delivery', 'delivered', 'cancelled'].includes(status)) {
    return res.status(400).json({ error: 'Invalid order status.' });
  }
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  if (status === 'delivered' && order.delivery_otp) {
    if (String(delivery_otp || '').trim() !== String(order.delivery_otp)) {
      return res.status(400).json({ error: 'Invalid Delivery OTP. Ask the customer for their 4-digit Delivery OTP to complete delivery.' });
    }
  }

  const tx = db.transaction(() => {
    if (status === 'cancelled' && order.status !== 'cancelled') {
      const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
      for (const item of items) {
        const inv = db.prepare('SELECT available_stock FROM inventory WHERE product_id = ?').get(item.product_id);
        const prev = inv ? inv.available_stock : 0;
        db.prepare(`
          UPDATE inventory
          SET available_stock = available_stock + ?, total_stock = total_stock + ?, sold_quantity = MAX(0, sold_quantity - ?), updated_at = CURRENT_TIMESTAMP
          WHERE product_id = ?
        `).run(item.quantity, item.quantity, item.quantity, item.product_id);
        db.prepare(`
          INSERT INTO stock_movements (product_id, movement_type, quantity, previous_stock, new_stock, reference_type, reference_id, notes, performed_by)
          VALUES (?, 'return', ?, ?, ?, 'order_cancel', ?, ?, ?)
        `).run(item.product_id, item.quantity, prev, prev + item.quantity, order.order_number, `Admin cancelled ${order.order_number}`, req.admin.id);
      }
    }
    db.prepare('UPDATE orders SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(status, order.id);
    if (status === 'delivered' || status === 'cancelled') {
      db.prepare('UPDATE delivery_tracking SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?').run(order.id);
    }
  });

  tx();
  logAudit(req.admin, 'update_order_status', 'order', order.id, { status: order.status }, { status }, req);
  if (status === 'cancelled') broadcastEvent('stock_updated', { order_id: order.id });
  res.json({ ok: true, status });
});

// Audit Logs
router.get('/audit-logs', requirePermission('dashboard:view'), (req, res) => {
  const logs = db.prepare('SELECT * FROM admin_audit_logs ORDER BY created_at DESC LIMIT 150').all();
  res.json({ logs });
});

// Categories management
const DEFAULT_CATEGORIES = [
  ['Chicken Centre', 'chicken-centre', 'Fresh farm chicken & cuts', '/images/cat-chicken.png', 1],
  ['Mini Mart', 'mini-mart', 'Everyday groceries & essentials', '/images/cat-minimart.png', 2],
  ['Fresh Juice', 'fresh-juice', 'Cold-pressed & fresh fruit juices', '/images/cat-juice.png', 3],
  ['Fruits & Vegetables', 'fruits-vegetables', 'Farm fresh produce daily', '/images/cat-fruits-veg.png', 4],
  ['Dairy Products', 'dairy-products', 'Fresh milk, curd & butter', '/images/cat-dairy.png', 5],
  ['Snacks & Drinks', 'snacks-drinks', 'Biscuits, chips & beverages', '/images/cat-snacks.png', 6],
];

router.get('/categories', requirePermission('products:view'), (req, res) => {
  let categories = db.prepare('SELECT * FROM categories ORDER BY sort_order ASC, name ASC').all();
  if (categories.length === 0) {
    const ins = db.prepare('INSERT OR IGNORE INTO categories (name, slug, description, image_url, sort_order) VALUES (?, ?, ?, ?, ?)');
    DEFAULT_CATEGORIES.forEach((d) => ins.run(...d));
    categories = db.prepare('SELECT * FROM categories ORDER BY sort_order ASC, name ASC').all();
  }
  const subcategories = db.prepare('SELECT * FROM subcategories ORDER BY name ASC').all();
  res.json({ categories, subcategories });
});

router.post('/categories/restore-defaults', requirePermission('products:create'), async (req, res) => {
  const ins = db.prepare('INSERT OR IGNORE INTO categories (name, slug, description, image_url, sort_order) VALUES (?, ?, ?, ?, ?)');
  DEFAULT_CATEGORIES.forEach((d) => ins.run(...d));
  const { flushCloudBackup } = require('../db/schema');
  await flushCloudBackup().catch(() => {});
  broadcastEvent('catalog_refresh', { categories_restored: true });
  const categories = db.prepare('SELECT * FROM categories ORDER BY sort_order ASC, name ASC').all();
  res.json({ ok: true, categories });
});

router.post('/categories', requirePermission('products:create'), async (req, res) => {
  const { name, description = '', image_url = '/images/cat-minimart.png', sort_order = 10 } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Category name is required.' });
  }
  const cleanName = String(name).trim();
  const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-' + Date.now().toString().slice(-4);
  const existing = db.prepare('SELECT id FROM categories WHERE LOWER(name) = LOWER(?)').get(cleanName);
  if (existing) {
    return res.status(409).json({ error: `Category "${cleanName}" already exists.` });
  }
  const r = db.prepare(`
    INSERT INTO categories (name, slug, description, image_url, sort_order)
    VALUES (?, ?, ?, ?, ?)
  `).run(cleanName, slug, String(description || '').trim(), String(image_url || '/images/cat-minimart.png').trim(), Number(sort_order) || 10);

  const { flushCloudBackup } = require('../db/schema');
  await flushCloudBackup().catch(() => {});
  logAudit(req.admin, 'create_category', 'category', r.lastInsertRowid, null, { name: cleanName }, req);
  broadcastEvent('catalog_refresh', { category_added: cleanName });
  res.status(201).json({ id: r.lastInsertRowid, category: db.prepare('SELECT * FROM categories WHERE id = ?').get(r.lastInsertRowid) });
});

router.delete('/categories/:id', requirePermission('products:publish'), async (req, res) => {
  const cat = db.prepare('SELECT * FROM categories WHERE id = ?').get(req.params.id);
  if (!cat) return res.status(404).json({ error: 'Category not found.' });
  db.prepare('DELETE FROM categories WHERE id = ?').run(cat.id);
  const { flushCloudBackup } = require('../db/schema');
  await flushCloudBackup().catch(() => {});
  logAudit(req.admin, 'delete_category', 'category', cat.id, { name: cat.name }, null, req);
  broadcastEvent('catalog_refresh', { category_deleted: cat.id });
  res.json({ ok: true });
});

router.patch('/categories/:id/toggle', requirePermission('products:publish'), (req, res) => {
  const cat = db.prepare('SELECT * FROM categories WHERE id = ?').get(req.params.id);
  if (!cat) return res.status(404).json({ error: 'Category not found.' });
  const next = cat.is_active ? 0 : 1;
  db.prepare('UPDATE categories SET is_active = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(next, cat.id);
  logAudit(req.admin, 'toggle_category', 'category', cat.id, { is_active: cat.is_active }, { is_active: next }, req);
  broadcastEvent('catalog_refresh', { category_toggled: cat.id, is_active: Boolean(next) });
  res.json({ ok: true, is_active: Boolean(next) });
});

// Payment & QR Settings (Admin configures UPI ID, Bank Name, QR Image, and enabled payment methods)
router.get('/payment-settings', requirePermission('dashboard:view'), (req, res) => {
  const settings = db.prepare('SELECT * FROM payment_settings WHERE id = 1').get();
  res.json({ settings });
});

router.put('/payment-settings', requirePermission('orders:manage'), (req, res) => {
  const {
    merchant_name = 'AKS MiniMart',
    upi_id = '',
    bank_name = '',
    qr_image_url = '',
    enable_gpay_qr = true,
    enable_phonepe_qr = true,
    enable_cod = true,
    enable_other_upi = true,
    accepting_orders = true,
    enable_cod_fee = true,
    cod_fee = 20,
    enable_packing_fee = true,
    packing_fee = 10,
    enable_delivery_fee = true,
    delivery_fee = 30,
    free_delivery_above = 499,
  } = req.body || {};

  db.prepare(`
    UPDATE payment_settings
    SET merchant_name = ?, upi_id = ?, bank_name = ?, qr_image_url = ?,
        enable_gpay_qr = ?, enable_phonepe_qr = ?, enable_cod = ?, enable_other_upi = ?,
        accepting_orders = ?, enable_cod_fee = ?, cod_fee = ?,
        enable_packing_fee = ?, packing_fee = ?, enable_delivery_fee = ?,
        delivery_fee = ?, free_delivery_above = ?,
        updated_by = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
  `).run(
    String(merchant_name || 'AKS MiniMart').trim(),
    String(upi_id || '').trim(),
    String(bank_name || '').trim(),
    String(qr_image_url || '').trim(),
    enable_gpay_qr ? 1 : 0,
    enable_phonepe_qr ? 1 : 0,
    enable_cod ? 1 : 0,
    enable_other_upi ? 1 : 0,
    accepting_orders ? 1 : 0,
    enable_cod_fee ? 1 : 0,
    Math.max(0, Number(cod_fee) || 0),
    enable_packing_fee ? 1 : 0,
    Math.max(0, Number(packing_fee) || 0),
    enable_delivery_fee ? 1 : 0,
    Math.max(0, Number(delivery_fee) || 0),
    Math.max(0, Number(free_delivery_above) || 0),
    req.admin.id
  );

  logAudit(req.admin, 'update_payment_settings', 'payment_settings', 1, null, { accepting_orders, cod_fee, packing_fee, delivery_fee }, req);
  broadcastEvent('catalog_refresh', { payment_settings_updated: true });
  res.json({ ok: true, settings: db.prepare('SELECT * FROM payment_settings WHERE id = 1').get() });
});

// Verify Bank-Side Payment Received for an Order
router.patch('/orders/:id/verify-payment', requirePermission('orders:manage'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  const settings = db.prepare('SELECT bank_name FROM payment_settings WHERE id = 1').get();
  const bankLabel = (settings && settings.bank_name) || 'AKS Business Bank';

  db.prepare("UPDATE orders SET payment_status = 'bank_verified', updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(order.id);

  if (order.customer_id) {
    db.prepare(`
      INSERT INTO customer_notifications (customer_id, title, message, type)
      VALUES (?, ?, ?, 'success')
    `).run(
      order.customer_id,
      `Bank Payment Verified – ${order.order_number}`,
      `₹${order.total_amount} received by ${bankLabel} (${order.payment_method}${order.payment_ref ? ', Ref: ' + order.payment_ref : ''}). Your order is confirmed!`
    );
  }

  logAudit(req.admin, 'verify_bank_payment', 'order', order.id, { payment_status: order.payment_status }, { payment_status: 'bank_verified' }, req);
  res.json({ ok: true, payment_status: 'bank_verified', bank_name: bankLabel });
});

router.delete('/orders/:id', requirePermission('orders:manage'), (req, res) => {
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });

  db.prepare('DELETE FROM order_items WHERE order_id = ?').run(order.id);
  db.prepare('DELETE FROM orders WHERE id = ?').run(order.id);
  logAudit(req.admin, 'delete_order', 'order', order.id, { order_number: order.order_number, total_amount: order.total_amount }, null, req);
  res.json({ ok: true });
});

router.get('/payment-transactions', requirePermission('dashboard:view'), (req, res) => {
  const transactions = db.prepare(`
    SELECT pt.*, c.full_name as customer_name, c.email as customer_email, c.mobile as customer_mobile
    FROM payment_transactions pt
    LEFT JOIN customers c ON c.id = pt.customer_id
    ORDER BY pt.created_at DESC
    LIMIT 100
  `).all();
  const intents = db.prepare(`
    SELECT pi.*, c.full_name as customer_name, c.email as customer_email
    FROM payment_intents pi
    LEFT JOIN customers c ON c.id = pi.customer_id
    WHERE pi.status != 'paid'
    ORDER BY pi.created_at DESC
    LIMIT 50
  `).all();
  res.json({ transactions, pending_or_failed_intents: intents });
});

// Brand & Logo Settings (Logo, Store Name, Tagline, Customer Care Details)
router.get('/brand-settings', requirePermission('dashboard:view'), (req, res) => {
  const brand = db.prepare('SELECT * FROM brand_settings WHERE id = 1').get();
  res.json({ brand });
});

router.put('/brand-settings', requirePermission('dashboard:view'), async (req, res) => {
  if (!['super_admin', 'store_manager'].includes(req.admin.role)) {
    return res.status(403).json({ error: 'Only Super Admin or Store Manager can update Brand Settings.' });
  }

  const {
    store_name = 'AKS MiniMart',
    tagline = '10–20 Min Fresh Delivery',
    logo_url = '',
    support_phone = '',
    support_email = '',
    support_hours = 'Daily 7:00 AM – 10:00 PM',
    delivery_eta_text = 'Delivered in 15–20 mins',
  } = req.body || {};

  const normalizedLogo = String(logo_url || '').trim();
  if (normalizedLogo && !/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(normalizedLogo) && !/^https:\/\//i.test(normalizedLogo)) {
    return res.status(400).json({ error: 'Logo must be a valid uploaded image or HTTPS image URL.' });
  }
  if (normalizedLogo.length > 7 * 1024 * 1024) {
    return res.status(413).json({ error: 'Logo is too large after compression. Please choose a smaller image.' });
  }

  db.prepare(`
    UPDATE brand_settings
    SET store_name = ?, tagline = ?, logo_url = ?, support_phone = ?, support_email = ?, support_hours = ?, delivery_eta_text = ?,
        updated_by = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = 1
  `).run(
    String(store_name || 'AKS MiniMart').trim(),
    String(tagline || '').trim(),
    normalizedLogo,
    String(support_phone || '').trim(),
    String(support_email || '').trim(),
    String(support_hours || '').trim(),
    String(delivery_eta_text || '').trim(),
    req.admin.id
  );

  const saved = db.prepare('SELECT * FROM brand_settings WHERE id = 1').get();
  if (!saved || saved.logo_url !== normalizedLogo) {
    return res.status(500).json({ error: 'Logo could not be verified after saving. Please retry.' });
  }

  try {
    const { flushCloudBackup, isCloudSyncEnabled } = require('../db/schema');
    const backupOk = await flushCloudBackup();
    if (process.env.VERCEL && (!isCloudSyncEnabled || !isCloudSyncEnabled() || !backupOk)) {
      return res.status(503).json({ error: 'Logo was saved temporarily but cloud backup could not be confirmed. Please retry; it is not yet safe to rely on this save.' });
    }
  } catch (err) {
    console.error('Brand settings cloud backup failed:', err.message);
    return res.status(503).json({ error: 'Logo was saved temporarily but cloud backup failed. Please retry after checking cloud database connectivity.' });
  }

  logAudit(req.admin, 'update_brand_settings', 'brand_settings', 1, null, { store_name, logo_url: normalizedLogo ? '[image saved]' : '', support_phone }, req);
  broadcastEvent('catalog_refresh', { brand_updated: true });
  return res.json({ ok: true, brand: saved, persisted: true });
});

// Customers CRM (never exposes password hashes)
router.get('/customers', requirePermission('dashboard:view'), (req, res) => {
  const customers = db.prepare(`
    SELECT c.id, c.full_name, c.email, c.mobile, c.auth_providers, c.email_verified, c.is_active, c.created_at,
           COUNT(o.id) as order_count,
           COALESCE(SUM(CASE WHEN o.status != 'cancelled' THEN o.total_amount ELSE 0 END), 0) as total_spent
    FROM customers c
    LEFT JOIN orders o ON (o.customer_id = c.id OR (o.customer_email IS NOT NULL AND LOWER(o.customer_email) = LOWER(c.normalized_email)))
    WHERE c.deleted_at IS NULL
    GROUP BY c.id
    ORDER BY c.created_at DESC
    LIMIT 100
  `).all();
  res.json({ customers });
});

// Customer Care & Support Tickets
router.get('/support-tickets', requirePermission('dashboard:view'), (req, res) => {
  const tickets = db.prepare(`
    SELECT t.*, c.full_name as customer_name, c.email as customer_email, c.mobile as customer_phone
    FROM support_tickets t
    JOIN customers c ON c.id = t.customer_id
    ORDER BY (t.status = 'open') DESC, t.created_at DESC
    LIMIT 100
  `).all();
  res.json({ tickets });
});

router.patch('/support-tickets/:id', requirePermission('orders:manage'), (req, res) => {
  const { status, admin_reply } = req.body || {};
  const ticket = db.prepare('SELECT * FROM support_tickets WHERE id = ?').get(req.params.id);
  if (!ticket) return res.status(404).json({ error: 'Support ticket not found.' });

  const nextStatus = ['open', 'in_progress', 'resolved'].includes(status) ? status : ticket.status;
  db.prepare(`
    UPDATE support_tickets
    SET status = ?, admin_reply = COALESCE(?, admin_reply), updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(nextStatus, admin_reply !== undefined ? String(admin_reply).trim() : null, ticket.id);

  db.prepare(`
    INSERT INTO customer_notifications (customer_id, title, message, type)
    VALUES (?, ?, ?, 'info')
  `).run(
    ticket.customer_id,
    `Customer Care Update: ${ticket.subject}`,
    admin_reply ? `Support Reply: ${admin_reply} (Status: ${nextStatus})` : `Your support ticket status is now: ${nextStatus}`
  );

  logAudit(req.admin, 'reply_support_ticket', 'support_ticket', ticket.id, { status: ticket.status }, { status: nextStatus, admin_reply }, req);
  res.json({ ok: true });
});

// Coupons & Offers Management
router.get('/coupons', requirePermission('dashboard:view'), (req, res) => {
  const coupons = db.prepare('SELECT * FROM coupons ORDER BY id DESC').all();
  res.json({ coupons });
});

router.post('/coupons', requirePermission('orders:manage'), (req, res) => {
  const { code, title, description = '', discount_type = 'amount', discount_value, min_order = 0 } = req.body || {};
  if (!code || !title || !Number.isFinite(Number(discount_value))) {
    return res.status(400).json({ error: 'Coupon code, title, and discount value are required.' });
  }
  try {
    const r = db.prepare(`
      INSERT INTO coupons (code, title, description, discount_type, discount_value, min_order, is_active)
      VALUES (?, ?, ?, ?, ?, ?, 1)
    `).run(String(code).trim().toUpperCase(), String(title).trim(), description, discount_type, Number(discount_value), Number(min_order || 0));
    logAudit(req.admin, 'create_coupon', 'coupon', r.lastInsertRowid, null, { code, discount_value }, req);
    broadcastEvent('catalog_refresh', { coupon_created: code });
    res.status(201).json({ id: r.lastInsertRowid });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.patch('/coupons/:id/toggle', requirePermission('orders:manage'), (req, res) => {
  const c = db.prepare('SELECT * FROM coupons WHERE id = ?').get(req.params.id);
  if (!c) return res.status(404).json({ error: 'Coupon not found.' });
  const next = c.is_active ? 0 : 1;
  db.prepare('UPDATE coupons SET is_active = ? WHERE id = ?').run(next, c.id);
  broadcastEvent('catalog_refresh', { coupon_toggled: c.id });
  res.json({ ok: true, is_active: Boolean(next) });
});

// Customer Delivery Pins (saved addresses with GPS coordinates)
router.get('/customer-pins', requirePermission('dashboard:view'), (req, res) => {
  const pins = db.prepare(`
    SELECT ca.id, ca.customer_id, ca.label, ca.recipient_name, ca.phone,
           ca.delivery_location, ca.address_line, ca.pincode, ca.lat, ca.lng, ca.accuracy_m,
           ca.is_default, c.full_name as customer_name
    FROM customer_addresses ca
    JOIN customers c ON c.id = ca.customer_id
    WHERE ca.lat IS NOT NULL AND ca.lng IS NOT NULL AND c.is_active = 1
    ORDER BY ca.is_default DESC, ca.id DESC
    LIMIT 200
  `).all();
  res.json({ pins });
});

// Admin Delivery Locations Management (authenticated admins only)
router.get('/delivery-locations', requirePermission('dashboard:view'), (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const status = String(req.query.status || '').trim();
  const pincode = String(req.query.pincode || '').trim();

  const orders = db.prepare(`
    SELECT o.id, o.order_number, o.customer_id, o.customer_name, o.customer_phone,
           o.delivery_location, o.delivery_address, o.delivery_lat, o.delivery_lng,
           o.delivery_accuracy_m, o.delivery_landmark, o.delivery_instructions,
           o.delivery_zone_id, o.delivery_zone_name, o.delivery_fee, o.total_amount,
           o.status, o.created_at,
           dt.lat as track_lat, dt.lng as track_lng, dt.is_active as track_active,
           dt.driver_name, dt.driver_phone, dt.updated_at as track_updated_at
    FROM orders o
    LEFT JOIN delivery_tracking dt ON dt.order_id = o.id
    ORDER BY o.created_at DESC
    LIMIT 200
  `).all();

  const customerAddresses = db.prepare(`
    SELECT ca.*, c.full_name as customer_name, c.email as customer_email
    FROM customer_addresses ca
    JOIN customers c ON c.id = ca.customer_id
    WHERE c.is_active = 1
    ORDER BY ca.is_default DESC, ca.id DESC
    LIMIT 200
  `).all();

  const filteredOrders = orders.filter((o) => {
    if (status && o.status !== status) return false;
    if (pincode && !`${o.delivery_address} ${o.delivery_location}`.includes(pincode)) return false;
    if (q) {
      const hay = `${o.order_number} ${o.customer_name} ${o.customer_phone} ${o.delivery_address} ${o.delivery_location} ${o.delivery_landmark || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const filteredCustomers = customerAddresses.filter((ca) => {
    if (pincode && !`${ca.pincode || ''} ${ca.address_line} ${ca.delivery_location}`.includes(pincode)) return false;
    if (q) {
      const hay = `${ca.customer_name || ''} ${ca.recipient_name} ${ca.phone} ${ca.address_line} ${ca.delivery_location} ${ca.pincode || ''} ${ca.landmark || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  res.json({ orders: filteredOrders, customer_addresses: filteredCustomers });
});

// Live Delivery Person Tracking (Admin / Delivery Staff)
router.post('/orders/:id/tracking', requirePermission('orders:manage'), (req, res) => {
  const order = db.prepare('SELECT id, order_number, status FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  if (order.status === 'delivered' || order.status === 'cancelled') {
    return res.status(400).json({ error: 'Cannot share live location for a completed or cancelled order.' });
  }

  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  const accuracy_m = req.body?.accuracy_m !== undefined && Number.isFinite(Number(req.body.accuracy_m))
    ? Number(req.body.accuracy_m)
    : null;
  const driver_name = req.body?.driver_name ? String(req.body.driver_name).trim() : (req.admin.full_name || req.admin.username);
  const driver_phone = req.body?.driver_phone ? String(req.body.driver_phone).trim() : null;

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Valid GPS latitude and longitude are required.' });
  }

  db.prepare(`
    INSERT INTO delivery_tracking (order_id, order_number, driver_name, driver_phone, lat, lng, accuracy_m, is_active, updated_by_admin_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(order_id) DO UPDATE SET
      driver_name = excluded.driver_name,
      driver_phone = excluded.driver_phone,
      lat = excluded.lat,
      lng = excluded.lng,
      accuracy_m = excluded.accuracy_m,
      is_active = 1,
      updated_by_admin_id = excluded.updated_by_admin_id,
      updated_at = CURRENT_TIMESTAMP
  `).run(order.id, order.order_number, driver_name, driver_phone, lat, lng, accuracy_m, req.admin.id);

  res.json({ ok: true, order_number: order.order_number, lat, lng, accuracy_m });
});

router.post('/orders/:id/tracking/stop', requirePermission('orders:manage'), (req, res) => {
  const order = db.prepare('SELECT id, order_number FROM orders WHERE id = ?').get(req.params.id);
  if (!order) return res.status(404).json({ error: 'Order not found.' });
  db.prepare('UPDATE delivery_tracking SET is_active = 0, updated_at = CURRENT_TIMESTAMP WHERE order_id = ?').run(order.id);
  res.json({ ok: true, order_number: order.order_number });
});

// Delivery Zones Management (Polygon geofencing + supported PIN codes)
router.get('/delivery-zones', requirePermission('dashboard:view'), (req, res) => {
  const zones = db.prepare('SELECT * FROM delivery_zones ORDER BY id DESC').all().map((z) => {
    let polygon = [];
    try { polygon = JSON.parse(z.polygon_json || '[]'); } catch (_) {}
    return { ...z, polygon };
  });
  res.json({ zones });
});

router.post('/delivery-zones', requirePermission('orders:manage'), (req, res) => {
  const { name, status = 'active', delivery_fee = 30, min_free_delivery = 499, supported_pincodes = '', polygon, color = '#16a34a' } = req.body || {};
  if (!name || !Array.isArray(polygon) || polygon.length < 3) {
    return res.status(400).json({ error: 'Zone name and a polygon with at least 3 points are required.' });
  }
  const cleanPoly = polygon
    .map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }))
    .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
  if (cleanPoly.length < 3) {
    return res.status(400).json({ error: 'Polygon must contain at least 3 valid coordinates.' });
  }
  const validStatus = ['active', 'disabled', 'coming_soon'].includes(status) ? status : 'active';
  const fee = Math.max(0, Number(delivery_fee) || 0);
  const minFree = Math.max(0, Number(min_free_delivery) || 0);

  const r = db.prepare(`
    INSERT INTO delivery_zones (name, status, delivery_fee, min_free_delivery, supported_pincodes, polygon_json, color, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(String(name).trim(), validStatus, fee, minFree, String(supported_pincodes || '').trim(), JSON.stringify(cleanPoly), String(color || '#16a34a'), req.admin.id);

  logAudit(req.admin, 'create_delivery_zone', 'delivery_zone', r.lastInsertRowid, null, { name, status: validStatus, delivery_fee: fee }, req);
  res.status(201).json({ id: r.lastInsertRowid });
});

router.put('/delivery-zones/:id', requirePermission('orders:manage'), (req, res) => {
  const existing = db.prepare('SELECT * FROM delivery_zones WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Delivery zone not found.' });

  const { name, status, delivery_fee, min_free_delivery, supported_pincodes, polygon, color } = req.body || {};
  const nextStatus = status && ['active', 'disabled', 'coming_soon'].includes(status) ? status : existing.status;
  const nextFee = delivery_fee !== undefined ? Math.max(0, Number(delivery_fee) || 0) : existing.delivery_fee;
  const nextMinFree = min_free_delivery !== undefined ? Math.max(0, Number(min_free_delivery) || 0) : existing.min_free_delivery;
  const nextPincodes = supported_pincodes !== undefined ? String(supported_pincodes || '').trim() : (existing.supported_pincodes || '');
  let nextPolyJson = existing.polygon_json;
  if (Array.isArray(polygon) && polygon.length >= 3) {
    const cleanPoly = polygon
      .map((p) => ({ lat: Number(p.lat), lng: Number(p.lng) }))
      .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
    if (cleanPoly.length >= 3) nextPolyJson = JSON.stringify(cleanPoly);
  }

  db.prepare(`
    UPDATE delivery_zones
    SET name = ?, status = ?, delivery_fee = ?, min_free_delivery = ?, supported_pincodes = ?, polygon_json = ?, color = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(
    name ? String(name).trim() : existing.name,
    nextStatus,
    nextFee,
    nextMinFree,
    nextPincodes,
    nextPolyJson,
    color ? String(color) : existing.color,
    existing.id
  );
  logAudit(req.admin, 'update_delivery_zone', 'delivery_zone', existing.id, { status: existing.status, delivery_fee: existing.delivery_fee }, req.body, req);
  res.json({ ok: true });
});

router.delete('/delivery-zones/:id', requirePermission('orders:manage'), (req, res) => {
  const existing = db.prepare('SELECT * FROM delivery_zones WHERE id = ?').get(req.params.id);
  if (!existing) return res.status(404).json({ error: 'Delivery zone not found.' });
  db.prepare('DELETE FROM delivery_zones WHERE id = ?').run(existing.id);
  logAudit(req.admin, 'delete_delivery_zone', 'delivery_zone', existing.id, { name: existing.name }, null, req);
  res.json({ ok: true });
});

module.exports = router;
